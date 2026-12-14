// The send policy around the gate: the warm-up ramp, the cap of each lane, which sends are cold (business-initiated)
// and the cold-lane circuit breaker, in the functions and in SendGateService. send-gate.service.spec.ts covers the
// gate's order, delay, daily limit and timeout; send-gate-repeat.spec.ts its repeat suppressor.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    profile: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    conversation: { findMany: vi.fn() },
    message: { findFirst: vi.fn(), findMany: vi.fn() },
    call: { findFirst: vi.fn() },
  },
}));

import { prisma } from '@multiwa/database';
import {
  SendGateService,
  effectiveDailyCap,
  effectiveCapForLane,
  classifyColdSend,
  isColdCircuitBlocking,
  evaluateColdCircuit,
  COLD_CIRCUIT_COOLDOWN_MS,
  sendGateRejections,
} from '@multiwa/engine-runtime';

const db = prisma as any;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

beforeEach(() => {
  vi.clearAllMocks();
  db.profile.update.mockResolvedValue({});
  db.profile.updateMany.mockResolvedValue({ count: 1 });
  db.conversation.findMany.mockResolvedValue([]);
  db.message.findFirst.mockResolvedValue(null);
  db.message.findMany.mockResolvedValue([]);
  db.call.findFirst.mockResolvedValue(null);
});

describe('effectiveDailyCap: the warm-up ramp', () => {
  // Day 0 is the day of the anchor in the organization's zone, by default Asia/Jakarta (UTC+7): 2026-12-01 there.
  const startedAt = new Date('2026-12-01T10:00:00+07:00');
  const ramp = { dailyMessageLimit: 100, warmupEnabled: true, warmupStartPerDay: 20, warmupRampDays: 5, warmupStartedAt: startedAt };

  it('climbs from the start cap to the daily limit over the ramp days, one step a day of Asia/Jakarta by default', () => {
    const on = (iso: string) => effectiveDailyCap(ramp, new Date(iso));
    expect(on('2026-12-01T23:59:00+07:00')).toBe(20); // day 0
    expect(on('2026-12-02T00:00:00+07:00')).toBe(40); // day 1 starts at midnight WIB (17:00 UTC), not UTC midnight
    expect(on('2026-12-03T12:00:00+07:00')).toBe(60);
    expect(on('2026-12-04T12:00:00+07:00')).toBe(80);
    expect(on('2026-12-05T12:00:00+07:00')).toBe(100); // the last ramp day is the full limit
    expect(on('2027-01-01T12:00:00+07:00')).toBe(100);
  });

  it("steps at the midnight of the organization's time zone", () => {
    const on = (iso: string) => effectiveDailyCap(ramp, new Date(iso), 'America/New_York');
    // The anchor, 2026-12-01 03:00 UTC, is still 30 November in New York: day 0 lasts until its midnight there.
    expect(on('2026-12-01T04:59:00Z')).toBe(20);
    expect(on('2026-12-01T05:00:00Z')).toBe(40); // 1 December, 00:00 in New York
    expect(effectiveCapForLane({ ...ramp, coldDailyLimit: null }, true, new Date('2026-12-01T05:00:00Z'), 'America/New_York')).toBe(40);
  });

  it('is the start cap before the anchor, and never above the daily limit', () => {
    expect(effectiveDailyCap(ramp, new Date('2026-11-20T12:00:00+07:00'))).toBe(20);
    expect(effectiveDailyCap({ ...ramp, warmupStartPerDay: 150 }, startedAt)).toBe(100);
  });

  it('a 1-day ramp is the start cap on day 0 and the limit from day 1', () => {
    const oneDay = { ...ramp, warmupRampDays: 1 };
    expect(effectiveDailyCap(oneDay, startedAt)).toBe(20);
    expect(effectiveDailyCap(oneDay, new Date('2026-12-02T08:00:00+07:00'))).toBe(100);
  });

  it('is the plain daily limit without warm-up, or with an incomplete warm-up', () => {
    expect(effectiveDailyCap({ ...ramp, warmupEnabled: false }, startedAt)).toBe(100);
    expect(effectiveDailyCap({ ...ramp, warmupRampDays: 0 }, startedAt)).toBe(100);
    expect(effectiveDailyCap({ ...ramp, warmupStartPerDay: null }, startedAt)).toBe(100);
    expect(effectiveDailyCap({ ...ramp, warmupStartedAt: null }, startedAt)).toBe(100);
  });

  it('is unlimited without a daily limit: there is nothing to ramp to', () => {
    expect(effectiveDailyCap({ ...ramp, dailyMessageLimit: null }, startedAt)).toBeNull();
    expect(effectiveDailyCap({ dailyMessageLimit: null }, startedAt)).toBeNull();
  });
});

