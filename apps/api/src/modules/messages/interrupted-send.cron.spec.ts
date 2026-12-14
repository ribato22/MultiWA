// The API fails the sends a stopped server left pending (engine-runtime's failInterruptedSends) when it starts and each
// minute, only while it hosts the engines: with ENGINE_HOST=worker the worker does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';

vi.mock('@multiwa/engine-runtime', () => ({ failInterruptedSends: vi.fn() }));

import { failInterruptedSends } from '@multiwa/engine-runtime';
import { InterruptedSendCron } from './interrupted-send.cron';

describe('InterruptedSendCron', () => {
  const events = { emit: vi.fn() } as any;
  const realtime = { emitOutgoingMessage: vi.fn() } as any;

  beforeEach(() => {
    vi.mocked(failInterruptedSends).mockReset().mockResolvedValue(0);
    vi.stubEnv('ENGINE_HOST', 'api');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sweeps when the API starts and on each tick, with its event bus and realtime emitter', async () => {
    const cron = new InterruptedSendCron(events, realtime);
    await cron.onApplicationBootstrap();
    await cron.sweep();
    expect(failInterruptedSends).toHaveBeenCalledTimes(2);
    expect(failInterruptedSends).toHaveBeenCalledWith({ events, realtime });
  });

  it('leaves it to the worker when the worker hosts the engines', async () => {
    vi.stubEnv('ENGINE_HOST', 'worker');
    await new InterruptedSendCron(events, realtime).sweep();
    expect(failInterruptedSends).not.toHaveBeenCalled();
  });

  it('logs a sweep that failed, on one line, and does not throw', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.mocked(failInterruptedSends).mockRejectedValue(new Error('db\ngone'));
    await expect(new InterruptedSendCron(events, realtime).sweep()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('The sweep of interrupted sends failed: dbgone');
  });
});
