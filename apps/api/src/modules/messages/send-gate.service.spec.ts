// SendGateService unit tests
// Proves per-profile serialization, the daily-limit 429, null=unlimited, that a
// failed/429 send does NOT wedge the per-profile queue (chain poisoning), and that
// a send that never settles does not either (504 SEND_TIMEOUT).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpException, HttpStatus } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    profile: { findUnique: vi.fn(), update: vi.fn() },
  },
}));

import { prisma } from '@multiwa/database';
import { SendGateService, SEND_TIMEOUT_MS, sendGateRejections } from '@multiwa/engine-runtime';

/** The codes the gate reports while `run` runs. */
async function reported(run: () => Promise<unknown>): Promise<string[]> {
  const reasons: string[] = [];
  const listener = (reason: string) => reasons.push(reason);
  sendGateRejections.on('rejected', listener);
  try {
    await run();
  } finally {
    sendGateRejections.off('rejected', listener);
  }
  return reasons;
}

const FUTURE = new Date(Date.now() + 60 * 60 * 1000); // avoids the lazy-reset path

function profileRow(over: Partial<any> = {}) {
  return {
    messageDelayMs: 0,
    dailyMessageLimit: null,
    dailyMessageCount: 0,
    dailyResetAt: FUTURE,
    ...over,
  };
}

describe('SendGateService', () => {
  let gate: SendGateService;

  beforeEach(() => {
    vi.mocked(prisma.profile.findUnique).mockReset();
    vi.mocked(prisma.profile.update).mockReset().mockResolvedValue({} as any);
    gate = new SendGateService();
  });

  it('serializes sends for the same profile (no overlap)', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(profileRow() as any);

    let active = 0;
    let maxActive = 0;
    const sendFn = () =>
      new Promise<string>((resolve) => {
        active++;
        maxActive = Math.max(maxActive, active);
        setTimeout(() => {
          active--;
          resolve('ok');
        }, 20);
      });

    await Promise.all([
      gate.executeWithGate('p1', sendFn),
      gate.executeWithGate('p1', sendFn),
      gate.executeWithGate('p1', sendFn),
    ]);

    expect(maxActive).toBe(1); // never two sends in flight for one profile
  });

  it('rejects with 429 once the daily limit is reached, without calling sendFn', async () => {
    let count = 0;
    vi.mocked(prisma.profile.findUnique).mockImplementation(
      (async () => profileRow({ dailyMessageLimit: 2, dailyMessageCount: count })) as any,
    );
    vi.mocked(prisma.profile.update).mockImplementation((async (args: any) => {
      if (args?.data?.dailyMessageCount?.increment) count += 1;
      return {};
    }) as any);

    const sendFn = vi.fn().mockResolvedValue('ok');

    await expect(gate.executeWithGate('p1', sendFn)).resolves.toBe('ok'); // count 0 -> 1
    await expect(gate.executeWithGate('p1', sendFn)).resolves.toBe('ok'); // count 1 -> 2
    await expect(gate.executeWithGate('p1', sendFn)).rejects.toBeInstanceOf(HttpException); // count 2 >= 2

    expect(sendFn).toHaveBeenCalledTimes(2); // third never sent
  });

  it('reports each send it stops, by its code, and no send that failed in the engine', async () => {
    vi.mocked(prisma.profile.findUnique)
      .mockResolvedValueOnce(profileRow({ dailyMessageLimit: 1, dailyMessageCount: 1 }) as any)
      .mockResolvedValue(profileRow() as any);

    const reasons = await reported(async () => {
      await expect(gate.executeWithGate('p1', vi.fn())).rejects.toBeInstanceOf(HttpException);
      await expect(gate.executeWithGate('p1', () => Promise.reject(new Error('engine down')))).rejects.toThrow();
      const gone = new HttpException('Profile not connected', HttpStatus.CONFLICT);
      await expect(gate.executeWithGate('p1', () => Promise.reject(gone))).rejects.toBe(gone);
    });

    expect(reasons).toEqual(['DAILY_LIMIT_REACHED']);
  });

  it('never throws 429 when the limit is null (unlimited)', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(
      profileRow({ dailyMessageLimit: null, dailyMessageCount: 9999 }) as any,
    );
    const sendFn = vi.fn().mockResolvedValue('ok');
    await expect(gate.executeWithGate('p1', sendFn)).resolves.toBe('ok');
    expect(sendFn).toHaveBeenCalled();
  });

  it('does not wedge the per-profile chain after a send failure', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(profileRow() as any);

    await expect(
      gate.executeWithGate('p1', () => Promise.reject(new Error('engine boom'))),
    ).rejects.toThrow('engine boom');

    // The next send for the SAME profile must still run.
    const ok = vi.fn().mockResolvedValue('recovered');
    await expect(gate.executeWithGate('p1', ok)).resolves.toBe('recovered');
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('does not wedge the chain after a 429', async () => {
    vi.mocked(prisma.profile.findUnique)
      .mockResolvedValueOnce(profileRow({ dailyMessageLimit: 1, dailyMessageCount: 1 }) as any) // 429
      .mockResolvedValue(profileRow() as any); // subsequent: unlimited

    await expect(gate.executeWithGate('p1', vi.fn())).rejects.toBeInstanceOf(HttpException);

    const ok = vi.fn().mockResolvedValue('ok');
    await expect(gate.executeWithGate('p1', ok)).resolves.toBe('ok');
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('does not count a send the engine reports as failed', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(profileRow() as any);
    const failed = { success: false, error: 'Client not ready' };

    await expect(gate.executeWithGate('p1', async () => failed)).resolves.toBe(failed);

    expect(prisma.profile.update).not.toHaveBeenCalled(); // nothing went out
  });
});

