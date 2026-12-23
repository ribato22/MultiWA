// What the engine manager does with an engine's connection and delivery callbacks: acks reach the dashboard and the
// app bus and feed the cold-lane circuit breaker, a QR goes out as an image, a scanned number that is not the profile's
// is refused, and the connect watchdog restarts a stuck engine a few times, then gives up, or stops a QR nobody scans.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: { profile: { findUnique: vi.fn(), update: vi.fn() } } }));
// The manager imports these from its own package source: the spec replaces the ack update and the breaker.
vi.mock('../../../../../packages/engine-runtime/src/ack-status', () => ({ applyAckStatusUpdate: vi.fn() }));
vi.mock('../../../../../packages/engine-runtime/src/send-gate.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  evaluateColdCircuit: vi.fn(),
}));

import { prisma } from '@multiwa/database';
import { EngineFactory } from '@multiwa/engines';
import type { EngineConfig } from '@multiwa/engines';
// The package's own exports: vitest aliases it to the source the mocks above replaced, and the API's build keeps
// spec imports inside apps/api (only the mock paths, plain strings, name the source).
import { applyAckStatusUpdate, evaluateColdCircuit } from '@multiwa/engine-runtime';
import { EngineManagerService } from './engine-manager.service';
import { NotificationType } from '../notifications/notifications.service';

const P = '1eb28399-5fe1-40ed-bd0a-39a4b8ad4858';
const db = prisma as any;
const ack = applyAckStatusUpdate as any;
const breaker = evaluateColdCircuit as any;

function make() {
  const realtime = { emitQrUpdate: vi.fn(), emitConnectionStatus: vi.fn(), emitMessageAck: vi.fn() };
  const notifications = { createForOrg: vi.fn().mockResolvedValue(undefined) };
  const bus = { emit: vi.fn() };
  const svc = new EngineManagerService(realtime as any, notifications as any, bus as any);
  vi.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
  const warn = vi.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
  vi.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
  return { svc, realtime, notifications, bus, warn };
}

// Connects the profile through a fake engine; the EngineConfig the manager handed it holds the callbacks adapters call.
async function connect() {
  const ctx = make();
  const engine = {
    initialize: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    getStatus: vi.fn(() => ({ isConnected: true })),
  };
  vi.spyOn(EngineFactory, 'create').mockReturnValue(engine as any);
  vi.spyOn((ctx.svc as any).watchdog, 'start').mockImplementation(() => undefined);
  db.profile.findUnique.mockResolvedValueOnce({ id: P, engine: null, displayName: 'Line 1' });
  await ctx.svc.connectProfile(P);
  return { ...ctx, engine, config: engine.initialize.mock.calls[0][0] as EngineConfig };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.profile.findUnique.mockReset().mockResolvedValue({ workspace: { organizationId: 'org-1' } });
  db.profile.update.mockReset().mockResolvedValue({ displayName: 'Line 1' });
  ack.mockReset();
  breaker.mockReset().mockResolvedValue(null);
});
afterEach(() => vi.restoreAllMocks());

