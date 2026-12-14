// Webhooks: each gets a signing secret of its own when created, and a list is of one profile's. POST /webhooks/:id/test
// makes the attempt a delivery makes (deliverWebhook, whose spec is webhook-delivery.spec.ts) and says whether the
// target took it. A webhook's headers and events are ones a delivery can use.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotFoundException, type HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

vi.mock('@multiwa/database', () => ({
  prisma: {
    webhook: { create: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), delete: vi.fn() },
    webhookLog: { findFirst: vi.fn(), findMany: vi.fn() },
  },
}));
vi.mock('@multiwa/engine-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@multiwa/engine-runtime')>()),
  deliverWebhook: vi.fn(),
}));

import { prisma } from '@multiwa/database';
import { deliverWebhook } from '@multiwa/engine-runtime';
import { WebhooksService } from './webhooks.service';
import { CreateWebhookDto, ListWebhookDeliveriesQueryDto, UpdateWebhookDto, isHeaderMap } from './dto';

const db = prisma as any;
const deliver = vi.mocked(deliverWebhook);
const svc = new WebhooksService();
const WEBHOOK = { id: 'w1', profileId: 'p1', url: 'https://hooks.example.com/in', secret: 's3cret', headers: { 'X-Team': 'ops' }, enabled: true };
const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpException) => [e.getStatus(), e.message]);

beforeEach(() => {
  for (const fn of Object.values(db.webhook)) (fn as ReturnType<typeof vi.fn>).mockReset();
  db.webhook.findUnique.mockImplementation(({ where }: any) => Promise.resolve(where.id === 'w1' ? WEBHOOK : null));
  db.webhook.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 'w2', ...data }));
  db.webhook.findMany.mockResolvedValue([]);
  deliver.mockReset().mockResolvedValue({ statusCode: 200, success: true, response: 'ok' });
  db.webhookLog.findFirst.mockReset();
  db.webhookLog.findMany.mockReset().mockResolvedValue([]);
  delete process.env.WEBHOOK_LOG_PAYLOAD_MAX_BYTES;
});

