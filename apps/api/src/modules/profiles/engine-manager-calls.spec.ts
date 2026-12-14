// EngineManagerService and the calls runtime: callDeps binds the runtime to one profile (send-gated
// replies, the CALL notification type, the call:update realtime push); the engine's call callbacks reach
// the runtime in the order the engine reported them; the boot sweep closes calls the previous process left
// ringing; rejectCallByAgent is what the REST reject calls (the worker's has the same job for engine-commands).
// The runtime itself is pinned by calls-runtime.spec.ts: here it only receives what the manager hands over.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HttpException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: { profile: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() } } }));
vi.mock('../automation/rule-engine.service', () => ({ RuleEngineService: class {} }));
vi.mock('../messages/messages.service', () => ({ MessagesService: class {} }));
// Starting the engines starts the inbound queue, which would reach Redis; inbound-queue.spec.ts covers it.
const inboundQueues = vi.hoisted(() => [] as Array<{ deps: (profileId: string) => any; close: () => Promise<void> }>);
vi.mock('../../../../../packages/engine-runtime/src/inbound-queue', () => ({
  InboundQueue: class {
    hold = () => () => undefined;
    close = vi.fn(async () => undefined);
    constructor(public deps: (profileId: string) => any) { inboundQueues.push(this); }
  },
}));
// What the engine manager tells the sweep of interrupted sends: whether this process runs the engines.
vi.mock('../../../../../packages/engine-runtime/src/outbound-send', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setHostingEngines: vi.fn(),
}));
// The engine manager lives in @multiwa/engine-runtime and imports the calls runtime from its own module there.
vi.mock('../../../../../packages/engine-runtime/src/calls', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  handleEngineCall: vi.fn(),
  handleCallLog: vi.fn(),
  closeStaleRingingCalls: vi.fn(),
  rejectCallByAgent: vi.fn(),
}));

import { prisma } from '@multiwa/database';
import { EngineFactory } from '@multiwa/engines';
import type { EngineConfig } from '@multiwa/engines';
import { handleEngineCall, handleCallLog, closeStaleRingingCalls, rejectCallByAgent, toCallPayload, EngineHostLock, setHostingEngines } from '@multiwa/engine-runtime';
import { EngineManagerService } from './engine-manager.service';
import { NotificationType } from '../notifications/notifications.service';

const P = '1eb28399-5fe1-40ed-bd0a-39a4b8ad4858';
const db = prisma as any;
// What MessagesService.sendText really resolves: it does not throw on an engine failure, only on what the send gate refuses.
const SENT = { success: true, messageId: 'm1', conversationId: 'conv-1', waMessageId: 'wa-m1', status: 'sent' };
const runtime = {
  handleEngineCall: handleEngineCall as any,
  handleCallLog: handleCallLog as any,
  closeStaleRingingCalls: closeStaleRingingCalls as any,
  rejectCallByAgent: rejectCallByAgent as any,
};

function make() {
  const realtime = { emitCallUpdate: vi.fn(), emitConnectionStatus: vi.fn() };
  const messages = { sendText: vi.fn().mockResolvedValue(SENT) };
  const eventEmitter = { emit: vi.fn() };
  const svc = new EngineManagerService(realtime as any, { createForOrg: vi.fn() } as any, eventEmitter as any);
  svc.useGatedText(messages.sendText);
  const engine = { rejectCall: vi.fn().mockResolvedValue(undefined), resolveIdentity: vi.fn() };
  (svc as any).engines = new Map([[P, { engine, profileId: P, status: 'connected' }]]);
  const notify = vi.spyOn(svc as any, 'notifyOrgUsers').mockResolvedValue(undefined);
  const warn = vi.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
  const log = vi.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
  return { svc, realtime, messages, eventEmitter, engine, notify, warn, log };
}

