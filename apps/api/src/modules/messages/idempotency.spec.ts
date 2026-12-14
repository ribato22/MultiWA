// The Idempotency-Key of the single-send routes: a request that repeats its caller's key gets the first answer and sends
// nothing; the key with another request is 422, and while the first one runs 409. A 4xx frees the key; a 5xx is kept,
// as the message may have gone out.
import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { lastValueFrom, Observable, of, throwError } from 'rxjs';

vi.mock('@multiwa/database', () => ({
  prisma: { idempotencyKey: { create: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn(), update: vi.fn() } },
}));

import { prisma } from '@multiwa/database';
import { IdempotencyInterceptor, IdempotencyKeyPruneCron, IDEMPOTENCY_KEY_TTL_MS } from './idempotency';

const db = vi.mocked(prisma.idempotencyKey);
const BODY = { profileId: 'p1', to: '6281234567001', text: 'Halo' };
const SENT = { success: true, messageId: 'm1', status: 'sent' };
const fingerprint = (route = 'sendText', body: object = BODY) =>
  createHash('sha256').update(`MessagesController.${route}\n${JSON.stringify(body)}`).digest('hex');
const taken = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
const held = (over: object = {}) => ({ id: 'row-1', fingerprint: fingerprint(), response: null, createdAt: new Date(), ...over }) as any;

/** A request to MessagesController[route] through the interceptor: what it answered, and whether the route ran. */
async function send({
  key = 'k-1' as string | null,
  user = { id: 'u1', organizationId: 'o1' } as object,
  body = BODY as object,
  route = 'sendText',
  answer = (): Observable<unknown> => of(SENT),
} = {}) {
  const reply = { statusCode: 201, header: vi.fn() };
  const next = { handle: vi.fn(answer) };
  const request = { headers: key === null ? {} : { 'idempotency-key': key }, user, body };
  const context = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => reply }),
    getClass: () => ({ name: 'MessagesController' }),
    getHandler: () => ({ name: route }),
  };
  const outcome: any = await new IdempotencyInterceptor()
    .intercept(context as never, next)
    .then((answered) => lastValueFrom(answered))
    .catch((e: unknown) => e);
  return { outcome, reply, ran: next.handle.mock.calls.length > 0 };
}

const statusOf = (outcome: HttpException) => [outcome.getStatus(), (outcome.getResponse() as { error?: string }).error];

