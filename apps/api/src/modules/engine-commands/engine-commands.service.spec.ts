// EngineCommandsService unit tests — proves result-bearing commands enqueue with
// request/reply (waitUntilFinished) and fire-and-forget commands just enqueue.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GatewayTimeoutException, ServiceUnavailableException } from '@nestjs/common';
import { AGENT_REJECT_TIMEOUT_MS } from '@multiwa/engine-runtime';

const { clients, connections } = vi.hoisted(() => ({ clients: [] as any[], connections: [] as any[] }));
vi.mock('bullmq', () => ({
  QueueEvents: class {
    waitUntilReady = vi.fn(async () => undefined);
    close = vi.fn(async () => undefined);
    constructor(
      public name: string,
      public opts: any,
    ) {
      clients.push(this);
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

import { EngineCommandsService } from './engine-commands.service';

function makeService(opts: { ready?: boolean; result?: any } = {}) {
  const waitUntilFinished = vi.fn().mockResolvedValue(opts.result ?? { status: 'connecting' });
  const queue = { add: vi.fn().mockResolvedValue({ waitUntilFinished }) };
  const config = { get: vi.fn() };
  const svc = new EngineCommandsService(queue as any, config as any);
  // Bypass onModuleInit (which would open a real Redis connection); simulate the
  // worker-mode "ready" client by injecting a stub QueueEvents.
  if (opts.ready ?? true) (svc as any).queueEvents = {};
  return { svc, queue, waitUntilFinished };
}

describe('EngineCommandsService', () => {
  let s: ReturnType<typeof makeService>;
  beforeEach(() => {
    s = makeService();
  });

  it('connectProfile enqueues connect-profile and awaits the result', async () => {
    const result = await s.svc.connectProfile('p1');
    expect(s.queue.add).toHaveBeenCalledWith(
      'connect-profile',
      { profileId: 'p1' },
      expect.objectContaining({ jobId: expect.stringMatching(/^connect-profile-p1-/), attempts: 1 }),
    );
    expect(s.waitUntilFinished).toHaveBeenCalled();
    expect(result).toEqual({ status: 'connecting' });
  });

  it('getQrImage asks the worker for the QR (get-qr), as briefly as the status', async () => {
    await s.svc.getQrImage('p1');
    expect(s.queue.add).toHaveBeenCalledWith('get-qr', { profileId: 'p1' }, expect.objectContaining({ attempts: 1 }));
    expect(s.waitUntilFinished).toHaveBeenCalledWith(expect.anything(), 5_000);
  });

  it('groupOp passes op + params and awaits result', async () => {
    await s.svc.groupOp('p1', 'create', { name: 'G', participants: ['628'] });
    expect(s.queue.add).toHaveBeenCalledWith(
      'group-op',
      { profileId: 'p1', op: 'create', params: { name: 'G', participants: ['628'] } },
      expect.objectContaining({ attempts: 1 }),
    );
    expect(s.waitUntilFinished).toHaveBeenCalled();
  });

  it('presenceUpdate is fire-and-forget (no waitUntilFinished)', async () => {
    await s.svc.presenceUpdate('p1', '628@s.whatsapp.net', 'composing');
    expect(s.queue.add).toHaveBeenCalledWith(
      'presence-update',
      { profileId: 'p1', to: '628@s.whatsapp.net', state: 'composing' },
      expect.objectContaining({ removeOnComplete: true }),
    );
    expect(s.waitUntilFinished).not.toHaveBeenCalled();
  });

  // BullMQ's words when the wait runs out, as the API reads them from QueueEvents.
  const WAIT_RAN_OUT = 'Job wait get-status timed out before finishing, no finish notification arrived after 5000ms (id=get-status-p1-1)';

  it('a command the worker does not finish in time is a 504, and the failure of one it ran is handed on as it is', async () => {
    s.waitUntilFinished.mockRejectedValueOnce(new Error(WAIT_RAN_OUT));
    const late = await s.svc.getEngineStatus('p1').catch((error: unknown) => error);
    expect(late).toBeInstanceOf(GatewayTimeoutException);
    expect((late as Error).message).toBe('WhatsApp did not answer in time');
    const failure = new Error('Profile p1 not connected');
    s.waitUntilFinished.mockRejectedValueOnce(failure);
    await expect(s.svc.contactsSync('p1')).rejects.toBe(failure);
  });

  it('waits for each command as long as its operation may take', async () => {
    await s.svc.connectProfile('p1');
    await s.svc.disconnectProfile('p1');
    await s.svc.getEngineStatus('p1');
    await s.svc.groupOp('p1', 'getAll', {});
    await s.svc.contactsSync('p1');
    expect(s.queue.add.mock.calls.map((c) => c[0])).toEqual(['connect-profile', 'disconnect-profile', 'get-status', 'group-op', 'contacts-sync']);
    expect(s.waitUntilFinished.mock.calls.map((c) => c[1])).toEqual([60_000, 15_000, 5_000, 45_000, 60_000]);
  });

  it('marking read and deleting for everyone are fire-and-forget too', async () => {
    await s.svc.markRead('p1', '628@c.us', ['m1']);
    await s.svc.deleteForEveryone('p1', '628@c.us', 'wa1');
    expect(s.queue.add.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['mark-read', { profileId: 'p1', chatId: '628@c.us', messageIds: ['m1'] }],
      ['delete-for-everyone', { profileId: 'p1', chatId: '628@c.us', messageId: 'wa1' }],
    ]);
    expect(s.waitUntilFinished).not.toHaveBeenCalled();
  });

  it('opens its client only when the worker hosts the engine, on REDIS_URL, and closes it on shutdown', async () => {
    const before = process.env.ENGINE_HOST;
    clients.length = 0;
    connections.length = 0;
    try {
      process.env.ENGINE_HOST = 'api';
      const inApi = new EngineCommandsService({} as any, { get: () => undefined } as any);
      await inApi.onModuleInit();
      await inApi.onModuleDestroy();
      expect([clients.length, connections.length]).toEqual([0, 0]);
      await expect(inApi.getEngineStatus('p1')).rejects.toBeInstanceOf(ServiceUnavailableException);

      process.env.ENGINE_HOST = 'worker';
      for (const url of ['redis://cache.example.com:6380', undefined]) {
        await new EngineCommandsService({} as any, { get: (key: string) => (key === 'REDIS_URL' ? url : undefined) } as any).onModuleInit();
      }
      expect(connections.map((c) => [c.url, c.opts])).toEqual([
        ['redis://cache.example.com:6380', { maxRetriesPerRequest: null }],
        ['redis://localhost:6379', { maxRetriesPerRequest: null }],
      ]);
      expect(clients.map((c, i) => [c.name, c.opts.connection === connections[i], c.waitUntilReady.mock.calls.length])).toEqual([
        ['engine-commands', true, 1],
        ['engine-commands', true, 1],
      ]);
      const worker = new EngineCommandsService({} as any, { get: () => undefined } as any);
      await worker.onModuleInit();
      await worker.onModuleDestroy();
      const [client, connection] = [clients[2], connections[2]];
      expect([client.close.mock.calls.length, connection.quit.mock.calls.length]).toEqual([1, 1]);
    } finally {
      if (before === undefined) delete process.env.ENGINE_HOST;
      else process.env.ENGINE_HOST = before;
    }
  });

  it('throws ServiceUnavailable for result commands when the client is not ready', async () => {
    const { svc } = makeService({ ready: false });
    await expect(svc.connectProfile('p1')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejectCall and createCallLink are request/reply commands', async () => {
    await s.svc.rejectCall('p1', 'c1');
    expect(s.queue.add).toHaveBeenCalledWith('reject-call', { profileId: 'p1', callId: 'c1' }, expect.objectContaining({ attempts: 1 }));
    await s.svc.createCallLink('p1', 'video');
    expect(s.queue.add).toHaveBeenCalledWith('create-call-link', { profileId: 'p1', type: 'video' }, expect.objectContaining({ attempts: 1 }));
    expect(s.waitUntilFinished).toHaveBeenCalledTimes(2);
  });

  // The runtime bounds an agent's reject at AGENT_REJECT_TIMEOUT_MS (25 s) and holds the call until then; the REST layer
  // gives up at 30 s (CallsService) and the worker's command lock is 40 s. The wait for the worker sits between the
  // first two, so the runtime lets go of the call first (its ENGINE_TIMEOUT comes back as the job's failure) in both
  // engine modes, not 5 s after the agent was answered 504.
  it('waits for a call command longer than the runtime bounds a reject, and shorter than the REST layer does', async () => {
    await s.svc.rejectCall('p1', 'c1');
    await s.svc.createCallLink('p1', 'voice');
    const waits = s.waitUntilFinished.mock.calls.map((c) => c[1]);
    expect(waits).toEqual([28_000, 28_000]);
    for (const wait of waits) {
      expect(wait).toBeGreaterThan(AGENT_REJECT_TIMEOUT_MS);
      expect(wait).toBeLessThan(30_000);
    }
  });

  describe('job ids', () => {
    // BullMQ drops a job whose id exists: two commands in the same millisecond with the same id would be one job,
    // and the second request would be answered with the result of the first (or none).
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-27T09:00:00.000Z') });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const ids = () => s.queue.add.mock.calls.map((c) => c[2].jobId);

    it('reject-call carries the call: two calls rejected in the same millisecond are two jobs', async () => {
      await s.svc.rejectCall('p1', 'c1');
      await s.svc.rejectCall('p1', 'c2');
      const [first, second] = ids();
      expect(first).toBe(`reject-call-p1-c1-${Date.now()}`);
      expect(second).toBe(`reject-call-p1-c2-${Date.now()}`);
    });

    it('reject-call keeps the time: asking again later is a new job, not the failed one still kept', async () => {
      await s.svc.rejectCall('p1', 'c1');
      vi.setSystemTime(Date.now() + 1);
      await s.svc.rejectCall('p1', 'c1');
      const [first, second] = ids();
      expect(first).not.toBe(second);
    });

    it('create-call-link has a random part: two links asked for in the same millisecond are two jobs', async () => {
      await s.svc.createCallLink('p1', 'voice');
      await s.svc.createCallLink('p1', 'voice');
      const [first, second] = ids();
      expect(first).toMatch(new RegExp(`^create-call-link-p1-${Date.now()}-[0-9a-f-]{36}$`));
      expect(second).toMatch(new RegExp(`^create-call-link-p1-${Date.now()}-[0-9a-f-]{36}$`));
      expect(first).not.toBe(second);
    });

    it('group-op has a random part: two groups read in the same millisecond are two jobs, each with its own answer', async () => {
      await s.svc.groupOp('p1', 'getById', { groupId: 'g1@g.us' });
      await s.svc.groupOp('p1', 'getById', { groupId: 'g2@g.us' });
      const [first, second] = ids();
      expect(first).toMatch(new RegExp(`^group-op-p1-${Date.now()}-[0-9a-f-]{36}$`));
      expect(first).not.toBe(second);
    });

    it('every other command keeps <name>-<profile>-<time>', async () => {
      await s.svc.connectProfile('p1');
      await s.svc.getEngineStatus('p1');
      expect(ids()).toEqual([`connect-profile-p1-${Date.now()}`, `get-status-p1-${Date.now()}`]);
    });
  });
});