// Connect the profile through a fake engine and return the EngineConfig the manager handed it:
// its callbacks are what the adapters call.
async function connect() {
  const ctx = make();
  const engine = { initialize: vi.fn().mockResolvedValue(undefined), connect: vi.fn().mockResolvedValue(undefined), destroy: vi.fn() };
  (ctx.svc as any).engines = new Map();
  vi.spyOn(EngineFactory, 'create').mockReturnValue(engine as any);
  vi.spyOn((ctx.svc as any).watchdog, 'start').mockImplementation(() => undefined);
  db.profile.findUnique.mockResolvedValueOnce({ id: P, engine: null, displayName: 'Line 1' });
  await ctx.svc.connectProfile(P);
  return { ...ctx, config: engine.initialize.mock.calls[0][0] as EngineConfig };
}

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  vi.clearAllMocks();
  db.profile.findUnique.mockReset().mockResolvedValue(null);
  db.profile.findMany.mockReset().mockResolvedValue([]);
  db.profile.update.mockReset().mockResolvedValue({});
  runtime.handleEngineCall.mockReset().mockResolvedValue(null);
  runtime.handleCallLog.mockReset().mockResolvedValue(null);
  runtime.closeStaleRingingCalls.mockReset().mockResolvedValue(0);
  runtime.rejectCallByAgent.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('EngineManagerService.callDeps', () => {
  it('sends replies through MessagesService (send gate) for the profile', async () => {
    const { svc, messages } = make();
    await (svc as any).callDeps(P, null).sendText('628111000111@s.whatsapp.net', 'hi');
    expect(messages.sendText).toHaveBeenCalledWith({ profileId: P, to: '628111000111@s.whatsapp.net', text: 'hi' });
  });

  it('hands the result of a reply the service accepted back to the runtime', async () => {
    const { svc } = make();
    await expect((svc as any).callDeps(P, null).sendText('628111000111@s.whatsapp.net', 'hi')).resolves.toEqual(SENT);
  });

  it('a reply that is only queued (durable send) is accepted: the queue consumer delivers it', async () => {
    const { svc, messages } = make();
    const queued = { success: true, messageId: 'm2', conversationId: 'conv-1', status: 'queued' };
    messages.sendText.mockResolvedValue(queued);
    await expect((svc as any).callDeps(P, null).sendText('628111000111@s.whatsapp.net', 'hi')).resolves.toEqual(queued);
  });

  // MessagesService.sendText RESOLVES when the engine fails ({ success: false, status: 'failed' }); it throws what the
  // send gate refuses and a profile with no engine (409 PROFILE_DISCONNECTED, #256). The runtime claims the
  // once-per-24h reply before sending and releases the claim only when sendText rejects, so a reply that was not sent
  // must reject here, or a failed auto-reply would block the next one for 24 h.
  it.each([
    [{ success: false, messageId: 'm1', conversationId: 'conv-1', status: 'failed', error: 'Evaluation failed: boom' }, /^reply not sent: Evaluation failed: boom$/],
    [{ success: false, status: 'failed' }, /^reply not sent: unknown reason$/],
  ])('a reply the service reports as not sent (%j) rejects, so the runtime releases its claim', async (result, reason) => {
    const { svc, messages } = make();
    messages.sendText.mockResolvedValue(result);
    await expect((svc as any).callDeps(P, null).sendText('628111000111@s.whatsapp.net', 'hi')).rejects.toThrow(reason);
  });

  it('lets a profile without an engine (409 PROFILE_DISCONNECTED) through unchanged', async () => {
    const { svc, messages } = make();
    const disconnected = new HttpException({ statusCode: 409, error: 'PROFILE_DISCONNECTED', message: 'Profile is not connected; the message was not sent' }, 409);
    messages.sendText.mockRejectedValue(disconnected);
    await expect((svc as any).callDeps(P, null).sendText('628111000111@s.whatsapp.net', 'hi')).rejects.toBe(disconnected);
  });

  it('lets what the send gate refuses through unchanged', async () => {
    const { svc, messages } = make();
    const refusal = new HttpException('Daily limit reached', 429);
    messages.sendText.mockRejectedValue(refusal);
    await expect((svc as any).callDeps(P, null).sendText('628111000111@s.whatsapp.net', 'hi')).rejects.toBe(refusal);
  });

  it('notifies with the CALL type and pushes realtime for the profile', async () => {
    const { svc, realtime, notify } = make();
    const d = (svc as any).callDeps(P, null);
    await d.notify('t', 'b', { callId: 'c1' });
    expect(notify).toHaveBeenCalledWith(P, NotificationType.CALL, 't', 'b', { callId: 'c1' });
    d.emitRealtime({ callId: 'c1' });
    expect(realtime.emitCallUpdate).toHaveBeenCalledWith(P, { callId: 'c1' });
  });

  it('publishes on the app bus, which drives the webhooks', () => {
    const { svc, eventEmitter } = make();
    (svc as any).callDeps(P, null).emit('call.received', { callId: 'c1' });
    expect(eventEmitter.emit).toHaveBeenCalledWith('call.received', { callId: 'c1' });
  });

  it('rejects through the live engine of the profile', async () => {
    const { svc, engine } = make();
    await (svc as any).callDeps(P, null).rejectCall('wa-1');
    expect(engine.rejectCall).toHaveBeenCalledWith('wa-1');
  });

  it('cannot reject without a live engine: the runtime must not record a reject that never happened', async () => {
    const { svc } = make();
    (svc as any).engines.clear();
    await expect((svc as any).callDeps(P, null).rejectCall('wa-1')).rejects.toThrow(/no live engine/);
  });

  it('resolves identities through the engine of the profile', async () => {
    const { svc, engine } = make();
    engine.resolveIdentity.mockResolvedValue({ phoneJid: '628111000111@s.whatsapp.net' });
    await expect((svc as any).callDeps(P, null).resolveIdentity('1234567@lid')).resolves.toEqual({ phoneJid: '628111000111@s.whatsapp.net' });
    expect(engine.resolveIdentity).toHaveBeenCalledWith('1234567@lid');
  });
});