describe('effectiveCapForLane', () => {
  const day0 = new Date('2026-12-01T10:00:00+07:00');
  const warm = { warmupEnabled: true, warmupStartPerDay: 10, warmupRampDays: 7, warmupStartedAt: day0 };

  it('a reply has the plain daily limit, which the warm-up does not slow', () => {
    expect(effectiveCapForLane({ ...warm, dailyMessageLimit: 2000, coldDailyLimit: 50 }, false, day0)).toBe(2000);
    expect(effectiveCapForLane({ dailyMessageLimit: null }, false, day0)).toBeNull();
  });

  it('a cold send has the cold limit, else the daily limit, else 250, ramped by the warm-up', () => {
    expect(effectiveCapForLane({ dailyMessageLimit: 2000, coldDailyLimit: 50 }, true, day0)).toBe(50);
    expect(effectiveCapForLane({ dailyMessageLimit: 2000, coldDailyLimit: null }, true, day0)).toBe(2000);
    expect(effectiveCapForLane({ dailyMessageLimit: null, coldDailyLimit: null }, true, day0)).toBe(250);
    expect(effectiveCapForLane({ ...warm, dailyMessageLimit: 2000, coldDailyLimit: 50 }, true, day0)).toBe(10);
  });
});

describe('classifyColdSend', () => {
  const now = new Date('2026-12-13T12:00:00Z');
  const PHONE = '6281234567890@s.whatsapp.net';

  it('a send without a recipient, or to a group, broadcast list or channel, is never cold', async () => {
    for (const to of [undefined, '120363000000000000@g.us', 'status@broadcast', '120363000000000001@newsletter']) {
      expect(await classifyColdSend('p1', to, 24, now)).toBe(false);
    }
    expect(db.message.findFirst).not.toHaveBeenCalled();
  });

  it('is a reply while the recipient wrote within the service window, and cold after it', async () => {
    db.message.findFirst.mockResolvedValueOnce({ timestamp: new Date(now.getTime() - 23 * HOUR) });
    expect(await classifyColdSend('p1', PHONE, 24, now)).toBe(false);
    db.message.findFirst.mockResolvedValueOnce({ timestamp: new Date(now.getTime() - 25 * HOUR) });
    expect(await classifyColdSend('p1', PHONE, 24, now)).toBe(true);
    expect(await classifyColdSend('p1', PHONE, 24, now)).toBe(true); // never wrote
  });

  it('looks for the recipient under its phone JID and the @lid its chat is linked to', async () => {
    db.conversation.findMany.mockResolvedValueOnce([{ jid: PHONE, metadata: { lidJid: '99887766@lid' } }]);
    await classifyColdSend('p1', '6281234567890@c.us', 24, now);
    expect(db.conversation.findMany.mock.calls[0][0].where.OR[0]).toEqual({ jid: PHONE });
    expect(db.message.findFirst.mock.calls[0][0].where.conversation.is.jid.in.sort()).toEqual([PHONE, '99887766@lid'].sort());
  });

  it('an incoming call within the window makes it a reply; a call lookup that fails leaves it cold', async () => {
    db.call.findFirst.mockResolvedValueOnce({ id: 'c1' });
    expect(await classifyColdSend('p1', PHONE, 24, now)).toBe(false);
    expect(db.call.findFirst.mock.calls[0][0].where.startedAt.gte).toEqual(new Date(now.getTime() - 24 * HOUR));
    db.call.findFirst.mockRejectedValueOnce(new Error('relation "calls" does not exist'));
    expect(await classifyColdSend('p1', PHONE, 24, now)).toBe(true);
  });
});