describe('onMessageAck', () => {
  it('sends a delivered ack to the dashboard and the app bus', async () => {
    const { config, realtime, bus } = await connect();
    ack.mockResolvedValue({ prior: { status: 'sent', lane: 'service' }, count: 1 });
    await config.onMessageAck!('wa-1', 'delivered');
    expect(ack).toHaveBeenCalledWith('wa-1', 'delivered');
    expect(realtime.emitMessageAck).toHaveBeenCalledWith(P, 'wa-1', 'delivered');
    expect(bus.emit).toHaveBeenCalledWith('message.delivered', { profileId: P, messageId: 'wa-1', status: 'delivered' });
  });

  it('read and played are message.read on the bus; sent reaches the dashboard only', async () => {
    const { config, realtime, bus } = await connect();
    ack.mockResolvedValue({ prior: { status: 'sent', lane: 'service' }, count: 1 });
    await config.onMessageAck!('wa-1', 'read');
    await config.onMessageAck!('wa-2', 'played');
    await config.onMessageAck!('wa-3', 'sent');
    const events = bus.emit.mock.calls.filter(([e]) => e.startsWith('message.'));
    expect(events).toEqual([
      ['message.read', { profileId: P, messageId: 'wa-1', status: 'read' }],
      ['message.read', { profileId: P, messageId: 'wa-2', status: 'played' }],
    ]);
    expect(realtime.emitMessageAck).toHaveBeenCalledWith(P, 'wa-3', 'sent');
  });

  it('an ack without a message id is dropped, and counted on the bus', async () => {
    const { config, realtime, bus } = await connect();
    ack.mockResolvedValue(null);
    await config.onMessageAck!('', 'delivered');
    expect(bus.emit).toHaveBeenCalledWith('internal.engine.ack_dropped', { profileId: P, status: 'delivered' });
    expect(realtime.emitMessageAck).not.toHaveBeenCalled();
  });

  it('the first terminal ack of a cold message re-evaluates the cold circuit: delivered, read or played is a success', async () => {
    const { config } = await connect();
    for (const [status, success] of [['delivered', true], ['read', true], ['played', true], ['unknown', false]] as const) {
      ack.mockResolvedValueOnce({ prior: { status: 'sent', lane: 'cold' }, count: 1 });
      await config.onMessageAck!('wa-1', status);
      expect(breaker).toHaveBeenLastCalledWith(P, success);
    }
    expect(breaker).toHaveBeenCalledTimes(4);
  });

  it('leaves the circuit to that first one: not a later ack, a reply, or an ack short of terminal', async () => {
    const { config } = await connect();
    ack.mockResolvedValueOnce({ prior: { status: 'delivered', lane: 'cold' }, count: 1 });
    await config.onMessageAck!('wa-1', 'read');
    ack.mockResolvedValueOnce({ prior: { status: 'sent', lane: 'service' }, count: 1 });
    await config.onMessageAck!('wa-2', 'unknown');
    ack.mockResolvedValueOnce({ prior: { status: 'pending', lane: 'cold' }, count: 1 });
    await config.onMessageAck!('wa-3', 'sent');
    expect(breaker).not.toHaveBeenCalled();
  });

  it('tells the organization when the circuit opens or closes', async () => {
    const { config, notifications } = await connect();
    ack.mockResolvedValue({ prior: { status: 'sent', lane: 'cold' }, count: 1 });
    breaker.mockResolvedValueOnce('opened');
    await config.onMessageAck!('wa-1', 'unknown');
    breaker.mockResolvedValueOnce('closed');
    await config.onMessageAck!('wa-2', 'delivered');
    await vi.waitFor(() => expect(notifications.createForOrg).toHaveBeenCalledTimes(2));
    const reasons = notifications.createForOrg.mock.calls.map((c) => [c[0], c[4].reason]);
    expect(reasons).toEqual([['org-1', 'cold-circuit-open'], ['org-1', 'cold-circuit-closed']]);
  });

  it('an ack it cannot store is logged, never thrown into the engine', async () => {
    const { config, warn, realtime } = await connect();
    ack.mockRejectedValue(new Error('deadlock detected'));
    await expect(config.onMessageAck!('wa-1', 'delivered')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('deadlock detected'));
    expect(realtime.emitMessageAck).not.toHaveBeenCalled();
  });
});

describe('onQR', () => {
  it('sends the QR to the dashboard and the app bus as a PNG data URL, and tells the watchdog', async () => {
    const { svc, config, realtime, bus } = await connect();
    const qrIssued = vi.spyOn((svc as any).watchdog, 'qrIssued').mockImplementation(() => undefined);
    await config.onQR!('2@abc,def,ghi');
    expect(qrIssued).toHaveBeenCalledWith(P);
    const image = realtime.emitQrUpdate.mock.calls[0][1];
    expect(image).toMatch(/^data:image\/png;base64,/);
    expect(bus.emit).toHaveBeenCalledWith('connection.qr', { profileId: P, qr: image });
  });

  it('a QR it cannot draw goes to the dashboard as it came', async () => {
    const { config, realtime, bus } = await connect();
    const tooLong = 'x'.repeat(8000); // over what a QR code holds
    await config.onQR!(tooLong);
    expect(realtime.emitQrUpdate).toHaveBeenCalledWith(P, tooLong);
    expect(bus.emit).not.toHaveBeenCalledWith('connection.qr', expect.anything());
  });
});

