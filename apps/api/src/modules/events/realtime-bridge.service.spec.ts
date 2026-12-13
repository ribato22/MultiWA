// RealtimeBridgeService.handle unit tests — proves each realtime channel message
// is re-emitted through the correct EventsGateway method (no Redis needed).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ioredis, as the bridge uses it: an instance per connection, its listeners kept to be fired by the test.
const redis = vi.hoisted(() => {
  const instances: any[] = [];
  class FakeRedis {
    listeners: Record<string, (...args: any[]) => void> = {};
    subscribe = vi.fn().mockResolvedValue(1);
    unsubscribe = vi.fn().mockResolvedValue(1);
    quit = vi.fn().mockResolvedValue('OK');
    constructor(
      public url: string,
      public options: Record<string, unknown>,
    ) {
      instances.push(this);
    }
    on(event: string, listener: (...args: any[]) => void) {
      this.listeners[event] = listener;
      return this;
    }
  }
  return { instances, FakeRedis };
});
vi.mock('ioredis', () => ({ default: redis.FakeRedis }));

import { REALTIME_CHANNEL } from '@multiwa/core';
import { RealtimeBridgeService } from './realtime-bridge.service';

function makeBridge() {
  const eventsGateway = {
    emitQrUpdate: vi.fn(),
    emitConnectionStatus: vi.fn(),
    emitMessage: vi.fn(),
    emitMessageAck: vi.fn(),
    emitOutgoingMessage: vi.fn(),
    emitCallUpdate: vi.fn(),
  };
  const config = { get: vi.fn() };
  const svc = new RealtimeBridgeService(config as any, eventsGateway as any);
  return { svc, eventsGateway, config };
}

describe('RealtimeBridgeService.handle', () => {
  let bridge: ReturnType<typeof makeBridge>;
  beforeEach(() => {
    bridge = makeBridge();
  });

  it('re-emits qr:update', () => {
    bridge.svc.handle(JSON.stringify({ type: 'qr:update', profileId: 'p1', payload: { qrCode: 'data:img' } }));
    expect(bridge.eventsGateway.emitQrUpdate).toHaveBeenCalledWith('p1', 'data:img');
  });

  it('re-emits connection:status with phoneOrReason', () => {
    bridge.svc.handle(JSON.stringify({ type: 'connection:status', profileId: 'p1', payload: { status: 'connected', phoneOrReason: '628' } }));
    expect(bridge.eventsGateway.emitConnectionStatus).toHaveBeenCalledWith('p1', 'connected', '628');
  });

  it('re-emits message', () => {
    const payload = { message: { id: 'm1' }, conversation: { id: 'c1' } };
    bridge.svc.handle(JSON.stringify({ type: 'message', profileId: 'p1', payload }));
    expect(bridge.eventsGateway.emitMessage).toHaveBeenCalledWith('p1', payload);
  });

  it('re-emits message:ack', () => {
    bridge.svc.handle(JSON.stringify({ type: 'message:ack', profileId: 'p1', payload: { messageId: 'm1', status: 'read' } }));
    expect(bridge.eventsGateway.emitMessageAck).toHaveBeenCalledWith('p1', 'm1', 'read');
  });

  it('re-emits message:outgoing, the stored message of a send that settled', () => {
    const payload = { id: 'm2', profileId: 'p1', direction: 'outgoing', messageId: 'wa-2', status: 'sent' };
    bridge.svc.handle(JSON.stringify({ type: 'message:outgoing', profileId: 'p1', payload }));
    expect(bridge.eventsGateway.emitOutgoingMessage).toHaveBeenCalledWith('p1', payload);
  });

  it('re-emits call:update', () => {
    const payload = { profileId: 'p1', callId: 'c1', outcome: 'missed' };
    bridge.svc.handle(JSON.stringify({ type: 'call:update', profileId: 'p1', payload }));
    expect(bridge.eventsGateway.emitCallUpdate).toHaveBeenCalledWith('p1', payload);
  });

  it('tracks heartbeat without emitting anything', () => {
    bridge.svc.handle(JSON.stringify({ type: 'heartbeat', profileId: '*', payload: { ts: 123, workerPid: 9 } }));
    expect(bridge.eventsGateway.emitQrUpdate).not.toHaveBeenCalled();
    expect(bridge.eventsGateway.emitMessage).not.toHaveBeenCalled();
  });

  it('drops malformed payloads without throwing', () => {
    expect(() => bridge.svc.handle('not-json{')).not.toThrow();
    expect(bridge.eventsGateway.emitMessage).not.toHaveBeenCalled();
  });

  // A throw here is a throw in ioredis's message listener, which ends the API process: a JSON null, a message of a
  // known type without its payload (a worker of another version, mid-deploy), or a gateway that fails.
  it('drops, with a warning, a message it cannot re-emit, and never throws', () => {
    const warn = vi.spyOn((bridge.svc as any).logger, 'warn').mockImplementation(() => undefined);
    bridge.eventsGateway.emitMessageAck.mockImplementationOnce(() => {
      throw new Error('server\r\nnot ready');
    });
    for (const data of ['null', '{"type":"qr:update","profileId":"p1"}', '{"type":"connection:status"}', '{"type":"message:ack","profileId":"p1","payload":{"messageId":"m1","status":"read"}}']) {
      expect(() => bridge.svc.handle(data)).not.toThrow();
    }
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      "Dropping a realtime message that could not be re-emitted: Cannot read properties of null (reading 'type')",
      "Dropping a realtime message that could not be re-emitted: Cannot read properties of undefined (reading 'qrCode')",
      "Dropping a realtime message that could not be re-emitted: Cannot read properties of undefined (reading 'status')",
      'Dropping a realtime message that could not be re-emitted: servernot ready',
    ]);
  });

  it('warns of a message type it does not know', () => {
    const warn = vi.spyOn((bridge.svc as any).logger, 'warn').mockImplementation(() => undefined);
    bridge.svc.handle(JSON.stringify({ type: 'profile:renamed', profileId: 'p1', payload: {} }));
    expect(warn).toHaveBeenCalledWith('Unknown realtime message type: profile:renamed');
  });
});

