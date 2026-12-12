// Webhooks: each gets a signing secret of its own when created. POST /webhooks/:id/test posts a test event, signed as
// the worker signs a delivery, through the SSRF guard, logs the attempt, and says whether the target took it.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    webhook: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), delete: vi.fn() },
    webhookLog: { create: vi.fn() },
  },
}));
vi.mock('@multiwa/engine-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@multiwa/engine-runtime')>()),
  safeFetch: vi.fn(),
}));

import { prisma } from '@multiwa/database';
import { safeFetch } from '@multiwa/engine-runtime';
import { WebhooksService } from './webhooks.service';

const db = prisma as any;
const fetchMock = vi.mocked(safeFetch);
const svc = new WebhooksService();
const WEBHOOK = { id: 'w1', profileId: 'p1', url: 'https://hooks.example.com/in', secret: 's3cret', headers: { 'X-Team': 'ops' }, enabled: true };

beforeEach(() => {
  for (const model of [db.webhook, db.webhookLog]) for (const fn of Object.values(model)) (fn as ReturnType<typeof vi.fn>).mockReset();
  db.webhook.findUnique.mockImplementation(({ where }: any) => Promise.resolve(where.id === 'w1' ? WEBHOOK : null));
  db.webhook.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 'w2', ...data }));
  db.webhookLog.create.mockResolvedValue({});
  fetchMock.mockReset().mockResolvedValue(new Response('ok', { status: 200 }));
});

describe('WebhooksService', () => {
  it('gives a new webhook a random signing secret of its own, enabled', async () => {
    const a = await svc.create({ profileId: 'p1', url: 'https://hooks.example.com/in', events: ['message.received'] } as any);
    const b = await svc.create({ profileId: 'p1', url: 'https://hooks.example.com/in', events: ['message.received'] } as any);
    expect(a).toMatchObject({ profileId: 'p1', enabled: true, headers: {}, secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(b.secret).not.toBe(a.secret);
  });

  it('answers 404 for a webhook that does not exist, and changes nothing', async () => {
    await expect(svc.update('w9', { enabled: false } as any)).rejects.toThrow(NotFoundException);
    await expect(svc.delete('w9')).rejects.toThrow(NotFoundException);
    await expect(svc.testDelivery('w9')).rejects.toThrow(NotFoundException);
    expect(db.webhook.update).not.toHaveBeenCalled();
    expect(db.webhook.delete).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts a test event signed with the secret, through the SSRF guard, refusing a redirect, and logs it', async () => {
    expect(await svc.testDelivery('w1')).toEqual({ success: true, message: 'Test webhook delivered successfully' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    const body = String(init.body);
    expect(url).toBe(WEBHOOK.url);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(headers).toMatchObject({ 'Content-Type': 'application/json', 'X-MultiWA-Event': 'test', 'X-Team': 'ops' });
    expect(headers['X-MultiWA-Signature']).toBe(`sha256=${createHmac('sha256', 's3cret').update(body).digest('hex')}`);
    expect(JSON.parse(body)).toMatchObject({ event: 'test', profileId: 'p1', data: { test: true } });
    expect(db.webhookLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ webhookId: 'w1', event: 'test', statusCode: 200, success: true, response: 'ok' }),
    });
  });

  it('says why a test was not taken: an answer that is not a 2xx, or a target refused', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 500 }));
    expect(await svc.testDelivery('w1')).toEqual({ success: false, message: 'Webhook delivery failed: 500' });
    expect(db.webhookLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ statusCode: 500, success: false, response: 'nope' }) });

    fetchMock.mockRejectedValueOnce(new Error('Webhook target address is not allowed'));
    expect(await svc.testDelivery('w1')).toEqual({ success: false, message: 'Webhook target address is not allowed' });
  });
});