// 2026-11-01: a profile's send chain stopped moving: every later send waited behind a
// stuck one, and 2,493 messages sat `pending` until a restart.
describe('SendGateService send timeout', () => {
  let gate: SendGateService;
  const increments = () =>
    vi.mocked(prisma.profile.update).mock.calls.filter(([a]: any[]) => a?.data?.dailyMessageCount?.increment === 1).length;
  /** Starts a send that settles only when the test says so, and records how the gate answered. */
  const startSend = () => {
    const send: { outcome: unknown; finish: (r: unknown) => void; fail: (e: Error) => void } = {
      outcome: 'pending',
      finish: () => {},
      fail: () => {},
    };
    gate
      .executeWithGate('p1', () => new Promise((resolve, reject) => ((send.finish = resolve), (send.fail = reject))))
      .then(
        () => (send.outcome = 'resolved'),
        (e) => (send.outcome = e),
      );
    return send;
  };
  const expectTimedOut = (outcome: unknown) => {
    expect(outcome).toBeInstanceOf(HttpException);
    expect((outcome as HttpException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
    expect((outcome as HttpException).getResponse()).toMatchObject({ error: 'SEND_TIMEOUT' });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue(profileRow() as any);
    vi.mocked(prisma.profile.update).mockReset().mockResolvedValue({} as any);
    gate = new SendGateService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails a send that never settles with 504 SEND_TIMEOUT and frees the profile', async () => {
    let send: ReturnType<typeof startSend> | undefined;
    const reasons = await reported(async () => {
      send = startSend();
      await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    });

    expectTimedOut(send!.outcome);
    expect(reasons).toEqual(['SEND_TIMEOUT']);
    expect(increments()).toBe(0); // it did not go out, so it does not count
    // The next send of the same profile is no longer stuck behind it.
    await expect(gate.executeWithGate('p1', async () => 'next')).resolves.toBe('next');
  });

  it('counts a timed-out send once it does finish, as it went out after all', async () => {
    const send = startSend();
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    expectTimedOut(send.outcome);
    expect(increments()).toBe(0);

    send.finish({ success: true, messageId: 'wa-late' });
    await vi.advanceTimersByTimeAsync(0);

    expect(increments()).toBe(1);
  });

  it('does not count a timed-out send that finishes as an engine failure', async () => {
    const send = startSend();
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    expectTimedOut(send.outcome);

    send.finish({ success: false, error: 'Runtime.callFunctionOn timed out' });
    await vi.advanceTimersByTimeAsync(0);

    expect(increments()).toBe(0);
  });

  it('ignores a timed-out send that later throws (no count, no unhandled rejection)', async () => {
    const send = startSend();
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    expectTimedOut(send.outcome);

    send.fail(new Error('Protocol error: Target closed'));
    await vi.advanceTimersByTimeAsync(0);

    expect(increments()).toBe(0);
  });

  it('leaves no timer behind a send that finished in time', async () => {
    await expect(gate.executeWithGate('p1', async () => ({ success: true }))).resolves.toEqual({ success: true });

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    expect(increments()).toBe(1); // counted once, never again by a stale timer
  });
});

// A send through the API waits its turn at most maxWaitMs: a client or a proxy that gives up on the request first may
// send it again while the first still goes out.
describe('SendGateService wait bound', () => {
  const PACE = 10_000;
  let gate: SendGateService;
  const sent = () => Promise.resolve({ success: true });
  /** Records how the gate answered a send: 'waiting' until it does. */
  const track = (run: Promise<unknown>) => {
    const send = { outcome: 'waiting' as unknown };
    run.then(
      () => (send.outcome = 'sent'),
      (e) => (send.outcome = e),
    );
    return send;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue(profileRow({ messageDelayMs: PACE }) as any);
    vi.mocked(prisma.profile.update).mockReset().mockResolvedValue({} as any);
    gate = new SendGateService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses at once a send its profile's earlier sends would hold too long, and lets one with no bound wait", async () => {
    await gate.executeWithGate('p1', sent, undefined, false, undefined, 15_000); // nothing before it: goes at once
    const second = track(gate.executeWithGate('p1', sent, undefined, false, undefined, 15_000)); // owes 10 s of pacing
    await vi.advanceTimersByTimeAsync(0);
    const refusedSend = vi.fn();
    let third: { outcome: unknown } | undefined;
    const reasons = await reported(async () => {
      third = track(gate.executeWithGate('p1', refusedSend, undefined, false, undefined, 15_000)); // 10 s, then 10 s behind the second
      await vi.advanceTimersByTimeAsync(0);
    });
    const unbounded = track(gate.executeWithGate('p1', () => Promise.reject(new Error('Client not ready')), undefined, false));
    await vi.advanceTimersByTimeAsync(0);

    expect(third!.outcome).toBeInstanceOf(HttpException);
    expect((third!.outcome as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((third!.outcome as HttpException).getResponse()).toEqual({
      error: 'SEND_QUEUE_FULL',
      message: "The profile's earlier sends would hold this one for about 20 s, longer than the 15 s a send through the API may wait",
      retryInMs: 5_000,
    });
    expect(reasons).toEqual(['SEND_QUEUE_FULL']);
    expect(refusedSend).not.toHaveBeenCalled();
    expect([second.outcome, unbounded.outcome]).toEqual(['waiting', 'waiting']);

    await vi.advanceTimersByTimeAsync(PACE);
    expect(second.outcome).toBe('sent');
    await vi.advanceTimersByTimeAsync(PACE);
    expect(unbounded.outcome).toEqual(new Error('Client not ready'));

    // Both left the chain, the failed one too: a bounded send owes only the pacing again.
    const later = track(gate.executeWithGate('p1', sent, undefined, false, undefined, 15_000));
    await vi.advanceTimersByTimeAsync(PACE);
    expect(later.outcome).toBe('sent');
  });

  it('refuses a send held past its bound by slow earlier sends when its turn comes, and sends one with no bound', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(profileRow() as any); // no pacing: the estimate is 0 s
    // The engine takes 20 s over the first send, longer than the 15 s the second may wait.
    const first = track(gate.executeWithGate('p1', () => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 20_000)), undefined, false));
    const lateSend = vi.fn(sent);
    const late = track(gate.executeWithGate('p1', lateSend, undefined, false, undefined, 15_000));
    const unbounded = track(gate.executeWithGate('p1', sent, undefined, false));
    await vi.advanceTimersByTimeAsync(5_000);
    const inTime = track(gate.executeWithGate('p1', sent, undefined, false, undefined, 15_000)); // waits 15 s: within its bound
    await vi.advanceTimersByTimeAsync(14_999);
    expect([first.outcome, late.outcome, unbounded.outcome, inTime.outcome]).toEqual(['waiting', 'waiting', 'waiting', 'waiting']);

    const reasons = await reported(() => vi.advanceTimersByTimeAsync(1));

    expect(first.outcome).toBe('sent');
    expect(late.outcome).toBeInstanceOf(HttpException);
    expect((late.outcome as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((late.outcome as HttpException).getResponse()).toEqual({
      error: 'SEND_QUEUE_FULL',
      message: "The profile's earlier sends held this one for about 20 s, longer than the 15 s a send through the API may wait",
      retryInMs: 5_000,
    });
    expect(lateSend).not.toHaveBeenCalled();
    expect(reasons).toEqual(['SEND_QUEUE_FULL']);
    expect([unbounded.outcome, inTime.outcome]).toEqual(['sent', 'sent']);
  });

  it('counts the jitter at its most, and the default pace for a profile with none', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(profileRow({ messageDelayMs: PACE, messageDelayJitterMs: PACE }) as any);
    await gate.executeWithGate('p1', sent, undefined, false);
    const refused = await gate.executeWithGate('p1', sent, undefined, false, undefined, 15_000).catch((e: HttpException) => e.getResponse());
    expect(refused).toMatchObject({ error: 'SEND_QUEUE_FULL', retryInMs: 5_000 });

    vi.mocked(prisma.profile.findUnique).mockResolvedValue(profileRow({ messageDelayMs: null }) as any);
    await gate.executeWithGate('p2', sent, undefined, false);
    const tooLong = await gate.executeWithGate('p2', sent, undefined, false, undefined, 1_000).catch((e: HttpException) => e.getResponse());
    expect(tooLong).toMatchObject({ error: 'SEND_QUEUE_FULL', retryInMs: 500 });
  });
});