describe('RealtimeBridgeService subscribes while the worker hosts the engines', () => {
  const engineHost = process.env.ENGINE_HOST;
  let bridge: ReturnType<typeof makeBridge>;
  let logs: Record<'log' | 'warn' | 'error', ReturnType<typeof vi.fn>>;
  beforeEach(() => {
    redis.instances.length = 0;
    bridge = makeBridge();
    const logger = (bridge.svc as any).logger;
    logs = {
      log: vi.spyOn(logger, 'log').mockImplementation(() => undefined),
      warn: vi.spyOn(logger, 'warn').mockImplementation(() => undefined),
      error: vi.spyOn(logger, 'error').mockImplementation(() => undefined),
    } as any;
  });
  afterEach(async () => {
    await bridge.svc.onModuleDestroy();
    vi.useRealTimers();
    if (engineHost === undefined) delete process.env.ENGINE_HOST;
    else process.env.ENGINE_HOST = engineHost;
  });

  it('stays idle, with no Redis connection, while the API hosts the engines', () => {
    delete process.env.ENGINE_HOST;
    bridge.svc.onModuleInit();
    expect(redis.instances).toHaveLength(0);
  });

  it("opens its own connection to REDIS_URL, subscribes on each 'ready', and re-emits each message", async () => {
    process.env.ENGINE_HOST = 'worker';
    bridge.config.get.mockReturnValue('redis://redis.example.com:6380');
    bridge.svc.onModuleInit();
    const [sub] = redis.instances;
    expect(sub.url).toBe('redis://redis.example.com:6380');
    expect(sub.options).toEqual({ autoResubscribe: true, lazyConnect: false, maxRetriesPerRequest: null });

    sub.listeners.ready();
    sub.listeners.ready(); // Redis came back
    await vi.waitFor(() => expect(logs.log).toHaveBeenCalledWith(`Subscribed to ${REALTIME_CHANNEL}`));
    expect(sub.subscribe.mock.calls).toEqual([[REALTIME_CHANNEL], [REALTIME_CHANNEL]]);

    sub.listeners.message(REALTIME_CHANNEL, JSON.stringify({ type: 'qr:update', profileId: 'p1', payload: { qrCode: 'data:img' } }));
    expect(bridge.eventsGateway.emitQrUpdate).toHaveBeenCalledWith('p1', 'data:img');

    sub.subscribe.mockRejectedValueOnce(new Error('NOPERM'));
    sub.listeners.ready();
    await vi.waitFor(() => expect(logs.error).toHaveBeenCalledWith('subscribe failed: NOPERM'));
    sub.listeners.error(new Error('ECONNRESET'));
    expect(logs.warn).toHaveBeenCalledWith('realtime subscriber error: ECONNRESET');

    await bridge.svc.onModuleDestroy();
    expect(sub.unsubscribe).toHaveBeenCalledWith(REALTIME_CHANNEL);
    expect(sub.quit).toHaveBeenCalled();
  });

  it('connects to the local Redis when REDIS_URL is unset', () => {
    process.env.ENGINE_HOST = 'worker';
    bridge.svc.onModuleInit();
    expect(redis.instances[0].url).toBe('redis://localhost:6379');
  });

  it('closes the connection also when the unsubscribe fails', async () => {
    process.env.ENGINE_HOST = 'worker';
    bridge.svc.onModuleInit();
    redis.instances[0].unsubscribe.mockRejectedValueOnce(new Error('Connection is closed.'));
    await expect(bridge.svc.onModuleDestroy()).resolves.toBeUndefined();
    expect(redis.instances[0].quit).toHaveBeenCalled();
  });

  it("logs an error each 30 s once the worker's heartbeat is over 90 s old, and none before the first one", () => {
    vi.useFakeTimers({ now: new Date('2026-12-13T05:00:00Z') });
    process.env.ENGINE_HOST = 'worker';
    bridge.svc.onModuleInit();
    vi.advanceTimersByTime(300_000);
    expect(logs.error).not.toHaveBeenCalled(); // no heartbeat yet: nothing to compare

    bridge.svc.handle(JSON.stringify({ type: 'heartbeat', profileId: '*', payload: { ts: Date.now(), workerPid: 9 } }));
    vi.advanceTimersByTime(90_000);
    expect(logs.error).not.toHaveBeenCalled(); // 90 s: not yet stale
    vi.advanceTimersByTime(30_000);
    expect(logs.error).toHaveBeenCalledTimes(1);
    expect(logs.error).toHaveBeenCalledWith('No worker realtime heartbeat for 90s — realtime events may be lost');
    vi.advanceTimersByTime(30_000);
    expect(logs.error).toHaveBeenCalledTimes(2);
  });
});