describe('IdempotencyInterceptor', () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.resetAllMocks();
    db.update.mockResolvedValue({} as any);
    db.deleteMany.mockResolvedValue({ count: 1 });
    logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('lets a request without the key through as before, and touches no key', async () => {
    expect(await send({ key: null })).toMatchObject({ outcome: SENT, ran: true });
    expect(db.create).not.toHaveBeenCalled();
  });

  it('refuses a key that is empty, too long or not printable ASCII with 400, before the route runs', async () => {
    for (const key of ['', 'x'.repeat(256), 'kunci-é', 'a\tb']) {
      const { outcome, ran } = await send({ key });
      expect(outcome).toBeInstanceOf(BadRequestException);
      expect(ran).toBe(false);
    }
    expect(db.create).not.toHaveBeenCalled();
  });

  it("claims the key for its caller (the API key, or the dashboard's user) and keeps the first answer", async () => {
    db.create.mockResolvedValue({ id: 'row-1' } as any);

    const { outcome } = await send({ key: '"k-1"', user: { id: 'u1', organizationId: 'o1', apiKeyId: 'key-9' } });

    expect(outcome).toEqual(SENT);
    expect(db.create).toHaveBeenCalledWith({ data: { scope: 'o1:key:key-9', key: 'k-1', fingerprint: fingerprint() }, select: { id: true } });
    expect(db.update).toHaveBeenCalledWith({ where: { id: 'row-1' }, data: { response: { status: 201, body: SENT } } });
    await send();
    expect(db.create).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ scope: 'o1:user:u1' }) }));
  });

  it('answers a repeated key with the first answer, an error too, and does not send', async () => {
    db.create.mockRejectedValue(taken());
    db.findUnique.mockResolvedValueOnce(held({ response: { status: 201, body: SENT } }));

    const replayed = await send();

    expect(replayed).toMatchObject({ outcome: SENT, ran: false });
    expect(replayed.reply.header).toHaveBeenCalledWith('Idempotent-Replayed', 'true');
    expect(db.findUnique).toHaveBeenCalledWith({ where: { scope_key: { scope: 'o1:user:u1', key: 'k-1' } } });

    db.findUnique.mockResolvedValueOnce(held({ response: { status: 504, body: { error: 'SEND_TIMEOUT' } } }));
    const timedOut = await send();
    expect(timedOut.ran).toBe(false);
    expect(statusOf(timedOut.outcome)).toEqual([504, 'SEND_TIMEOUT']);
    expect(timedOut.reply.header).toHaveBeenCalledWith('Idempotent-Replayed', 'true');
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses the key with another body or route (422), and while its first request runs (409)', async () => {
    db.create.mockRejectedValue(taken());
    db.findUnique.mockResolvedValue(held());

    const outcomes = [await send({ body: { ...BODY, text: 'Lain' } }), await send({ route: 'sendImage' }), await send()];

    expect(outcomes.map((o) => statusOf(o.outcome))).toEqual([
      [422, 'IDEMPOTENCY_KEY_REUSED'],
      [422, 'IDEMPOTENCY_KEY_REUSED'],
      [409, 'IDEMPOTENCY_KEY_IN_USE'],
    ]);
    expect(outcomes.some((o) => o.ran)).toBe(false);
  });

  it('frees the key after a 4xx, which sent nothing, and keeps a 5xx, an unknown error as a 500', async () => {
    db.create.mockResolvedValue({ id: 'row-1' } as any);

    const refused = await send({ answer: () => throwError(() => new HttpException({ error: 'SEND_QUEUE_FULL' }, 429)) });
    expect(statusOf(refused.outcome)).toEqual([429, 'SEND_QUEUE_FULL']);
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { id: 'row-1' } });
    expect(db.update).not.toHaveBeenCalled();

    const timedOut = await send({ answer: () => throwError(() => new HttpException({ error: 'SEND_TIMEOUT' }, 504)) });
    expect(statusOf(timedOut.outcome)).toEqual([504, 'SEND_TIMEOUT']);
    expect(db.update).toHaveBeenLastCalledWith({ where: { id: 'row-1' }, data: { response: { status: 504, body: { error: 'SEND_TIMEOUT' } } } });

    const broken = await send({ answer: () => throwError(() => new Error('Connection terminated')) });
    expect(broken.outcome).toEqual(new Error('Connection terminated'));
    expect(db.update).toHaveBeenLastCalledWith({
      where: { id: 'row-1' },
      data: { response: { status: 500, body: { statusCode: 500, message: 'Internal server error' } } },
    });
    expect(db.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('takes a key older than 24 hours, or one freed meanwhile, as new; and answers 409 when it keeps changing', async () => {
    db.create.mockRejectedValueOnce(taken()).mockResolvedValueOnce({ id: 'row-2' } as any);
    db.findUnique.mockResolvedValueOnce(held({ fingerprint: 'another', createdAt: new Date(Date.now() - IDEMPOTENCY_KEY_TTL_MS - 1) }));
    expect(await send()).toMatchObject({ outcome: SENT, ran: true });
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { id: 'row-1' } });
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'row-2' } }));

    db.create.mockRejectedValueOnce(taken()).mockResolvedValueOnce({ id: 'row-3' } as any);
    db.findUnique.mockResolvedValueOnce(null);
    expect(await send()).toMatchObject({ outcome: SENT, ran: true });

    db.create.mockRejectedValue(taken());
    db.findUnique.mockResolvedValue(null);
    const churn = await send();
    expect(statusOf(churn.outcome)).toEqual([409, 'IDEMPOTENCY_KEY_IN_USE']);
    expect(churn.ran).toBe(false);
  });

  it('still answers when the key cannot be kept or freed, and logs it', async () => {
    db.create.mockResolvedValue({ id: 'row-1' } as any);
    db.update.mockRejectedValue(new Error('database down'));
    db.deleteMany.mockRejectedValue(new Error('database down'));

    expect((await send()).outcome).toEqual(SENT);
    const refused = await send({ answer: () => throwError(() => new HttpException('Profile not found', 404)) });
    expect(refused.outcome.getStatus()).toBe(404);

    expect(logged.mock.calls).toEqual([
      ['Could not keep the answer of idempotency key row-1: database down'],
      ['Could not release idempotency key row-1: database down'],
    ]);
  });
});

describe('IdempotencyKeyPruneCron', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('deletes the keys older than 24 hours, and logs a failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
    db.deleteMany.mockReset().mockResolvedValueOnce({ count: 2 }).mockRejectedValueOnce(new Error('database down'));
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const cron = new IdempotencyKeyPruneCron();

    await cron.prune();
    await cron.prune();

    expect(db.deleteMany).toHaveBeenCalledWith({ where: { createdAt: { lt: new Date('2026-12-13T12:00:00.000Z') } } });
    expect(logged).toHaveBeenCalledWith('The prune of idempotency keys failed: database down');
  });
});
