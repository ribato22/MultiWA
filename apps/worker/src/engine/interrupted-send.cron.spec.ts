// A worker that hosts the engines fails the sends it left pending when it stopped (engine-runtime's
// failInterruptedSends), when it starts and each minute.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';

vi.mock('@multiwa/engine-runtime', () => ({ failInterruptedSends: vi.fn().mockResolvedValue(0) }));

import { failInterruptedSends } from '@multiwa/engine-runtime';
import { InterruptedSendCron } from './interrupted-send.cron';

describe('InterruptedSendCron (worker)', () => {
  const events = { emit: vi.fn() } as any;
  const realtime = { emitOutgoingMessage: vi.fn() } as any;
  afterEach(() => vi.restoreAllMocks());

  it('sweeps when the worker starts and on each tick, with its event bus and realtime publisher', async () => {
    const cron = new InterruptedSendCron(events, realtime);
    await cron.onApplicationBootstrap();
    await cron.sweep();
    expect(failInterruptedSends).toHaveBeenCalledTimes(2);
    expect(failInterruptedSends).toHaveBeenCalledWith({ events, realtime });
  });

  it('logs a sweep that failed, on one line, and does not throw', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.mocked(failInterruptedSends).mockRejectedValueOnce(new Error('db\ngone'));
    await expect(new InterruptedSendCron(events, realtime).sweep()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('The sweep of interrupted sends failed: dbgone');
  });
});
