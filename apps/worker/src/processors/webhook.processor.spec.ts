// Unit spec for the worker's WebhookProcessor. Locks what the worker adds to @multiwa/engine-runtime's deliverWebhook
// (the signed POST through the SSRF guard and its WebhookLog row, whose spec is the API's webhook-delivery.spec.ts):
//   1. The WebhookLog PII policy (engine-runtime's policedLogPayload / WEBHOOK_LOG_PAYLOAD_MAX_BYTES): 0 => {}, -1 => full payload,
//      N => message-body fields truncated with a marker, default 512. The target still gets the whole payload.
//   2. An attempt with no answer, or not a 2xx, throws, so BullMQ retries the job; a 2xx returns its status.
//   3. A webhook switched off or gone, and an event it does not subscribe to, are skipped: nothing delivered, nothing retried.
//   4. Each attempt is counted by outcome, for /metrics.
//
// The processor reads the webhook with the shared `prisma` client, mocked here. No DB, no network, no Nest.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: { webhook: { findUnique: vi.fn() } } }));
// The real policedLogPayload (engine-runtime's, which the API's redelivery shares); the attempt itself is mocked.
vi.mock('@multiwa/engine-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@multiwa/engine-runtime')>()),
  deliverWebhook: vi.fn(),
}));

import { prisma } from '@multiwa/database';
import { deliverWebhook } from '@multiwa/engine-runtime';
import { WebhookProcessor, webhookDeliveriesTotal } from './webhook.processor';

const mockPrisma = prisma as unknown as { webhook: { findUnique: ReturnType<typeof vi.fn> } };
const deliver = vi.mocked(deliverWebhook);
const ENV_KEY = 'WEBHOOK_LOG_PAYLOAD_MAX_BYTES';
const DELIVERED = { statusCode: 200, success: true, response: 'OK' };

function makeWebhook(overrides: Record<string, any> = {}) {
  return {
    id: 'wh-1',
    enabled: true,
    events: ['message.received'],
    profileId: 'profile-123',
    secret: 'top-secret',
    url: 'https://hook.example.com/in',
    headers: {},
    ...overrides,
  };
}

function makeJob(dataOverrides: Record<string, any> = {}) {
  return { data: { webhookId: 'wh-1', event: 'message.received', payload: { id: 'm1', body: 'hello' }, ...dataOverrides } } as any;
}

/** The payload the attempt logs, the 4th argument of deliverWebhook. */
const logged = () => deliver.mock.calls[0][3] as Record<string, unknown>;

describe('WebhookProcessor', () => {
  beforeEach(() => {
    mockPrisma.webhook.findUnique.mockReset().mockResolvedValue(makeWebhook());
    deliver.mockReset().mockResolvedValue(DELIVERED);
    delete process.env[ENV_KEY];
  });

  // ---- 1. WebhookLog PII policy (policedLogPayload) ---------------------------

  it('delivers the whole payload to the webhook, and logs it truncated to 512 + marker by default', async () => {
    const long = 'a'.repeat(600);
    const payload = { body: long, text: long, caption: long, message: long, id: 'keep' };
    expect(await new WebhookProcessor().process(makeJob({ payload }))).toEqual({ success: true, status: 200 });

    expect(deliver.mock.calls[0].slice(0, 3)).toEqual([makeWebhook(), 'message.received', payload]);
    for (const key of ['body', 'text', 'caption', 'message']) {
      expect(logged()[key]).toBe('a'.repeat(512) + '…[truncated]');
    }
    expect(logged().id).toBe('keep'); // non-message fields pass through untouched
  });

  it('policy 0 logs {} (PII-off posture)', async () => {
    process.env[ENV_KEY] = '0';
    await new WebhookProcessor().process(makeJob({ payload: { body: 'secret text', id: 'm1' } }));
    expect(logged()).toEqual({});
  });

  it('policy -1 logs the full payload with no redaction', async () => {
    process.env[ENV_KEY] = '-1';
    const payload = { body: 'x'.repeat(2000), id: 'm1' };
    await new WebhookProcessor().process(makeJob({ payload }));
    expect(logged()).toEqual(payload);
  });

  it('policy N truncates each message field to N chars + marker', async () => {
    process.env[ENV_KEY] = '10';
    await new WebhookProcessor().process(makeJob({ payload: { body: 'b'.repeat(20), text: 'short' } }));
    expect(logged().body).toBe('b'.repeat(10) + '…[truncated]');
    expect(logged().text).toBe('short'); // below N => left alone
  });

  // ---- 2. Outcomes: BullMQ retries what was not delivered ---------------------

  it('throws on an answer that is not a 2xx', async () => {
    deliver.mockResolvedValueOnce({ statusCode: 500, success: false, response: 'boom' });
    await expect(new WebhookProcessor().process(makeJob())).rejects.toThrow('Webhook returned 500');
  });

  it('rethrows why no answer came', async () => {
    const refused = new Error('ECONNREFUSED');
    deliver.mockResolvedValueOnce({ statusCode: null, success: false, response: 'ECONNREFUSED', error: refused });
    await expect(new WebhookProcessor().process(makeJob())).rejects.toBe(refused);
  });

  // ---- 3. Guards --------------------------------------------------------------

  it('skips, delivering and retrying nothing, when the webhook is disabled or gone', async () => {
    mockPrisma.webhook.findUnique.mockResolvedValueOnce(makeWebhook({ enabled: false })).mockResolvedValueOnce(null);
    for (let i = 0; i < 2; i++) {
      expect(await new WebhookProcessor().process(makeJob())).toEqual({ skipped: true, reason: 'Webhook not found or disabled' });
    }
    expect(deliver).not.toHaveBeenCalled();
  });

  it('skips, delivering nothing, when the event is not subscribed', async () => {
    mockPrisma.webhook.findUnique.mockResolvedValueOnce(makeWebhook({ events: ['message.sent'] }));
    expect(await new WebhookProcessor().process(makeJob())).toEqual({ skipped: true, reason: 'Event not subscribed' });
    expect(deliver).not.toHaveBeenCalled();
  });

  // ---- 4. Metrics -------------------------------------------------------------

  it('counts each attempt by outcome, for /metrics', async () => {
    const counts = async () =>
      Object.fromEntries((await webhookDeliveriesTotal.get()).values.map((v) => [v.labels.outcome, v.value]));
    const before = await counts();
    deliver
      .mockResolvedValueOnce(DELIVERED)
      .mockResolvedValueOnce({ statusCode: 500, success: false, response: '' })
      .mockResolvedValueOnce({ statusCode: null, success: false, response: 'ECONNREFUSED', error: new Error('ECONNREFUSED') });

    await new WebhookProcessor().process(makeJob());
    await expect(new WebhookProcessor().process(makeJob())).rejects.toThrow();
    await expect(new WebhookProcessor().process(makeJob())).rejects.toThrow();
    await new WebhookProcessor().process(makeJob({ event: 'message.sent' }));

    const after = await counts();
    expect({
      delivered: after.delivered - before.delivered,
      failed: after.failed - before.failed,
      skipped: after.skipped - before.skipped,
    }).toEqual({ delivered: 1, failed: 2, skipped: 1 });
  });
});
