// With ENGINE_HOST=worker the engine runs here, and its realtime events go out on Redis: the API's RealtimeBridgeService
// reads them from the channel and re-emits them through Socket.IO. See architecture/realtime-bridge-sop.md.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';

const { redis, connections } = vi.hoisted(() => ({
  redis: { publish: vi.fn(), quit: vi.fn() },
  connections: [] as unknown[][],
}));
vi.mock('ioredis', () => ({
  default: class {
    constructor(...args: unknown[]) {
      connections.push(args);
      return redis;
    }
  },
}));

import { REALTIME_CHANNEL } from '@multiwa/core';
import { RealtimePublisherService } from './realtime-publisher.service';

/** The messages published so far, as the bridge parses them. */
const published = () => redis.publish.mock.calls.map(([channel, json]) => [channel, JSON.parse(json)]);

describe('RealtimePublisherService', () => {
  beforeEach(() => {
    connections.length = 0;
    redis.publish.mockReset().mockResolvedValue(1);
    redis.quit.mockReset().mockResolvedValue('OK');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('connects to REDIS_URL, or to the local Redis without one', () => {
    vi.stubEnv('REDIS_URL', 'redis://cache.example.com:6379');
    new RealtimePublisherService();
    vi.stubEnv('REDIS_URL', '');
    new RealtimePublisherService();
    expect(connections).toEqual([
      ['redis://cache.example.com:6379', { maxRetriesPerRequest: null }],
      ['redis://localhost:6379', { maxRetriesPerRequest: null }],
    ]);
  });

  it('publishes each engine event on the realtime channel', () => {
    const publisher = new RealtimePublisherService();

    publisher.emitQrUpdate('p1', 'qr-data');
    publisher.emitConnectionStatus('p1', 'CONNECTED', '6281234567890');
    publisher.emitMessage('p1', { id: 'm1', body: 'hi' });
    publisher.emitMessageAck('p1', 'm1', 'read');
    publisher.emitOutgoingMessage('p1', { id: 'm2', status: 'sent' });
    publisher.emitCallUpdate('p1', { id: 'c1', status: 'ringing' });

    expect(published()).toEqual([
      [REALTIME_CHANNEL, { type: 'qr:update', profileId: 'p1', payload: { qrCode: 'qr-data' } }],
      [REALTIME_CHANNEL, { type: 'connection:status', profileId: 'p1', payload: { status: 'CONNECTED', phoneOrReason: '6281234567890' } }],
      [REALTIME_CHANNEL, { type: 'message', profileId: 'p1', payload: { id: 'm1', body: 'hi' } }],
      [REALTIME_CHANNEL, { type: 'message:ack', profileId: 'p1', payload: { messageId: 'm1', status: 'read' } }],
      [REALTIME_CHANNEL, { type: 'message:outgoing', profileId: 'p1', payload: { id: 'm2', status: 'sent' } }],
      [REALTIME_CHANNEL, { type: 'call:update', profileId: 'p1', payload: { id: 'c1', status: 'ringing' } }],
    ]);
  });

  it('logs a publish that fails, and never throws into the engine callback', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    redis.publish.mockRejectedValueOnce(new Error('Connection is closed.'));
    const publisher = new RealtimePublisherService();

    expect(() => publisher.emitMessageAck('p1', 'm1', 'delivered')).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('realtime publish failed: Connection is closed.'));
  });

  it('beats every 30 s, for the API to tell a dead worker, until the module stops and quits Redis', async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const publisher = new RealtimePublisherService();

    publisher.onModuleInit();
    vi.advanceTimersByTime(29_999);
    expect(redis.publish).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(published()).toEqual([[REALTIME_CHANNEL, { type: 'heartbeat', profileId: '*', payload: { ts: Date.now(), workerPid: process.pid } }]]);

    await publisher.onModuleDestroy();
    vi.advanceTimersByTime(60_000);
    expect(redis.publish).toHaveBeenCalledTimes(1);
    expect(redis.quit).toHaveBeenCalledTimes(1);
  });
});