describe('isColdCircuitBlocking', () => {
  const now = new Date('2026-12-13T12:00:00Z');

  it('blocks only while the circuit is open and in its cooldown', () => {
    expect(isColdCircuitBlocking('closed', new Date(now.getTime() - MIN), now)).toBe(false);
    expect(isColdCircuitBlocking('open', new Date(now.getTime() - MIN), now)).toBe(true);
    expect(isColdCircuitBlocking('open', new Date(now.getTime() - COLD_CIRCUIT_COOLDOWN_MS), now)).toBe(false);
    expect(isColdCircuitBlocking('open', null, now)).toBe(false);
  });
});

describe('evaluateColdCircuit', () => {
  const outcomes = (delivered: number, failed: number) => [
    ...Array.from({ length: delivered }, () => ({ status: 'delivered' })),
    ...Array.from({ length: failed }, () => ({ status: 'unknown' })),
  ];

  it('an open circuit closes on a delivered cold message, once', async () => {
    db.profile.findUnique.mockResolvedValue({ coldCircuitState: 'open' });
    expect(await evaluateColdCircuit('p1', true)).toBe('closed');
    expect(db.profile.updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', coldCircuitState: 'open' },
      data: { coldCircuitState: 'closed', coldCircuitOpenedAt: null },
    });
    db.profile.updateMany.mockResolvedValueOnce({ count: 0 }); // another ack closed it first
    expect(await evaluateColdCircuit('p1', true)).toBeNull();
  });

  it('an open circuit that fails again starts its cooldown again', async () => {
    db.profile.findUnique.mockResolvedValue({ coldCircuitState: 'open' });
    expect(await evaluateColdCircuit('p1', false)).toBeNull();
    const { where, data } = db.profile.updateMany.mock.calls[0][0];
    expect(where).toEqual({ id: 'p1', coldCircuitState: 'open' });
    expect(data.coldCircuitOpenedAt).toBeInstanceOf(Date);
  });

  it('a closed circuit opens when under 40 % of the last cold messages sent were delivered', async () => {
    db.profile.findUnique.mockResolvedValue({ coldCircuitState: 'closed' });
    db.message.findMany.mockResolvedValue(outcomes(1, 4));
    expect(await evaluateColdCircuit('p1', false)).toBe('opened');
    expect(db.profile.updateMany.mock.calls[0][0].where).toEqual({ id: 'p1', coldCircuitState: 'closed' });
    // Only what WhatsApp acknowledged counts: not a send the gate refused, which never got a WhatsApp id.
    const query = db.message.findMany.mock.calls[0][0];
    expect(query.where).toMatchObject({ profileId: 'p1', lane: 'cold', direction: 'outgoing', NOT: { messageId: { startsWith: 'pending_' } } });
    expect(query.where.status.in).not.toContain('failed');
    expect(query.take).toBe(10);
  });

  it('stays closed at 40 % delivered, with fewer than 5 outcomes, or when another ack opened it first', async () => {
    db.profile.findUnique.mockResolvedValue({ coldCircuitState: 'closed' });
    db.message.findMany.mockResolvedValueOnce(outcomes(2, 3));
    expect(await evaluateColdCircuit('p1', false)).toBeNull();
    db.message.findMany.mockResolvedValueOnce(outcomes(0, 4));
    expect(await evaluateColdCircuit('p1', false)).toBeNull();
    expect(db.profile.updateMany).not.toHaveBeenCalled();
    db.message.findMany.mockResolvedValueOnce(outcomes(0, 5));
    db.profile.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await evaluateColdCircuit('p1', false)).toBeNull();
  });

  it('does nothing for a profile that is gone', async () => {
    db.profile.findUnique.mockResolvedValue(null);
    expect(await evaluateColdCircuit('p1', false)).toBeNull();
    expect(db.message.findMany).not.toHaveBeenCalled();
  });
});