describe('the engine call callbacks', () => {
  const offer = (over: Record<string, unknown> = {}): any => ({ id: 'wa-1', from: '628111000111@c.us', isVideo: false, isGroup: false, ...over });
  const callLog: any = { messageId: 'log-1', callId: 'wa-1', from: '628111000111@c.us', isVideo: false, outcome: 'missed', timestamp: new Date() };

  // The runtime registers a call's ringing step when handleEngineCall is called and makes the later signals of
  // that call wait for it, so the manager must call it from the engine callback itself: an await before it
  // (the profile's settings are a database read) would let an `ended` or a call log overtake the offer.
  it('onCall hands the signal to the runtime synchronously, with the settings as a read still in progress', async () => {
    const { config } = await connect();
    const read = deferred<{ settings: unknown }>();
    db.profile.findUnique.mockReturnValueOnce(read.promise);

    expect(config.onCall!(offer())).toBeUndefined();
    expect(runtime.handleEngineCall).toHaveBeenCalledTimes(1); // nothing awaited since the engine called back; the read has not answered
    const [call, deps] = runtime.handleEngineCall.mock.calls[0];
    expect(call).toEqual(offer());
    expect(deps.profileId).toBe(P);
    expect(db.profile.findUnique).toHaveBeenLastCalledWith({ where: { id: P }, select: { settings: true } });

    read.resolve({ settings: { autoRejectCalls: true, autoRejectCallMessage: 'Maaf' } });
    await expect(deps.settings).resolves.toEqual({ autoRejectCalls: true, autoRejectCallMessage: 'Maaf' });
  });

  // No ringing-only guard: the runtime applies ended / accepted / rejected / missed itself.
  it.each([undefined, 'ringing', 'ended', 'accepted', 'rejected', 'missed'])('onCall passes the %s state on to the runtime', async (state) => {
    const { config } = await connect();
    config.onCall!(offer({ state }));
    expect(runtime.handleEngineCall).toHaveBeenCalledTimes(1);
    expect(runtime.handleEngineCall.mock.calls[0][0]).toEqual(offer({ state }));
  });

  it('a profile without stored settings resolves to nothing', async () => {
    const { config } = await connect();
    db.profile.findUnique.mockResolvedValueOnce({ settings: null });
    config.onCall!(offer());
    await expect(runtime.handleEngineCall.mock.calls[0][1].settings).resolves.toBeNull();
  });

  it('settings that cannot be read resolve to nothing, with a warning: the call is recorded all the same', async () => {
    const { config, warn } = await connect();
    db.profile.findUnique.mockRejectedValueOnce(new Error('db down'));
    config.onCall!(offer());
    await expect(runtime.handleEngineCall.mock.calls[0][1].settings).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });

  it('onCallLog hands the entry to the runtime synchronously, without settings', async () => {
    const { config } = await connect();
    expect(config.onCallLog!(callLog)).toBeUndefined();
    expect(runtime.handleCallLog).toHaveBeenCalledTimes(1);
    const [entry, deps] = runtime.handleCallLog.mock.calls[0];
    expect(entry).toBe(callLog);
    expect(deps).toMatchObject({ profileId: P, settings: null });
  });

  it('hands every call signal of its engines to the call coordinator, after the runtime got it', async () => {
    const { config, eventEmitter } = await connect();
    config.onCall!({ id: 'W1', from: '628111000111@c.us', isVideo: false, isGroup: false });
    config.onCall!({ id: 'W1', from: '', isVideo: false, isGroup: false, state: 'ended' });
    expect(runtime.handleEngineCall).toHaveBeenCalledTimes(2);
    expect(eventEmitter.emit).toHaveBeenCalledWith('internal.calls.engine_signal', { profileId: P, waCallId: 'W1', state: 'ringing' });
    expect(eventEmitter.emit).toHaveBeenCalledWith('internal.calls.engine_signal', { profileId: P, waCallId: 'W1', state: 'ended' });
    const firstSignal = eventEmitter.emit.mock.calls.findIndex(([event]) => event === 'internal.calls.engine_signal');
    expect(runtime.handleEngineCall.mock.invocationCallOrder[0]).toBeLessThan(eventEmitter.emit.mock.invocationCallOrder[firstSignal]);
  });

  it('a runtime that fails is logged, and never throws or rejects into the adapter', async () => {
    const { config, warn } = await connect();
    runtime.handleEngineCall.mockRejectedValueOnce(new Error('boom'));
    runtime.handleCallLog.mockRejectedValueOnce(new Error('bang'));
    expect(() => config.onCall!(offer())).not.toThrow();
    expect(() => config.onCallLog!(callLog)).not.toThrow();
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('bang'));
    });
  });
});