describe('WebhooksService', () => {
  it('gives a new webhook a random signing secret of its own, enabled', async () => {
    const a = await svc.create({ profileId: 'p1', url: 'https://hooks.example.com/in', events: ['message.received'] } as any);
    const b = await svc.create({ profileId: 'p1', url: 'https://hooks.example.com/in', events: ['message.received'] } as any);
    expect(a).toMatchObject({ profileId: 'p1', enabled: true, headers: {}, secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(b.secret).not.toBe(a.secret);
  });

  it("lists one profile's webhooks, and without a profile none: 403, not every organization's", async () => {
    await svc.findAll('p1');
    expect(db.webhook.findMany.mock.calls[0][0].where).toEqual({ profileId: 'p1' });
    expect(await failure(svc.findAll(''))).toEqual([403, 'Missing profileId']);
    expect(db.webhook.findMany).toHaveBeenCalledTimes(1);
  });

  it('answers 404 for a webhook that does not exist, and changes nothing', async () => {
    await expect(svc.update('w9', { enabled: false } as any)).rejects.toThrow(NotFoundException);
    await expect(svc.delete('w9')).rejects.toThrow(NotFoundException);
    await expect(svc.testDelivery('w9')).rejects.toThrow(NotFoundException);
    expect(db.webhook.update).not.toHaveBeenCalled();
    expect(db.webhook.delete).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('changes only the fields an update gives, and deletes a webhook that exists', async () => {
    db.webhook.update.mockResolvedValue({ ...WEBHOOK, enabled: false });
    expect(await svc.update('w1', { enabled: false } as any)).toMatchObject({ id: 'w1', enabled: false });
    expect(db.webhook.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { enabled: false } });
    expect(await svc.delete('w1')).toEqual({ success: true });
    expect(db.webhook.delete).toHaveBeenCalledWith({ where: { id: 'w1' } });
  });

  it('tests a webhook with the attempt a delivery makes, of a test event', async () => {
    expect(await svc.testDelivery('w1')).toEqual({ success: true, message: 'Test webhook delivered successfully' });
    expect(deliver).toHaveBeenCalledWith(WEBHOOK, 'test', expect.objectContaining({ test: true }));
  });

  it('says why a test was not taken: an answer that is not a 2xx, or no answer', async () => {
    deliver.mockResolvedValueOnce({ statusCode: 500, success: false, response: 'nope' });
    expect(await svc.testDelivery('w1')).toEqual({ success: false, message: 'Webhook delivery failed: 500' });
    deliver.mockResolvedValueOnce({ statusCode: null, success: false, response: 'Webhook target address is not allowed', error: new Error() });
    expect(await svc.testDelivery('w1')).toEqual({ success: false, message: 'Webhook target address is not allowed' });
  });
});

describe('a webhook as it is given', () => {
  const errorsOf = async (cls: new () => object, body: object) => (await validate(plainToInstance(cls, body))).map((e) => e.property);
  const NEW = { profileId: 'p1', url: 'https://hooks.example.com/in', events: ['message.received'] };

  it('takes headers a delivery can send: a name, and text on one line', async () => {
    expect(await errorsOf(CreateWebhookDto, { ...NEW, headers: { Authorization: 'Bearer abc', 'X-Team': 'ops é' } })).toEqual([]);
    for (const headers of [{ 'Bad Name': 'x' }, { 'X-A': 'one\r\nX-B: two' }, { 'X-A': 42 }, { 'X-A': { nested: 'x' } }, { 'X-A': '日本' }, ['X-A']]) {
      expect(await errorsOf(CreateWebhookDto, { ...NEW, headers })).toEqual(['headers']);
      expect(await errorsOf(UpdateWebhookDto, { headers })).toEqual(['headers']);
    }
    expect(isHeaderMap(null)).toBe(false);
  });

  it('subscribes to at least one event, when the events are changed too', async () => {
    expect(await errorsOf(UpdateWebhookDto, { events: [] })).toEqual(['events']);
    expect(await errorsOf(UpdateWebhookDto, { enabled: false })).toEqual([]);
    expect(await errorsOf(CreateWebhookDto, { ...NEW, events: [] })).toEqual(['events']);
  });

  // Each is a column that must have a value: a null was Prisma's 500, and a null headers was stored.
  it('refuses a null for a field a webhook always has, and keeps a field an update leaves out', async () => {
    for (const property of ['url', 'events', 'headers', 'enabled']) {
      expect(await errorsOf(UpdateWebhookDto, { [property]: null })).toEqual([property]);
    }
    expect(await errorsOf(UpdateWebhookDto, {})).toEqual([]);
  });
});

/** A WebhookLog row of webhook w1. */
const logRow = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  webhookId: 'w1',
  event: 'message.received',
  payload: { profileId: 'p1', id: 'm1', body: 'hello' },
  statusCode: 503,
  success: false,
  response: 'down',
  createdAt: new Date('2026-12-14T01:00:00Z'),
  ...over,
});

describe("a webhook's deliveries", () => {
  it('lists the latest attempts first, 50 by default and at most 100, and says which can be sent again', async () => {
    db.webhookLog.findMany.mockResolvedValue([
      logRow('l3', { statusCode: 200, success: true, response: 'x'.repeat(5000) }),
      logRow('l2', { statusCode: null, response: 'connect ECONNREFUSED', payload: {} }),
      logRow('l1', { payload: { profileId: 'p1', id: 'm0', body: 'long…[truncated]' } }),
    ]);
    const page = await svc.listDeliveries('w1', {});
    expect(db.webhookLog.findMany.mock.calls[0][0]).toEqual({
      where: { webhookId: 'w1' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 51,
    });
    expect(page.nextCursor).toBeNull();
    expect(page.deliveries.map((d) => [d.id, d.statusCode, d.success, d.redeliverable])).toEqual([
      ['l3', 200, true, true],
      ['l2', null, false, false], // the log kept no payload (WEBHOOK_LOG_PAYLOAD_MAX_BYTES=0)
      ['l1', 503, false, false], // the log cut its text
    ]);
    // The start of the answer only: the row keeps up to 64 KB of it.
    expect(page.deliveries[0].response).toHaveLength(1000);
    expect(page.deliveries[0].payload).toEqual({ profileId: 'p1', id: 'm1', body: 'hello' });

    await svc.listDeliveries('w1', { limit: 500 });
    expect(db.webhookLog.findMany.mock.calls[1][0].take).toBe(101);
  });

  it('pages on from the cursor, a row of this webhook, in (createdAt, id) order', async () => {
    db.webhookLog.findMany.mockResolvedValueOnce([logRow('l3'), logRow('l2'), logRow('l1')]);
    const first = await svc.listDeliveries('w1', { limit: 2 });
    expect(first.deliveries.map((d) => d.id)).toEqual(['l3', 'l2']);
    expect(first.nextCursor).toBe('l2');

    const at = new Date('2026-12-14T01:00:00Z');
    db.webhookLog.findFirst.mockResolvedValueOnce({ id: 'l2', createdAt: at });
    await svc.listDeliveries('w1', { limit: 2, cursor: 'l2' });
    expect(db.webhookLog.findFirst.mock.calls[0][0].where).toEqual({ id: 'l2', webhookId: 'w1' });
    expect(db.webhookLog.findMany.mock.calls[1][0].where).toEqual({
      webhookId: 'w1',
      OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: 'l2' } }],
    });
  });

  it("refuses a cursor that is not one of this webhook's rows, and a webhook that does not exist", async () => {
    db.webhookLog.findFirst.mockResolvedValueOnce(null);
    expect(await failure(svc.listDeliveries('w1', { cursor: 'other-webhooks-row' }))).toEqual([400, 'Invalid cursor']);
    expect(await failure(svc.listDeliveries('w9', {}))).toEqual([404, 'Webhook not found']);
    expect(db.webhookLog.findMany).not.toHaveBeenCalled();
  });

  it('sends a delivery again, once, with its event and payload, logged as the worker logs one', async () => {
    db.webhookLog.findFirst.mockResolvedValue(logRow('l1', { payload: { profileId: 'p1', id: 'm1', body: 'b'.repeat(600) } }));
    process.env.WEBHOOK_LOG_PAYLOAD_MAX_BYTES = '-1'; // the log kept it in full
    deliver.mockResolvedValueOnce({ statusCode: 200, success: true, response: 'y'.repeat(3000) });
    const sent = await svc.redeliver('w1', 'l1');
    expect(db.webhookLog.findFirst.mock.calls[0][0]).toEqual({ where: { id: 'l1', webhookId: 'w1' } });
    expect(deliver).toHaveBeenCalledTimes(1);
    const [webhook, event, payload, logged] = deliver.mock.calls[0];
    expect([webhook, event, payload]).toEqual([WEBHOOK, 'message.received', { profileId: 'p1', id: 'm1', body: 'b'.repeat(600) }]);
    expect(logged).toEqual(payload);
    expect(sent).toEqual({ success: true, statusCode: 200, response: 'y'.repeat(1000) });

    // Under the default policy the new row's text is cut as the worker cuts it.
    process.env.WEBHOOK_LOG_PAYLOAD_MAX_BYTES = '512';
    await svc.redeliver('w1', 'l1');
    expect((deliver.mock.calls[1][3] as { body: string }).body).toBe('b'.repeat(512) + '…[truncated]');
  });

  it('says what the target answered when it still fails, or that no answer came', async () => {
    db.webhookLog.findFirst.mockResolvedValue(logRow('l1'));
    deliver.mockResolvedValueOnce({ statusCode: 500, success: false, response: 'oops' });
    expect(await svc.redeliver('w1', 'l1')).toEqual({ success: false, statusCode: 500, response: 'oops' });
    deliver.mockResolvedValueOnce({ statusCode: null, success: false, response: 'connect ECONNREFUSED', error: new Error('x') });
    expect(await svc.redeliver('w1', 'l1')).toEqual({ success: false, statusCode: null, response: 'connect ECONNREFUSED' });
  });

  it('refuses a payload the log did not keep in full, a delivery of another webhook, and a webhook that does not exist', async () => {
    db.webhookLog.findFirst.mockResolvedValueOnce(logRow('l1', { payload: { profileId: 'p1', body: 'long…[truncated]' } }));
    expect(await failure(svc.redeliver('w1', 'l1'))).toEqual([
      409,
      "The log did not keep this delivery's payload in full (WEBHOOK_LOG_PAYLOAD_MAX_BYTES), so it cannot be sent again",
    ]);
    db.webhookLog.findFirst.mockResolvedValueOnce(logRow('l1', { payload: {} }));
    expect((await failure(svc.redeliver('w1', 'l1')))[0]).toBe(409);
    db.webhookLog.findFirst.mockResolvedValueOnce(null); // where: { id, webhookId: 'w1' } finds no row of another webhook
    expect(await failure(svc.redeliver('w1', 'l-of-w2'))).toEqual([404, 'Delivery not found']);
    expect(await failure(svc.redeliver('w9', 'l1'))).toEqual([404, 'Webhook not found']);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('takes a page size from 1 to 100 and a cursor from the query', async () => {
    const errorsOf = async (value: Record<string, unknown>) =>
      (await validate(plainToInstance(ListWebhookDeliveriesQueryDto, value))).map((e) => e.property);
    expect(await errorsOf({})).toEqual([]);
    expect(await errorsOf({ limit: '25', cursor: 'l2' })).toEqual([]);
    for (const limit of ['0', '101', 'ten', '2.5']) expect(await errorsOf({ limit })).toEqual(['limit']);
  });
});