describe('SendGateService: the cold lane', () => {
  const FUTURE = new Date(Date.now() + HOUR); // no daily reset during the test
  const profileRow = (over: Record<string, unknown> = {}) => ({
    messageDelayMs: 0,
    dailyMessageLimit: null,
    dailyMessageCount: 0,
    dailyResetAt: FUTURE,
    coldDailyLimit: null,
    coldMessageCount: 0,
    coldCircuitState: 'closed',
    coldCircuitOpenedAt: null,
    ...over,
  });

  async function refusal(run: () => Promise<unknown>) {
    const reported: string[] = [];
    const listener = (code: string) => reported.push(code);
    sendGateRejections.on('rejected', listener);
    try {
      await run();
    } catch (err) {
      return { body: (err as HttpException).getResponse() as Record<string, any>, status: (err as HttpException).getStatus(), reported };
    } finally {
      sendGateRejections.off('rejected', listener);
    }
    throw new Error('the send was not refused');
  }

  it('refuses a cold send while the circuit is open, until its cooldown ends, and lets a reply through', async () => {
    const openedAt = new Date(Date.now() - MIN);
    db.profile.findUnique.mockResolvedValue(profileRow({ coldCircuitState: 'open', coldCircuitOpenedAt: openedAt }));
    const gate = new SendGateService();
    const send = vi.fn().mockResolvedValue({ success: true });

    const { body, status, reported } = await refusal(() => gate.executeWithGate('p1', send, 'a@s.whatsapp.net', true));
    expect(status).toBe(429);
    expect(body).toMatchObject({ error: 'COLD_CIRCUIT_OPEN', lane: 'cold' });
    expect(body.retryAt).toEqual(new Date(openedAt.getTime() + COLD_CIRCUIT_COOLDOWN_MS));
    expect(reported).toEqual(['COLD_CIRCUIT_OPEN']);
    expect(send).not.toHaveBeenCalled();

    await expect(gate.executeWithGate('p1', send, 'a@s.whatsapp.net', false)).resolves.toEqual({ success: true });
  });

  it('after the cooldown lets one probe through: the send that moves the cooldown on', async () => {
    const openedAt = new Date(Date.now() - COLD_CIRCUIT_COOLDOWN_MS - MIN);
    db.profile.findUnique.mockResolvedValue(profileRow({ coldCircuitState: 'open', coldCircuitOpenedAt: openedAt }));
    const gate = new SendGateService();
    const send = vi.fn().mockResolvedValue({ success: true });

    await expect(gate.executeWithGate('p1', send, 'a@s.whatsapp.net', true)).resolves.toEqual({ success: true });
    const claim = db.profile.updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({ id: 'p1', coldCircuitState: 'open', coldCircuitOpenedAt: openedAt });
    expect(claim.data.coldCircuitOpenedAt.getTime()).toBeGreaterThan(openedAt.getTime());

    db.profile.updateMany.mockResolvedValueOnce({ count: 0 }); // another send took the probe
    const { body } = await refusal(() => gate.executeWithGate('p1', send, 'b@s.whatsapp.net', true));
    expect(body.error).toBe('COLD_CIRCUIT_OPEN');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses a cold send at the cold limit while replies go on, and counts a cold send on both counters', async () => {
    db.profile.findUnique.mockResolvedValue(profileRow({ coldDailyLimit: 3, coldMessageCount: 3, dailyMessageCount: 40 }));
    const gate = new SendGateService();
    const send = vi.fn().mockResolvedValue({ success: true });

    const { body } = await refusal(() => gate.executeWithGate('p1', send, 'a@s.whatsapp.net', true));
    expect(body).toMatchObject({ error: 'COLD_DAILY_LIMIT_REACHED', lane: 'cold', limit: 3, count: 3 });

    await gate.executeWithGate('p1', send, 'a@s.whatsapp.net', false);
    expect(db.profile.update).toHaveBeenLastCalledWith({ where: { id: 'p1' }, data: { dailyMessageCount: { increment: 1 } } });

    db.profile.findUnique.mockResolvedValue(profileRow({ coldDailyLimit: 3, coldMessageCount: 2 }));
    await gate.executeWithGate('p1', send, 'a@s.whatsapp.net', true);
    expect(db.profile.update).toHaveBeenLastCalledWith({
      where: { id: 'p1' },
      data: { dailyMessageCount: { increment: 1 }, coldMessageCount: { increment: 1 } },
    });
  });

  it('classifies a send its caller did not: a recipient who never wrote is cold', async () => {
    db.profile.findUnique.mockResolvedValue(profileRow({ coldDailyLimit: 1, coldMessageCount: 1 }));
    const gate = new SendGateService();
    const { body } = await refusal(() => gate.executeWithGate('p1', vi.fn(), '6281234567890@s.whatsapp.net'));
    expect(body.error).toBe('COLD_DAILY_LIMIT_REACHED');
    expect(db.message.findFirst).toHaveBeenCalled();
  });
});
