// The inbound queue: a copy of each incoming message, due in 30 seconds, from which the message is saved when it was
// not saved at once. BullMQ is stubbed: what is checked is what the queue asks of it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const bull = vi.hoisted(() => ({ queues: [] as any[], workers: [] as any[], closed: [] as string[] }));

vi.mock('bullmq', () => ({
  Queue: class {
    handlers: Record<string, (...args: any[]) => void> = {};
    add = vi.fn(async () => ({}));
    remove = vi.fn(async () => 1);
    close = vi.fn(async () => { bull.closed.push('queue'); });
    constructor(public name: string, public opts: any) { bull.queues.push(this); }
    on(event: string, fn: (...args: any[]) => void) { this.handlers[event] = fn; return this; }
  },
  Worker: class {
    handlers: Record<string, (...args: any[]) => void> = {};
    close = vi.fn(async () => { bull.closed.push('worker'); });
    constructor(public name: string, public processor: (job: any) => Promise<unknown>, public opts: any) { bull.workers.push(this); }
    on(event: string, fn: (...args: any[]) => void) { this.handlers[event] = fn; return this; }
  },
}));

vi.mock('../../../../../packages/engine-runtime/src/inbound-message', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  saveInboundMessage: vi.fn(async () => undefined),
}));

import { InboundQueue, inboundNotSaved, saveInboundMessage, type InboundJob } from '@multiwa/engine-runtime';

const PROFILE = '1eb28399-5fe1-40ed-bd0a-39a4b8ad4858';
const URL = 'redis://redis.example.com:6379';
const job: InboundJob = { profileId: PROFILE, messageId: 'false_628123456789@c.us_ABC', from: '628123456789@c.us', type: 'chat', content: { text: 'hi' }, timestamp: 1_700_000_000_000 };
const deps = vi.fn((profileId: string) => ({ profileId }) as any);
const settle = () => new Promise((resolve) => setImmediate(resolve));

function start() {
  const inbound = new InboundQueue(deps, URL);
  const log = (inbound as any).logger;
  return {
    inbound,
    queue: bull.queues.slice(-1)[0],
    worker: bull.workers.slice(-1)[0],
    warn: vi.spyOn(log, 'warn').mockImplementation(() => undefined),
    error: vi.spyOn(log, 'error').mockImplementation(() => undefined),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  bull.queues.length = 0;
  bull.workers.length = 0;
  bull.closed.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

describe('InboundQueue', () => {
  it("is the 'inbound' queue on REDIS_URL, whose adds fail at once while Redis is away, and its worker", () => {
    const { queue, worker } = start();
    expect(queue.name).toBe('inbound');
    expect(queue.opts).toEqual({ connection: { url: URL, enableOfflineQueue: false }, skipWaitingForReady: true, skipVersionCheck: true });
    expect(worker.name).toBe('inbound');
    expect(worker.opts).toEqual({ connection: { url: URL }, concurrency: 5 });

    vi.stubEnv('REDIS_URL', 'redis://cache.example.com:6380');
    new InboundQueue(deps);
    expect(bull.queues.slice(-1)[0].opts.connection.url).toBe('redis://cache.example.com:6380');
    vi.stubEnv('REDIS_URL', '');
    new InboundQueue(deps);
    expect(bull.queues.slice(-1)[0].opts.connection.url).toBe('redis://localhost:6379');
  });

  it('saves a copy with what its profile needs', async () => {
    const { worker } = start();
    await worker.processor({ data: job });
    expect(deps).toHaveBeenCalledWith(PROFILE);
    expect(saveInboundMessage).toHaveBeenCalledWith(job, { profileId: PROFILE });
  });

  it('holds a copy due in 30 seconds with 10 tries, under an id without colons, and takes it out once saved', async () => {
    const { inbound, queue } = start();
    const withColon = { ...job, messageId: 'false_120363@g.us_ABC_628123456789:12@s.whatsapp.net' };
    const takeOut = inbound.hold(withColon);
    const id = `${PROFILE}_false_120363@g.us_ABC_628123456789_12@s.whatsapp.net`;
    expect(queue.add).toHaveBeenCalledWith('message', withColon, {
      jobId: id,
      delay: 30_000,
      attempts: 10,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: { age: 7 * 24 * 3600, count: 1000 },
    });
    expect(queue.remove).not.toHaveBeenCalled();
    takeOut();
    await settle();
    expect(queue.remove).toHaveBeenCalledWith(id);
  });

  it('a copy Redis refused is not taken out, and the log says the message has none', async () => {
    const { inbound, queue, warn } = start();
    queue.add.mockRejectedValueOnce(new Error("Stream isn't writeable and enableOfflineQueue options is false"));
    inbound.hold({ ...job, messageId: 'a\r\nb' })();
    await settle();
    expect(queue.remove).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("Incoming message ab has no copy in the inbound queue: Stream isn't writeable and enableOfflineQueue options is false");
  });

  it('leaves a copy that cannot be taken out (it is being saved): it finds the message saved', async () => {
    const { inbound, queue } = start();
    queue.remove.mockRejectedValueOnce(new Error('Job is locked'));
    inbound.hold(job)();
    await settle(); // no unhandled rejection
    expect(queue.remove).toHaveBeenCalledOnce();
  });

  it('logs and reports a copy that was not saved after its last try, and not the tries before', () => {
    const { worker, error } = start();
    const notSaved = vi.fn();
    inboundNotSaved.on('notSaved', notSaved);
    try {
      worker.handlers.failed({ attemptsMade: 9, data: job }, new Error('Connection terminated'));
      worker.handlers.failed(undefined, new Error('Connection terminated'));
      expect(error).not.toHaveBeenCalled();
      expect(notSaved).not.toHaveBeenCalled();
      worker.handlers.failed({ attemptsMade: 10, data: { ...job, messageId: 'x\ny' } }, new Error('Connection terminated'));
      expect(error).toHaveBeenCalledWith('Incoming message xy was not saved after 10 tries: Connection terminated');
      expect(notSaved).toHaveBeenCalledOnce();
    } finally {
      inboundNotSaved.off('notSaved', notSaved);
    }
  });

  it('a listener that throws does not break the failed handler', () => {
    const { worker } = start();
    const boom = () => { throw new Error('metrics down'); };
    inboundNotSaved.on('notSaved', boom);
    try {
      expect(() => worker.handlers.failed({ attemptsMade: 10, data: job }, new Error('x'))).not.toThrow();
    } finally {
      inboundNotSaved.off('notSaved', boom);
    }
  });

  it('logs the connection errors of the queue and of the worker instead of throwing them', () => {
    const { queue, worker, warn } = start();
    queue.handlers.error(new Error('ECONNREFUSED'));
    worker.handlers.error(new Error('ECONNRESET'));
    expect(warn.mock.calls).toEqual([['Inbound queue: ECONNREFUSED'], ['Inbound queue worker: ECONNRESET']]);
  });

  it('closes the worker first, waiting for the copies being saved, then the queue', async () => {
    const { inbound } = start();
    await inbound.close();
    expect(bull.closed).toEqual(['worker', 'queue']);
  });
});
