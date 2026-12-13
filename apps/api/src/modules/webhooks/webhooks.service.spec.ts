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
  },
}));
vi.mock('@multiwa/engine-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@multiwa/engine-runtime')>()),
  deliverWebhook: vi.fn(),
}));

import { prisma } from '@multiwa/database';
import { deliverWebhook } from '@multiwa/engine-runtime';
import { WebhooksService } from './webhooks.service';
import { CreateWebhookDto, UpdateWebhookDto, isHeaderMap } from './dto';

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