describe('the QR of a connect nobody pressed', () => {
  it('tells the organization once that the number must be linked again; the QR someone pressed Connect for tells nobody', async () => {
    const { config, engine, notifications } = await connect();
    await config.onQR!('2@pressed-connect');
    await config.onReady!('628111111111', 'Line 1');
    await vi.waitFor(() => expect(notifications.createForOrg).toHaveBeenCalledTimes(1)); // Profile Connected
    notifications.createForOrg.mockClear();

    vi.useFakeTimers();
    db.profile.findUnique.mockResolvedValueOnce({ id: P, engine: null, displayName: 'Line 1', lastConnectedAt: new Date() });
    const handled = config.onDisconnected!('PAGE_FROZEN');
    await vi.advanceTimersByTimeAsync(5_000); // the first retry
    await handled;
    vi.useRealTimers();
    expect(notifications.createForOrg).not.toHaveBeenCalled(); // most restarts come back online on their own

    const restarted = engine.initialize.mock.calls[1][0] as EngineConfig;
    await restarted.onQR!('2@first');
    await restarted.onQR!('2@refreshed'); // WhatsApp draws a new one every 20 s
    await vi.waitFor(() => expect(notifications.createForOrg).toHaveBeenCalled());
    expect(notifications.createForOrg.mock.calls).toEqual([
      [
        'org-1',
        NotificationType.DISCONNECTION,
        '⚠️ Profile Disconnected',
        'Line 1 is offline: WhatsApp asks for its QR code to be scanned. Open the profile and scan it with the phone.',
        { profileId: P, reason: 'qr-required' },
      ],
    ]);
  });

  it('tells nobody about a number that was never linked', async () => {
    const { svc, engine, notifications } = await connect();
    db.profile.findUnique.mockResolvedValueOnce({ id: P, engine: null, displayName: 'Line 1', lastConnectedAt: null });
    await svc.connectProfile(P, true);
    await (engine.initialize.mock.calls[1][0] as EngineConfig).onQR!('2@first');
    await Promise.resolve();
    expect(notifications.createForOrg).not.toHaveBeenCalled();
  });
});

describe('onReady: the number guard', () => {
  it('refuses a scanned number that is not the profile own: the engine is let go and the profile stays disconnected', async () => {
    const { svc, config, engine, realtime } = await connect();
    db.profile.findUnique.mockResolvedValueOnce({ phoneNumber: '+62 811-1111-111', displayName: 'Line 1' });
    await config.onReady!('628222222222', 'Someone else');
    expect(realtime.emitConnectionStatus).toHaveBeenCalledWith(
      P,
      'error',
      'Scanned number does not match this profile. Expected 628111111111, got 628222222222.',
    );
    expect(engine.disconnect).toHaveBeenCalled();
    expect(svc.hasEngine(P)).toBe(false);
    expect(db.profile.update).toHaveBeenLastCalledWith({ where: { id: P }, data: { status: 'disconnected' } });
    expect(db.profile.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'connected' }) }));
  });
});

describe('the connect watchdog', () => {
  it('restarts a profile stuck connecting, then, past READY_TIMEOUT_MAX_RETRIES, leaves it disconnected and says so', async () => {
    const { svc, engine, realtime, bus, notifications } = await connect();
    const reconnect = vi.spyOn(svc, 'connectProfile').mockResolvedValue({ status: 'connecting', message: '' });
    const stuck = () => {
      (svc as any).engines.set(P, { engine, profileId: P, status: 'connecting' });
      return (svc as any).onReadyTimeout(P, 'authenticated');
    };

    for (let attempt = 1; attempt <= 3; attempt++) {
      await stuck();
      expect(realtime.emitConnectionStatus).toHaveBeenLastCalledWith(P, `reconnecting (${attempt}/3)`);
    }
    expect(engine.destroy).toHaveBeenCalledTimes(3);
    expect(reconnect.mock.calls).toEqual([[P, true], [P, true], [P, true]]); // true: nobody pressed Connect

    await stuck();
    expect(reconnect).toHaveBeenCalledTimes(3);
    expect(svc.hasEngine(P)).toBe(false);
    expect(db.profile.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: { status: 'disconnected' } }));
    expect(realtime.emitConnectionStatus).toHaveBeenLastCalledWith(P, 'disconnected');
    expect(bus.emit).toHaveBeenCalledWith('connection.disconnected', { profileId: P, reason: 'ready-timeout: recovery exhausted' });
    await vi.waitFor(() => expect(notifications.createForOrg).toHaveBeenCalled());
    expect(notifications.createForOrg.mock.calls[0][4]).toEqual({ profileId: P, reason: 'ready-timeout-exhausted' });
  });

  it('leaves a profile that came online in time', async () => {
    const { svc, engine } = await connect();
    (svc as any).engines.set(P, { engine, profileId: P, status: 'connected' });
    await (svc as any).onReadyTimeout(P, 'starting');
    await (svc as any).onQrWaitExpired(P);
    expect(engine.destroy).not.toHaveBeenCalled();
    expect(svc.hasEngine(P)).toBe(true);
  });

  it('stops the engine of a QR nobody scanned, quietly, and keeps the reconnect sweep away from it', async () => {
    const { svc, engine, realtime, bus, notifications } = await connect();
    bus.emit.mockClear();
    await (svc as any).onQrWaitExpired(P);
    expect(engine.destroy).toHaveBeenCalled();
    expect(svc.hasEngine(P)).toBe(false);
    expect((svc as any).manuallyDisconnected.has(P)).toBe(true);
    expect(db.profile.update).toHaveBeenLastCalledWith({ where: { id: P }, data: { status: 'disconnected' } });
    expect(realtime.emitConnectionStatus).toHaveBeenLastCalledWith(P, 'disconnected');
    expect(bus.emit).not.toHaveBeenCalled();
    expect(notifications.createForOrg).not.toHaveBeenCalled();
  });
});