// The lazy reset: the counters' reset when the cron has not run yet, at the same midnight, of the organization's zone.
describe('SendGateService daily reset', () => {
  let gate: SendGateService;
  const NOW = new Date('2026-12-14T05:00:00Z'); // 00:00 in New York
  const resets = () => vi.mocked(prisma.profile.update).mock.calls.map(([a]: any[]) => a).filter((a) => a.data.dailyResetAt);

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    vi.mocked(prisma.profile.findUnique).mockReset();
    vi.mocked(prisma.profile.update).mockReset().mockResolvedValue({} as any);
    gate = new SendGateService();
  });
  afterEach(() => vi.useRealTimers());

  it("resets a due profile's counters until the next midnight of its organization's time zone, only while still due", async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(
      profileRow({ dailyMessageCount: 7, dailyResetAt: new Date('2026-12-14T05:00:00Z'), workspace: { organization: { timezone: 'America/New_York' } } }) as any,
    );
    await expect(gate.executeWithGate('p1', async () => 'ok')).resolves.toBe('ok');
    expect(resets()).toEqual([
      {
        where: { id: 'p1', OR: [{ dailyResetAt: null }, { dailyResetAt: { lte: NOW } }] },
        data: { dailyMessageCount: 0, coldMessageCount: 0, dailyResetAt: new Date('2026-12-15T05:00:00Z') },
      },
    ]);
    expect(vi.mocked(prisma.profile.findUnique).mock.calls[0][0]).toMatchObject({
      select: { workspace: { select: { organization: { select: { timezone: true } } } } },
    });
  });

  it("counts from 0 after the reset, and a refusal names the organization's next midnight", async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(
      profileRow({ dailyMessageLimit: 1, dailyMessageCount: 1, dailyResetAt: null, workspace: { organization: { timezone: 'Asia/Kolkata' } } }) as any,
    );
    await expect(gate.executeWithGate('p1', async () => 'ok')).resolves.toBe('ok'); // 1 of 1 was yesterday's

    vi.mocked(prisma.profile.findUnique).mockResolvedValue(
      profileRow({ dailyMessageLimit: 1, dailyMessageCount: 1, dailyResetAt: new Date('2026-12-14T18:30:00Z') }) as any,
    );
    const refused = await gate.executeWithGate('p1', async () => 'ok').catch((e: HttpException) => e.getResponse());
    expect(refused).toMatchObject({ error: 'DAILY_LIMIT_REACHED', resetAt: new Date('2026-12-14T18:30:00Z') });
    expect(resets()[0].data.dailyResetAt).toEqual(new Date('2026-12-14T18:30:00Z')); // 00:00 in Kolkata
  });

  it('sends on when the cron reset the profile first, and fails on any other error of the reset', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(profileRow({ dailyResetAt: null }) as any);
    vi.mocked(prisma.profile.update).mockRejectedValueOnce(Object.assign(new Error('No record'), { code: 'P2025' }));
    await expect(gate.executeWithGate('p1', async () => 'ok')).resolves.toBe('ok');

    vi.mocked(prisma.profile.update).mockRejectedValueOnce(new Error('connection lost'));
    const send = vi.fn();
    await expect(gate.executeWithGate('p1', send)).rejects.toThrow('connection lost');
    expect(send).not.toHaveBeenCalled();
  });
});