// A call answered in the dashboard lives in the engine's page: the call coordinator hears at once that the page went
// (ENGINE_LOST), not only once the retries failed (connection.disconnected).
describe('an engine lost to a temporary disconnect', () => {
  it('is announced once, with the profile and the reason, once it is destroyed and dropped, before the retries', async () => {
    const { svc, config, eventEmitter } = await connect();
    vi.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    const { engine } = (svc as any).engines.get(P);
    const retry = vi.spyOn(svc, 'connectProfile').mockRejectedValue(new Error('the browser did not start'));
    const whenLost: unknown[] = [];
    eventEmitter.emit.mockImplementation((event: string) => {
      if (event === 'internal.engine.lost') whenLost.push({ destroyed: engine.destroy.mock.calls.length, held: (svc as any).engines.has(P), retries: retry.mock.calls.length });
    });
    const handled = config.onDisconnected!('PAGE_CRASHED');
    await vi.advanceTimersByTimeAsync(65_000); // the three retries, 5, 15 and 45 s apart, all fail
    await handled;
    expect(retry).toHaveBeenCalledTimes(3);
    expect(whenLost).toEqual([{ destroyed: 1, held: false, retries: 0 }]);
    expect(eventEmitter.emit.mock.calls.filter(([event]) => event === 'internal.engine.lost' || event === 'connection.disconnected')).toEqual([
      ['internal.engine.lost', { profileId: P, reason: 'PAGE_CRASHED' }],
      ['connection.disconnected', { profileId: P, reason: 'max retries exhausted' }],
    ]);
  });

  it('a session that ended (LOGOUT) is connection.disconnected at once, never ENGINE_LOST', async () => {
    vi.stubEnv('SESSIONS_DIR', path.join(tmpdir(), 'multiwa-engine-lost-spec')); // the session folder it clears does not exist
    const { config, eventEmitter } = await connect();
    await config.onDisconnected!('LOGOUT');
    expect(eventEmitter.emit).toHaveBeenCalledWith('connection.disconnected', { profileId: P, reason: 'LOGOUT' });
    expect(eventEmitter.emit).not.toHaveBeenCalledWith('internal.engine.lost', expect.anything());
  });
});