describe('connect failures and disconnect', () => {
  // A fake engine for connectProfile, with what initialize and connect do.
  async function connectWith(initialize: () => Promise<void>, connectEngine: () => Promise<void>) {
    const ctx = make();
    const engine = { initialize: vi.fn(initialize), connect: vi.fn(connectEngine), destroy: vi.fn().mockResolvedValue(undefined) };
    vi.spyOn(EngineFactory, 'create').mockReturnValue(engine as any);
    vi.spyOn((ctx.svc as any).watchdog, 'start').mockImplementation(() => undefined);
    const clear = vi.spyOn((ctx.svc as any).watchdog, 'clear').mockImplementation(() => undefined);
    db.profile.findUnique.mockResolvedValueOnce({ id: P, engine: null, displayName: 'Line 1' });
    return { ...ctx, engine, clear, connecting: ctx.svc.connectProfile(P) };
  }

  it('an engine that fails to connect is let go: the profile is disconnected and the dashboard told', async () => {
    const { svc, engine, clear, realtime, connecting } = await connectWith(
      async () => undefined,
      async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); },
    );
    await expect(connecting).resolves.toEqual({ status: 'connecting', message: 'Scan QR code to connect' });
    await vi.waitFor(() => expect(realtime.emitConnectionStatus).toHaveBeenCalledWith(P, 'error'));
    expect(engine.destroy).toHaveBeenCalled();
    expect(svc.hasEngine(P)).toBe(false);
    expect(db.profile.update).toHaveBeenLastCalledWith({ where: { id: P }, data: { status: 'disconnected' } });
    expect(clear).toHaveBeenCalledWith(P);
  });

  it('an engine that fails to start leaves the profile disconnected and the error with the caller', async () => {
    const { svc, connecting } = await connectWith(async () => { throw new Error('Chromium did not start'); }, async () => undefined);
    await expect(connecting).rejects.toThrow('Chromium did not start');
    expect(svc.hasEngine(P)).toBe(false);
    expect(db.profile.update).toHaveBeenLastCalledWith({ where: { id: P }, data: { status: 'disconnected' } });
  });

  it('a disconnect stops the engine and is kept with the profile, so neither the sweep nor a restart reconnects it', async () => {
    const { svc, engine, realtime } = await connect();
    await expect(svc.disconnectProfile(P)).resolves.toEqual({ status: 'disconnected' });
    expect(engine.destroy).toHaveBeenCalled();
    expect(svc.hasEngine(P)).toBe(false);
    expect((svc as any).manuallyDisconnected.has(P)).toBe(true);
    const { data } = db.profile.update.mock.calls.at(-1)[0];
    expect(data).toMatchObject({ status: 'disconnected', sessionData: null });
    expect(data.manuallyDisconnectedAt).toBeInstanceOf(Date);
    expect(realtime.emitConnectionStatus).toHaveBeenLastCalledWith(P, 'disconnected');
  });

  it('a connect ends the disconnect', async () => {
    const { svc } = await connect();
    expect((svc as any).manuallyDisconnected.has(P)).toBe(false);
    expect(db.profile.update).toHaveBeenCalledWith({ where: { id: P }, data: { status: 'connecting', manuallyDisconnectedAt: null } });
  });
});

describe('getEngineStatus and hasEngine', () => {
  it('answer no_engine without an engine, and the engine and its status with one', async () => {
    const { svc, engine } = await connect();
    expect(svc.getEngineStatus('6e0c4d6e-7d39-4c39-9b0b-2a3a1a2f1d00')).toEqual({ isConnected: false, status: 'no_engine' });
    expect(svc.hasEngine(P)).toBe(true);
    engine.getStatus.mockReturnValue({ isConnected: false });
    expect(svc.getEngineStatus(P)).toEqual({ isConnected: false, status: 'connecting' });
  });
});

describe('notifyOrgUsers', () => {
  it('notifies nobody for a profile without an organization', async () => {
    const { svc, notifications, warn } = make();
    db.profile.findUnique.mockResolvedValueOnce({ workspace: null });
    await (svc as any).notifyOrgUsers(P, 'SYSTEM', 'title', 'body');
    expect(notifications.createForOrg).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('has no organization'));
  });
});
