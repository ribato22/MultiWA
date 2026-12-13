// OutboundSendConsumer: the API drains the outbound-send queue itself only when sends are durable (DURABLE_SEND=true)
// and the engine runs in the API. With ENGINE_HOST=worker the worker drains it, so the API must not.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { workers, connections } = vi.hoisted(() => ({ workers: [] as any[], connections: [] as any[] }));
vi.mock('bullmq', () => ({
  Worker: class {
    handlers: Record<string, (...args: any[]) => void> = {};
    close = vi.fn(async () => undefined);
    constructor(
      public name: string,
      public processor: (job: any) => Promise<void>,
      public opts: any,
    ) {
      workers.push(this);
    }
    on(event: string, handler: (...args: any[]) => void) {
      this.handlers[event] = handler;
      return this;
    }
  },
}));
vi.mock('ioredis', () => ({
  default: class {
    quit = vi.fn(async () => 'OK');
    constructor(
      public url: string,
      public opts: any,
    ) {
      connections.push(this);
    }
  },
}));
vi.mock('./messages.service', () => ({ MessagesService: class {} }));

import { OutboundSendConsumer } from './outbound-send.consumer';
import { OUTBOUND_SEND_MAX_ATTEMPTS } from './outbound-send';

describe('OutboundSendConsumer', () => {
  const deliverQueued = vi.fn(async () => undefined);
  const saved = { DURABLE_SEND: process.env.DURABLE_SEND, ENGINE_HOST: process.env.ENGINE_HOST };
  const consumer = (config: Record<string, string> = {}) =>
    new OutboundSendConsumer({ get: (key: string) => config[key] } as any, { deliverQueued } as any);

  beforeEach(() => {
    workers.length = 0;
    connections.length = 0;
    deliverQueued.mockClear();
    process.env.DURABLE_SEND = 'true';
    delete process.env.ENGINE_HOST;
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('stays idle when the worker hosts the engine, or sends are not durable', async () => {
    process.env.ENGINE_HOST = 'worker';
    consumer().onModuleInit();
    delete process.env.ENGINE_HOST;
    process.env.DURABLE_SEND = 'false';
    const idle = consumer();
    idle.onModuleInit();
    expect(workers).toEqual([]);
    expect(connections).toEqual([]);
    await expect(idle.onModuleDestroy()).resolves.toBeUndefined();
  });

  it('drains outbound-send with the configured Redis and concurrency, 10 by default', () => {
    consumer({ REDIS_URL: 'redis://redis.example.com:6379', OUTBOUND_SEND_CONCURRENCY: '4' }).onModuleInit();
    consumer().onModuleInit();
    expect(connections.map((c) => [c.url, c.opts])).toEqual([
      ['redis://redis.example.com:6379', { maxRetriesPerRequest: null }],
      ['redis://localhost:6379', { maxRetriesPerRequest: null }],
    ]);
    expect(workers.map((w) => [w.name, w.opts.concurrency, w.opts.connection])).toEqual([
      ['outbound-send', 4, connections[0]],
      ['outbound-send', 10, connections[1]],
    ]);
  });

  // The last attempt fails the message for good; an earlier one leaves it to be retried.
  it('delivers each job, telling the send whether it is the last attempt', async () => {
    consumer().onModuleInit();
    const [worker] = workers;
    const data = { messageDbId: 'm1', profileId: 'p1', to: '628111', type: 'text', content: { text: 'hi' } };
    await worker.processor({ data, attemptsMade: 0, opts: { attempts: 3 } });
    await worker.processor({ data, attemptsMade: 2, opts: { attempts: 3 } });
    await worker.processor({ data, attemptsMade: OUTBOUND_SEND_MAX_ATTEMPTS - 1, opts: {} });
    expect(deliverQueued.mock.calls).toEqual([
      [data, false],
      [data, true],
      [data, true],
    ]);
    expect(() => worker.handlers.failed({ attemptsMade: 1, data }, new Error('Profile is not connected'))).not.toThrow();
  });

  it('closes its worker and its connection on shutdown', async () => {
    const running = consumer();
    running.onModuleInit();
    await running.onModuleDestroy();
    expect(workers[0].close).toHaveBeenCalledTimes(1);
    expect(connections[0].quit).toHaveBeenCalledTimes(1);
  });
});