// The server switch for answering calls in the dashboard: only the exact string 'true' launches WhatsApp Web with
// the call-media hooks.
describe('once the engine is ready', () => {
  afterEach(() => vi.unstubAllEnvs());

  // Both rewrite conversations: the one-off @lid and group-name reconciliation (RECONCILE_LID) and the history sync.
  async function ready(steps: { lid?: () => Promise<void> } = {}) {
    const ctx = await connect();
    const order: string[] = [];
    const step = (name: string, run?: () => Promise<void>) => async (_id: string, dryRun?: boolean) => {
      order.push(dryRun === undefined ? name : `${name}(${dryRun ? 'dry' : 'run'})`);
      await run?.();
    };
    vi.spyOn(ctx.svc as any, 'reconcileLid').mockImplementation(step('lid', steps.lid));
    vi.spyOn(ctx.svc as any, 'reconcileGroupNames').mockImplementation(step('groups'));
    vi.spyOn(ctx.svc as any, 'syncRecentHistory').mockImplementation(step('history'));
    await ctx.config.onReady!('6281234567890', 'Line 1');
    return { ...ctx, order };
  }

  it('RECONCILE_LID reconciles the conversations first, then the history sync runs: the two never race', async () => {
    vi.stubEnv('RECONCILE_LID', 'run');
    const lidDone = deferred<void>();
    const { order } = await ready({ lid: () => lidDone.promise });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['lid(run)']); // nothing else starts while the @lid reconciliation runs
    lidDone.resolve();
    await vi.waitFor(() => expect(order).toEqual(['lid(run)', 'groups(run)', 'history']));
  });

  it('a reconciliation that fails is logged, and the rest still runs', async () => {
    vi.stubEnv('RECONCILE_LID', 'dry');
    const { order, warn } = await ready({ lid: () => Promise.reject(new Error('boom')) });
    await vi.waitFor(() => expect(order).toEqual(['lid(dry)', 'groups(dry)', 'history']));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reconcile-lid failed: boom'));
  });

  it('without RECONCILE_LID only the history sync runs', async () => {
    const { order } = await ready();
    await vi.waitFor(() => expect(order).toEqual(['history']));
  });
});

describe('the call media server switch', () => {
  it.each([
    [undefined, false],
    ['false', false],
    ['1', false],
    ['true', true],
  ])('CALLS_MEDIA_ENABLED=%s hands the engine callMedia.enabled=%s', async (value, enabled) => {
    vi.stubEnv('CALLS_MEDIA_ENABLED', value);
    const { config } = await connect();
    expect(config.callMedia).toEqual({ enabled });
  });
});

