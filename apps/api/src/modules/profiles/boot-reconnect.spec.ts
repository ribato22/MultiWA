// What a restart does to the profiles. A profile someone disconnected stays disconnected: the boot reconnect and the
// reconnect sweep leave it alone until someone connects it again (the manager's memory of it died with the old
// process, so the row records it). A boot reconnect that fails keeps the session: what failed there (the database,
// the engine's set-up) is not the session, and deleting it forced a new QR scan on a phone nobody may be near.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('@multiwa/database', () => ({ prisma: { profile: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() } } }));
vi.mock('../automation/rule-engine.service', () => ({ RuleEngineService: class {} }));
vi.mock('../messages/messages.service', () => ({ MessagesService: class {} }));

import { prisma } from '@multiwa/database';
import { EngineFactory } from '@multiwa/engines';
import { EngineManagerService } from './engine-manager.service';

const P = '1eb28399-5fe1-40ed-bd0a-39a4b8ad4858';
const db = prisma as any;
let sessions: string;

// A fresh process: the manager starts with nothing in memory.
function start() {
  const svc = new EngineManagerService({ emitConnectionStatus: vi.fn() } as any, { createForOrg: vi.fn() } as any, { emit: vi.fn() } as any);
  for (const level of ['log', 'warn', 'error', 'debug'] as const) vi.spyOn((svc as any).logger, level).mockImplementation(() => undefined);
  vi.spyOn((svc as any).watchdog, 'start').mockImplementation(() => undefined);
  return svc;
}
const watchConnects = (svc: EngineManagerService) =>
  vi.spyOn(svc, 'connectProfile').mockResolvedValue({ status: 'connecting', message: 'Scan QR code to connect' });

beforeEach(async () => {
  sessions = await mkdtemp(path.join(tmpdir(), 'multiwa-boot-'));
  vi.stubEnv('SESSIONS_DIR', sessions);
  // A whatsapp-web.js session on disk, as the boot reconnect looks for it.
  await mkdir(path.join(sessions, P, `session-${P}`), { recursive: true });
  db.profile.findUnique.mockReset();
  db.profile.findMany.mockReset();
  db.profile.update.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(sessions, { recursive: true, force: true });
});

describe('a profile someone disconnected', () => {
  it('stays disconnected across a restart, at boot and in the reconnect sweep, until someone connects it', async () => {
    // One row, read and written as the database would.
    const row: Record<string, unknown> = { id: P, displayName: 'Line 1', engine: null, status: 'connected', manuallyDisconnectedAt: null };
    db.profile.findMany.mockImplementation(async () => [{ ...row }]);
    db.profile.findUnique.mockImplementation(async () => ({ ...row }));
    db.profile.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => Object.assign(row, data));
    const engine = { initialize: vi.fn().mockResolvedValue(undefined), connect: vi.fn().mockResolvedValue(undefined), destroy: vi.fn() };
    vi.spyOn(EngineFactory, 'create').mockReturnValue(engine as any);

    await start().disconnectProfile(P);

    const restarted = start();
    const connects = watchConnects(restarted);
    await (restarted as any).autoReconnectProfiles();
    await (restarted as any).reconnectSweep();
    expect(connects).not.toHaveBeenCalled();

    connects.mockRestore();
    await restarted.connectProfile(P); // someone presses Connect
    expect(row.manuallyDisconnectedAt).toBeNull();

    const again = start();
    const reconnects = watchConnects(again);
    await (again as any).autoReconnectProfiles();
    expect(reconnects.mock.calls).toEqual([[P, true]]); // true: nobody pressed Connect
  });
});

describe('a boot reconnect that fails', () => {
  it('keeps the session, and leaves the profile disconnected for the sweep to try again', async () => {
    db.profile.findMany.mockResolvedValue([{ id: P, displayName: 'Line 1', manuallyDisconnectedAt: null }]);
    db.profile.update.mockResolvedValue({});
    const svc = start();
    watchConnects(svc).mockRejectedValue(new Error("Can't reach database server at db:5432"));

    await (svc as any).autoReconnectProfiles();

    await vi.waitFor(() =>
      expect(db.profile.update).toHaveBeenCalledWith({ where: { id: P }, data: { status: 'disconnected' } }));
    await expect(access(path.join(sessions, P, `session-${P}`))).resolves.toBeUndefined();
  });
});

describe('what a restart reconnects', () => {
  it('not a profile without a session on disk: it needs a QR scan', async () => {
    await rm(path.join(sessions, P), { recursive: true });
    db.profile.findMany.mockResolvedValue([{ id: P, displayName: null, manuallyDisconnectedAt: null }]);
    const svc = start();
    const connects = watchConnects(svc);
    await (svc as any).autoReconnectProfiles();
    expect(connects).not.toHaveBeenCalled();
  });

  it('the reconnect sweep: a disconnected profile with a session, not one whose QR went unscanned, one connecting or one logged out', async () => {
    const [UNSCANNED, CONNECTING, LOGGED_OUT] = ['2c0f6c2e-8d0a-4f43-9f3e-0b6a3f1d2e4a', '3a5e1b7c-2f4d-4c8e-9a6b-1d3f5e7a9c2b', '4b6f2c8d-3e5a-4d9f-8b7c-2e4a6f8b0d3c'];
    for (const id of [UNSCANNED, CONNECTING]) await mkdir(path.join(sessions, id, `session-${id}`), { recursive: true });
    db.profile.findMany.mockResolvedValue([P, UNSCANNED, CONNECTING, LOGGED_OUT].map((id) => ({ id, displayName: null, manuallyDisconnectedAt: null })));
    const svc = start();
    (svc as any).manuallyDisconnected.add(UNSCANNED); // what onQrWaitExpired leaves
    (svc as any).engines.set(CONNECTING, { profileId: CONNECTING, status: 'connecting' });
    const connects = watchConnects(svc);
    await (svc as any).reconnectSweep();
    expect(connects.mock.calls).toEqual([[P, true]]);
  });
});