describe('the boot sweep of calls left ringing', () => {
  async function boot() {
    const ctx = make();
    const reconnect = vi.spyOn(ctx.svc as any, 'autoReconnectProfiles').mockResolvedValue(undefined);
    try {
      await ctx.svc.onModuleInit();
    } finally {
      await ctx.svc.onModuleDestroy(); // clears the reconnect sweep timer
    }
    return { ...ctx, reconnect };
  }

  it('closes them, and says how many', async () => {
    runtime.closeStaleRingingCalls.mockResolvedValue(3);
    const { log } = await boot();
    expect(runtime.closeStaleRingingCalls).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('Closed 3 call(s)')));
  });

  it('does not hold the boot back: a sweep that never ends does not stop the reconnect', async () => {
    runtime.closeStaleRingingCalls.mockReturnValue(new Promise(() => undefined));
    const { reconnect } = await boot();
    expect(runtime.closeStaleRingingCalls).toHaveBeenCalledTimes(1);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it('a sweep that fails is logged and fails nothing (e.g. a calls table that was never created)', async () => {
    runtime.closeStaleRingingCalls.mockRejectedValue(new Error('relation "calls" does not exist'));
    const { warn, reconnect } = await boot();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('relation "calls" does not exist')));
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it('is the worker\'s business when the worker hosts the engine', async () => {
    vi.stubEnv('ENGINE_HOST', 'worker');
    await boot();
    expect(runtime.closeStaleRingingCalls).not.toHaveBeenCalled();
  });
});

describe('the inbound queue', () => {
  beforeEach(() => {
    inboundQueues.length = 0;
    runtime.closeStaleRingingCalls.mockResolvedValue(0);
  });

  it('starts where the engines run, before they reconnect, and closes after them', async () => {
    const { svc, engine } = make();
    const order: string[] = [];
    vi.spyOn(svc as any, 'autoReconnectProfiles').mockImplementation(async () => { order.push(`reconnect, ${inboundQueues.length} queue`); });
    (engine as any).destroy = vi.fn(async () => { order.push('engine destroyed'); });
    await svc.onModuleInit();
    expect(inboundQueues).toHaveLength(1);
    // What it saves a copy with: the profile's engine and its own collaborators.
    const deps = inboundQueues[0].deps(P);
    expect(deps.getEngine()).toBe(engine);
    expect(deps.autoReadOnReceive).toBe(false);
    vi.mocked(inboundQueues[0].close).mockImplementation(async () => { order.push('queue closed'); });
    await svc.onModuleDestroy();
    expect(order).toEqual(['reconnect, 1 queue', 'engine destroyed', 'queue closed']);
  });

  it('is not started where the engines do not run', async () => {
    vi.stubEnv('ENGINE_HOST', 'worker');
    const { svc } = make();
    await svc.onModuleInit();
    await svc.onModuleDestroy();
    expect(inboundQueues).toHaveLength(0);
  });
});

describe('the engine host lock', () => {
  // The lock's own behaviour is engine-host-lock.spec.ts's; here, what the manager does with it.
  function boot(tryTake: boolean) {
    vi.stubEnv('ENGINE_HOST_LOCK', ''); // vitest.config.ts turns it off for the other specs
    inboundQueues.length = 0;
    const ctx = make();
    const reconnect = vi.spyOn(ctx.svc as any, 'autoReconnectProfiles').mockResolvedValue(undefined);
    let free!: (held: boolean) => void;
    vi.spyOn(EngineHostLock.prototype, 'tryTake').mockResolvedValue(tryTake);
    const take = vi.spyOn(EngineHostLock.prototype, 'take').mockReturnValue(new Promise((resolve) => (free = resolve)));
    const release = vi.spyOn(EngineHostLock.prototype, 'release').mockResolvedValue(undefined);
    const hosting = vi.mocked(setHostingEngines);
    hosting.mockClear();
    return { ...ctx, reconnect, take, release, hosting, free: (held: boolean) => free(held) };
  }

  it('starts the engines at once when it holds the lock, and frees it after they stop', async () => {
    const { svc, engine, reconnect, take, release } = boot(true);
    const order: string[] = [];
    (engine as any).destroy = vi.fn(async () => { order.push('engine destroyed'); });
    release.mockImplementation(async () => { order.push('lock released'); });
    await svc.onModuleInit();
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(take).not.toHaveBeenCalled();
    await svc.onModuleDestroy();
    expect(order).toEqual(['engine destroyed', 'lock released']);
  });

  it('held by another process: the boot goes on, and nothing of the engines starts until the lock is free', async () => {
    const { svc, reconnect, take, free, hosting } = boot(false);
    await svc.onModuleInit();
    expect(take).toHaveBeenCalledTimes(1);
    // Not even the reset of the profiles the other process has connected, nor the sweep of its sends.
    expect(db.profile.findMany).not.toHaveBeenCalled();
    expect(inboundQueues).toHaveLength(0);
    expect(reconnect).not.toHaveBeenCalled();
    expect(hosting).toHaveBeenCalledTimes(0);
    free(true);
    await vi.waitFor(() => expect(reconnect).toHaveBeenCalledTimes(1));
    expect(db.profile.findMany).toHaveBeenCalled();
    expect(hosting.mock.calls).toEqual([[true]]);
    await svc.onModuleDestroy();
    expect(hosting.mock.calls).toEqual([[true], [false]]);
  });

  it('starts no engine once shutdown began, while it waited', async () => {
    const { svc, reconnect, free, release } = boot(false);
    await svc.onModuleInit();
    await svc.onModuleDestroy();
    expect(release).toHaveBeenCalledTimes(1);
    free(true); // the lock came free just as the process stopped
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('a shutdown during the reconnects stops them: no profile starts after it', async () => {
    const { svc, release } = boot(true);
    (svc as any).autoReconnectProfiles.mockRestore();
    const sessions = await mkdtemp(path.join(tmpdir(), 'multiwa-host-lock-spec-'));
    for (const id of ['p1', 'p2']) {
      await mkdir(path.join(sessions, id));
      await writeFile(path.join(sessions, id, 'creds.json'), '{}'); // a session it reconnects
    }
    vi.stubEnv('SESSIONS_DIR', sessions);
    db.profile.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'p1' }, { id: 'p2' }]);
    const connectProfile = vi.spyOn(svc, 'connectProfile').mockResolvedValue({ message: 'ok' } as any);
    vi.useFakeTimers();
    const init = svc.onModuleInit();
    await vi.waitFor(() => expect(connectProfile).toHaveBeenCalledTimes(1));
    await svc.onModuleDestroy(); // during the 2 s between two profiles
    await vi.advanceTimersByTimeAsync(2_000);
    await init;
    expect(connectProfile).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('ENGINE_HOST_LOCK=off starts the engines without it', async () => {
    const { svc, reconnect, release } = boot(false);
    vi.stubEnv('ENGINE_HOST_LOCK', 'off');
    await svc.onModuleInit();
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(EngineHostLock.prototype.tryTake).not.toHaveBeenCalled();
    await svc.onModuleDestroy();
    expect(release).not.toHaveBeenCalled();
  });
});

describe('EngineManagerService.rejectCallByAgent (what the REST reject calls)', () => {
  const row: any = {
    id: 'c1', profileId: P, waCallId: 'wa-1', fromJid: '628111000111@s.whatsapp.net', isVideo: false, isGroup: false,
    direction: 'incoming', outcome: 'rejected', rejectedBy: 'agent', startedAt: new Date('2026-10-27T09:00:00Z'),
    endedAt: new Date('2026-10-27T09:00:05Z'), followUp: 'open', assignedUserId: null,
  };

  it('rejects through the live engine and answers with the call payload', async () => {
    const { svc, engine } = make();
    runtime.rejectCallByAgent.mockImplementation(async (_callId: string, deps: { rejectCall: (id: string) => Promise<void> }) => {
      await deps.rejectCall(row.waCallId);
      return row;
    });
    const payload = await svc.rejectCallByAgent(P, 'c1');
    expect(payload).toEqual(toCallPayload(row));
    expect(payload).toMatchObject({ callId: 'c1', outcome: 'rejected', rejectedBy: 'agent' });
    expect(runtime.rejectCallByAgent).toHaveBeenCalledWith('c1', expect.objectContaining({ profileId: P }));
    expect(engine.rejectCall).toHaveBeenCalledWith('wa-1');
  });

  // The call.rejected it records reaches webhooks and realtime through this manager's callDeps.
  it('hands the runtime this manager\'s own bus and realtime, so call.rejected is published like any engine event', async () => {
    const { svc, eventEmitter, realtime } = make();
    runtime.rejectCallByAgent.mockImplementation(async (_callId: string, deps: any) => {
      deps.emit('call.rejected', { callId: 'c1' });
      deps.emitRealtime({ callId: 'c1' });
      return row;
    });
    await svc.rejectCallByAgent(P, 'c1');
    expect(eventEmitter.emit).toHaveBeenCalledWith('call.rejected', { callId: 'c1' });
    expect(realtime.emitCallUpdate).toHaveBeenCalledWith(P, { callId: 'c1' });
  });

  it('is ENGINE_NOT_CONNECTED without a live engine, and the runtime is never asked', async () => {
    const { svc } = make();
    (svc as any).engines.clear();
    await expect(svc.rejectCallByAgent(P, 'c1')).rejects.toThrow(/^ENGINE_NOT_CONNECTED: profile .* is not connected$/);
    expect(runtime.rejectCallByAgent).not.toHaveBeenCalled();
  });

  // The REST layer maps these by their text (404 / 409): they must come out exactly as the runtime threw them.
  it.each(['CALL_NOT_FOUND', 'CALL_NOT_RINGING'])('%s from the runtime propagates unchanged', async (code) => {
    const { svc } = make();
    const err = new Error(`${code}: c1`);
    runtime.rejectCallByAgent.mockRejectedValue(err);
    await expect(svc.rejectCallByAgent(P, 'c1')).rejects.toBe(err);
  });

  // The runtime holds a call while its agent reject runs: whatever the engine reports about it meanwhile waits for
  // it. A stuck page (puppeteer's protocolTimeout is 240 s) must not hold the call for minutes after the REST call
  // has answered 504 at 30 s, so the manager bounds the engine's answer itself, below that.
  describe('an engine that does not answer the reject', () => {
    // The runtime calls deps.rejectCall and waits for it, as the real one does.
    const runtimeAwaitsTheEngine = () =>
      runtime.rejectCallByAgent.mockImplementation(async (_callId: string, deps: { rejectCall: (id: string) => Promise<void> }) => {
        await deps.rejectCall(row.waCallId);
        return row;
      });

    it('is given up after 25 s with ENGINE_TIMEOUT, so that the runtime lets go of the call', async () => {
      vi.useFakeTimers();
      const { svc, engine } = make();
      engine.rejectCall.mockReturnValue(new Promise(() => undefined));
      runtimeAwaitsTheEngine();
      let settled: unknown = 'pending';
      void svc.rejectCallByAgent(P, 'c1').then((v) => (settled = v), (e) => (settled = e));

      await vi.advanceTimersByTimeAsync(24_999);
      expect(settled).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBeInstanceOf(Error); // 'pending' would mean the manager is still waiting for the stuck engine
      expect((settled as Error).message).toBe('ENGINE_TIMEOUT: reject');
    });

    it('leaves no timer behind when the engine answers in time', async () => {
      vi.useFakeTimers();
      const { svc } = make();
      runtimeAwaitsTheEngine();
      await expect(svc.rejectCallByAgent(P, 'c1')).resolves.toMatchObject({ callId: 'c1' });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps the engine\'s own error when it fails in time', async () => {
      const { svc, engine } = make();
      engine.rejectCall.mockRejectedValue(new Error('Call is not ringing any more'));
      runtimeAwaitsTheEngine();
      await expect(svc.rejectCallByAgent(P, 'c1')).rejects.toThrow('Call is not ringing any more');
    });
  });
});
