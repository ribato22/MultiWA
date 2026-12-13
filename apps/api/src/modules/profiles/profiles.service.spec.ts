// ProfilesService.update and the call settings: auto-reject and the default call reply live in the profile's settings
// JSON, next to keys other routes write (the call settings, the announcement). An update merges only the keys it was
// given, in one statement (mergeProfileSettings), so it never writes back a key another request changed meanwhile.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ValidationPipe } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: { profile: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() }, workspace: { findMany: vi.fn(), findFirst: vi.fn() } } }));
vi.mock('./engine-manager.service', () => ({ EngineManagerService: class {} }));
vi.mock('./profile-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./profile-settings')>()),
  mergeProfileSettings: vi.fn(),
}));

import { prisma } from '@multiwa/database';
import { EngineType, UpdateProfileDto } from './dto';
import { ProfilesService } from './profiles.service';
import { mergeProfileSettings } from './profile-settings';

const db = prisma as any;
const merge = vi.mocked(mergeProfileSettings);
const update = (dto: UpdateProfileDto) => new ProfilesService({} as any, {} as any, {} as any).update('p1', dto);
const savedData = () => db.profile.update.mock.calls[0][0].data;

beforeEach(() => {
  db.profile.findUnique.mockReset().mockResolvedValue({ id: 'p1', displayName: 'Line 1', settings: { theme: 'dark' }, workspace: {} });
  db.profile.update.mockReset().mockImplementation(async ({ data }: any) => ({ id: 'p1', ...data }));
  merge.mockReset().mockResolvedValue({ theme: 'dark' });
});

describe('ProfilesService.update call settings', () => {
  it('merges the default call reply alone, never the settings it read', async () => {
    await update({ callReplyMessage: 'We will call you back' });
    expect(merge).toHaveBeenCalledWith('p1', { callReplyMessage: 'We will call you back' });
    expect(savedData()).not.toHaveProperty('settings');
  });

  it('merges the three call settings independently of each other', async () => {
    await update({ autoRejectCalls: false });
    expect(merge).toHaveBeenLastCalledWith('p1', { autoRejectCalls: false });
    await update({ autoRejectCallMessage: 'Not now' });
    expect(merge).toHaveBeenLastCalledWith('p1', { autoRejectCallMessage: 'Not now' });
    await update({ autoRejectCalls: true, autoRejectCallMessage: 'Hi', callReplyMessage: 'Bye' });
    expect(merge).toHaveBeenLastCalledWith('p1', { autoRejectCalls: true, autoRejectCallMessage: 'Hi', callReplyMessage: 'Bye' });
  });

  // Blank means "no default reply": it is stored as given, not skipped (the reply route reads a blank as none).
  it('stores a blank reply, which switches the default off', async () => {
    await update({ callReplyMessage: '' });
    expect(merge).toHaveBeenCalledWith('p1', { callReplyMessage: '' });
  });

  it('writes no settings when no setting is given', async () => {
    await update({ name: 'Renamed' });
    expect(merge).not.toHaveBeenCalled();
    expect(savedData()).toMatchObject({ displayName: 'Renamed' });
  });

  it('a profile deleted between its read and the merge is 404, and nothing else is written', async () => {
    merge.mockResolvedValue(null);
    await expect(update({ callReplyMessage: 'Hi' })).rejects.toMatchObject({ status: 404 });
    expect(db.profile.update).not.toHaveBeenCalled();
  });
});

// The API-wide pipe strips every field a DTO does not declare with a validator: a setting that lost its decorators
// would be accepted (200) and silently dropped.
describe('UpdateProfileDto callReplyMessage', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true } });
  const body = (value: unknown) => pipe.transform(value, { type: 'body', metatype: UpdateProfileDto, data: '' });

  it('survives the pipe, text only', async () => {
    expect(await body({ callReplyMessage: 'Call back soon', unknownField: 1 })).toEqual({ callReplyMessage: 'Call back soon' });
    const refused: any = await body({ callReplyMessage: 42 }).then(() => null, (e) => e);
    expect(JSON.stringify(refused?.getResponse())).toContain('callReplyMessage must be a string');
  });
});

// A profile's calls cascade with it, and so do their recordings' rows: their files (and the announcement) must go first,
// or nothing would point at them any more (the nightly sweep would remove them within a day). Its session stops before
// anything goes, and its session files go last: nothing else removes them.
describe('ProfilesService.delete', () => {
  let sessions: string;
  beforeEach(async () => {
    sessions = await mkdtemp(join(tmpdir(), 'sessions-'));
    vi.stubEnv('SESSIONS_DIR', sessions);
    await mkdir(join(sessions, 'p1', 'session-p1', 'Default'), { recursive: true });
    await writeFile(join(sessions, 'p1', 'session-p1', 'Default', 'Cookies'), 'x');
    await mkdir(join(sessions, 'p2'), { recursive: true });
    await writeFile(join(sessions, 'p2', 'creds.json'), '{}');
    db.profile.delete.mockReset().mockResolvedValue({ id: 'p1' });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(sessions, { recursive: true, force: true });
  });

  const make = (purgeProfile: ReturnType<typeof vi.fn>, disconnect = vi.fn().mockResolvedValue({ status: 'disconnected' })) => {
    const service = new ProfilesService({} as any, {} as any, { purgeProfile } as any);
    vi.spyOn(service, 'findOne').mockResolvedValue({} as any);
    vi.spyOn(service, 'disconnect').mockImplementation(disconnect);
    return service;
  };
  const order = (mock: ReturnType<typeof vi.fn>) => mock.mock.invocationCallOrder[0];

  it("stops the session, deletes the profile's recording files and announcement, then the profile, then its session files", async () => {
    const purgeProfile = vi.fn().mockResolvedValue(undefined);
    const disconnect = vi.fn().mockResolvedValue({ status: 'disconnected' });
    expect(await make(purgeProfile, disconnect).delete('p1')).toEqual({ success: true });
    expect(disconnect).toHaveBeenCalledWith('p1');
    expect(purgeProfile).toHaveBeenCalledWith('p1');
    expect(order(disconnect)).toBeLessThan(order(purgeProfile));
    expect(order(purgeProfile)).toBeLessThan(order(db.profile.delete));
    expect(existsSync(join(sessions, 'p1'))).toBe(false);
    expect(existsSync(join(sessions, 'p2', 'creds.json'))).toBe(true);
  });

  it('a session that cannot be stopped does not keep the profile or its files', async () => {
    const disconnect = vi.fn().mockRejectedValue(new Error('worker down'));
    expect(await make(vi.fn().mockResolvedValue(undefined), disconnect).delete('p1')).toEqual({ success: true });
    expect(db.profile.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
    expect(existsSync(join(sessions, 'p1'))).toBe(false);
  });

  it('a profile that never had a session file is deleted all the same', async () => {
    db.profile.delete.mockResolvedValue({ id: 'p3' });
    expect(await make(vi.fn().mockResolvedValue(undefined)).delete('p3')).toEqual({ success: true });
    expect(existsSync(join(sessions, 'p2', 'creds.json'))).toBe(true);
  });

  it('a purge that fails on the database leaves the profile and its session files in place', async () => {
    await expect(make(vi.fn().mockRejectedValue(new Error('db down'))).delete('p1')).rejects.toThrow('db down');
    expect(db.profile.delete).not.toHaveBeenCalled();
    expect(existsSync(join(sessions, 'p1', 'session-p1'))).toBe(true);
  });

  it.each([
    [{ workspaceId: 'w1' }, { OR: [{ workspaceId: 'w1' }, { account: { workspaceId: 'w1' } }] }],
    [{ organizationId: 'o1' }, { OR: [{ workspace: { organizationId: 'o1' } }, { account: { workspace: { organizationId: 'o1' } } }] }],
  ])('deletes each profile of %o as one profile is deleted', async (scope, where) => {
    db.profile.findMany.mockResolvedValueOnce([{ id: 'p1' }, { id: 'p2' }]);
    db.profile.delete.mockImplementation(async ({ where: { id } }: { where: { id: string } }) => ({ id }));
    const disconnect = vi.fn().mockResolvedValue({ status: 'disconnected' });

    await make(vi.fn().mockResolvedValue(undefined), disconnect).removeAllOf(scope);

    expect(db.profile.findMany).toHaveBeenLastCalledWith({ where, select: { id: true } });
    expect(disconnect.mock.calls).toEqual([['p1'], ['p2']]);
    expect(existsSync(join(sessions, 'p1'))).toBe(false);
    expect(existsSync(join(sessions, 'p2'))).toBe(false);
  });
});

// The announcement's storage key says where its file is kept: GET /profiles, GET /profiles/:id and PUT /profiles/:id
// answer with its type and length only.
describe('ProfilesService answers without the announcement storage key', () => {
  const STORED = { callsRecording: true, callsAnnouncement: { storageKey: 'announcements/o1/p1/a.mp3', mimeType: 'audio/mpeg', durationSec: 4.2 } };
  const SHOWN = { callsRecording: true, callsAnnouncement: { mimeType: 'audio/mpeg', durationSec: 4.2 } };
  const service = () => new ProfilesService({} as any, {} as any, {} as any);

  beforeEach(() => {
    db.workspace.findMany.mockReset().mockResolvedValue([{ id: 'w1' }]);
    db.profile.findMany.mockReset().mockResolvedValue([{ id: 'p1', displayName: 'Line 1', phoneNumber: null, sessionData: null, settings: STORED, _count: { messages: 3 } }]);
    db.profile.findUnique.mockReset().mockResolvedValue({ id: 'p1', displayName: 'Line 1', engine: 'whatsapp-web-js', settings: STORED, workspace: {} });
    db.profile.update.mockReset().mockImplementation(async ({ data }: any) => ({ id: 'p1', engine: 'whatsapp-web-js', settings: STORED, ...data }));
  });

  it('the list', async () => {
    expect((await service().findAll('o1')).map((p) => p.settings)).toEqual([SHOWN]);
  });

  it('one profile', async () => {
    expect((await service().findOne('p1')).settings).toEqual(SHOWN);
  });

  it('an update, and one that changes the engine', async () => {
    expect((await service().update('p1', { name: 'Renamed' })).settings).toEqual(SHOWN);
    expect((await service().update('p1', { engine: EngineType.BAILEYS })).settings).toEqual(SHOWN);
  });
});

// The webhook secret is write-only: even the profile just created answers whether one is set, never the secret.
describe('ProfilesService.create', () => {
  it('answers whether a webhook secret is set, never the secret', async () => {
    db.workspace.findFirst.mockReset().mockResolvedValue({ id: 'w1' });
    db.profile.create.mockReset().mockImplementation(async ({ data }: any) => ({ id: 'p1', settings: {}, ...data }));
    const created = await new ProfilesService({} as any, {} as any, {} as any).create({ workspaceId: 'w1', name: 'Line 1', webhookSecret: 's3cr3t' }, { organizationId: 'o1' });
    expect(db.profile.create.mock.calls[0][0].data.webhookSecret).toBe('s3cr3t');
    expect(created).not.toHaveProperty('webhookSecret');
    expect(created).toMatchObject({ id: 'p1', hasWebhookSecret: true });
  });
});

describe('ProfilesService.update sending settings', () => {
  const NUMBERS = { messageDelayMs: 2000, dailyMessageLimit: 500, messageDelayJitterMs: 300, warmupStartPerDay: 20, warmupRampDays: 14, serviceWindowHours: 48, coldDailyLimit: 100 };

  it('writes the numbers given, and only those', async () => {
    await update(NUMBERS);
    expect(savedData()).toMatchObject(NUMBERS);
    db.profile.update.mockClear();
    await update({ name: 'Renamed' });
    expect(Object.keys(savedData()).filter((key) => savedData()[key] !== undefined)).toEqual(['displayName']);
  });

  it('writes a null limit, which means none', async () => {
    await update({ dailyMessageLimit: null, coldDailyLimit: null });
    expect(savedData()).toMatchObject({ dailyMessageLimit: null, coldDailyLimit: null });
  });

  // The ramp starts again from warmupStartPerDay each time warm-up is turned on, not when its numbers change.
  it('starts the warm-up ramp today when warm-up is turned on, and only then', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-13T05:00:00Z') });
    try {
      await update({ warmupEnabled: true });
      expect(savedData()).toEqual(expect.objectContaining({ warmupEnabled: true, warmupStartedAt: new Date('2026-12-13T05:00:00Z') }));
      for (const [wasOn, dto] of [[true, { warmupEnabled: true }], [false, { warmupEnabled: false }]] as const) {
        db.profile.findUnique.mockResolvedValueOnce({ id: 'p1', warmupEnabled: wasOn, settings: {}, workspace: {} });
        db.profile.update.mockClear();
        await update({ ...dto, warmupStartPerDay: 30 });
        expect(savedData()).not.toHaveProperty('warmupStartedAt');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns that a new engine waits for the next connection, and says nothing when it is the same', async () => {
    db.profile.findUnique.mockResolvedValue({ id: 'p1', engine: 'whatsapp-web-js', settings: {}, workspace: {} });
    expect(await update({ engine: EngineType.BAILEYS })).toHaveProperty('warning', expect.stringContaining('next reconnect'));
    expect(await update({ engine: EngineType.WHATSAPP_WEB_JS })).not.toHaveProperty('warning');
    expect(savedData()).toMatchObject({ engine: 'baileys' });
  });
});

// Prisma refuses a null for a column that must have a value, and a number past a 32-bit column: each was a 500.
describe('UpdateProfileDto sending settings', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true } });
  const refusal = (value: object) =>
    pipe.transform(value, { type: 'body', metatype: UpdateProfileDto, data: '' }).then(
      () => null,
      (error) => (error.getResponse() as { message: string[] }).message,
    );

  it('refuses a null for a setting that must have a value', async () => {
    expect(await refusal({ messageDelayMs: null })).toContain('messageDelayMs must be an integer number');
    expect(await refusal({ messageDelayJitterMs: null })).toContain('messageDelayJitterMs must be an integer number');
    expect(await refusal({ serviceWindowHours: null })).toContain('serviceWindowHours must be an integer number');
    expect(await refusal({ warmupEnabled: null })).toContain('warmupEnabled must be a boolean value');
    expect(await refusal({ engine: null })).toContain('engine must be one of the following values: whatsapp-web-js, baileys, mock');
  });

  it('takes a null for a limit, and leaves out what is not given', async () => {
    for (const key of ['dailyMessageLimit', 'warmupStartPerDay', 'warmupRampDays', 'coldDailyLimit', 'quietAlarmHours', 'name', 'webhookUrl']) {
      expect(await refusal({ [key]: null })).toBeNull();
    }
    expect(await refusal({})).toBeNull();
  });

  it('refuses a number past a 32-bit column, and takes the largest', async () => {
    for (const key of ['messageDelayMs', 'messageDelayJitterMs', 'dailyMessageLimit', 'warmupStartPerDay', 'warmupRampDays', 'serviceWindowHours', 'coldDailyLimit']) {
      expect(await refusal({ [key]: 2_147_483_648 })).toEqual([`${key} must not be greater than 2147483647`]);
      expect(await refusal({ [key]: 2_147_483_647 })).toBeNull();
    }
  });
});

describe('ProfilesService reads and creates', () => {
  const service = () => new ProfilesService({} as any, {} as any, {} as any);

  it('a profile that is not there is a 404', async () => {
    db.profile.findUnique.mockResolvedValueOnce(null);
    await expect(service().findOne('p9')).rejects.toMatchObject({ status: 404, message: 'Profile not found' });
  });

  it("lists the organization's profiles, of one of its workspaces when asked, with their stored session data read", async () => {
    db.workspace.findMany.mockReset().mockResolvedValue([{ id: 'w1' }, { id: 'w2' }]);
    db.profile.findMany.mockReset().mockResolvedValue([
      { id: 'p1', displayName: 'A', phoneNumber: '628', sessionData: '{"jid":"628@c.us"}', settings: {}, _count: { messages: 2 } },
      { id: 'p2', displayName: 'B', phoneNumber: null, sessionData: '{broken', settings: {}, _count: undefined },
    ]);
    const listed = await service().findAll('o1');
    expect(listed.map((p: any) => [p.name, p.phone, p.sessionData, p.messageCount])).toEqual([
      ['A', '628', { jid: '628@c.us' }, 2],
      ['B', null, null, 0],
    ]);
    expect(db.profile.findMany.mock.calls[0][0].where).toEqual({ workspaceId: { in: ['w1', 'w2'] } });
    await service().findAll('o1', 'w2');
    await service().findAll('o1', 'w-of-another-org');
    expect(db.profile.findMany.mock.calls.slice(1).map((c: any) => c[0].where)).toEqual([
      { workspaceId: { in: ['w2'] } },
      { workspaceId: { in: [] } },
    ]);
  });

  it('creates a profile only in a workspace of the organization, on whatsapp-web-js unless told', async () => {
    db.workspace.findFirst.mockReset().mockResolvedValueOnce(null);
    await expect(service().create({ workspaceId: 'w9', name: 'Line' }, { organizationId: 'o1' })).rejects.toMatchObject({ status: 400, message: 'Workspace not found' });
    expect(db.workspace.findFirst).toHaveBeenCalledWith({ where: { id: 'w9', organizationId: 'o1' } });
    db.workspace.findFirst.mockResolvedValue({ id: 'w1' });
    db.profile.create.mockReset().mockImplementation(async ({ data }: any) => ({ id: 'p1', settings: {}, ...data }));
    await service().create({ workspaceId: 'w1', name: 'Line' }, { organizationId: 'o1' });
    await service().create({ workspaceId: 'w1', name: 'Test', engine: EngineType.MOCK }, { organizationId: 'o1' });
    expect(db.profile.create.mock.calls.map((c: any) => c[0].data.engine)).toEqual(['whatsapp-web-js', 'mock']);
  });
});

describe('ProfilesService connects, disconnects and reads the status', () => {
  const engineManager = { connectProfile: vi.fn(), disconnectProfile: vi.fn(), getEngineStatus: vi.fn(), getQrImage: vi.fn() };
  const engineCommands = { connectProfile: vi.fn(), disconnectProfile: vi.fn(), getEngineStatus: vi.fn(), getQrImage: vi.fn() };
  const service = () => new ProfilesService(engineManager as any, engineCommands as any, {} as any);
  const PROFILE = { id: 'p1', displayName: 'Line 1', status: 'disconnected', phoneNumber: null, lastConnectedAt: null, settings: {}, workspace: {} };

  beforeEach(() => {
    vi.unstubAllEnvs();
    db.profile.findUnique.mockReset().mockResolvedValue(PROFILE);
    for (const side of [engineManager, engineCommands]) {
      side.connectProfile.mockReset().mockResolvedValue({ status: 'connecting', message: 'Scan the QR', extra: 1 });
      side.disconnectProfile.mockReset().mockResolvedValue({ status: 'disconnected', extra: 1 });
      side.getEngineStatus.mockReset().mockReturnValue({ isConnected: false });
      side.getQrImage.mockReset().mockResolvedValue(null);
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  it('runs each on the engine in the API, or asks the worker with ENGINE_HOST=worker', async () => {
    for (const [host, used, unused] of [['api', engineManager, engineCommands], ['worker', engineCommands, engineManager]] as const) {
      vi.stubEnv('ENGINE_HOST', host);
      expect(await service().connect('p1')).toEqual({ status: 'connecting', message: 'Scan the QR' });
      expect(await service().disconnect('p1')).toEqual({ status: 'disconnected' });
      const isConnected = host === 'worker'; // the row says disconnected; the engine may know better
      used.getEngineStatus.mockReturnValueOnce(host === 'worker' ? Promise.resolve({ isConnected }) : { isConnected });
      expect(await service().getStatus('p1')).toEqual({ id: 'p1', name: 'Line 1', status: 'disconnected', phone: null, lastConnectedAt: null, engineConnected: isConnected });
      expect([used.connectProfile, used.disconnectProfile, used.getEngineStatus].map((fn) => fn.mock.calls)).toEqual([[['p1']], [['p1']], [['p1']]]);
      expect([unused.connectProfile, unused.disconnectProfile, unused.getEngineStatus].every((fn) => fn.mock.calls.length === 0)).toBe(true);
      for (const fn of [used.connectProfile, used.disconnectProfile, used.getEngineStatus]) fn.mockClear();
    }
  });

  it("answers the QR to scan, from the engine in the API or the worker's, with the profile's status", async () => {
    db.profile.findUnique.mockResolvedValue({ ...PROFILE, status: 'connecting' });
    for (const [host, used, unused] of [['api', engineManager, engineCommands], ['worker', engineCommands, engineManager]] as const) {
      vi.stubEnv('ENGINE_HOST', host);
      used.getQrImage.mockResolvedValueOnce('data:image/png;base64,QR');
      expect(await service().getQr('p1')).toEqual({ qr: 'data:image/png;base64,QR', status: 'connecting' });
      expect(used.getQrImage).toHaveBeenCalledWith('p1');
      expect(unused.getQrImage).not.toHaveBeenCalled();
      used.getQrImage.mockClear();
    }
  });

  it('a profile already connected is not connected again', async () => {
    db.profile.findUnique.mockResolvedValue({ ...PROFILE, status: 'connected', phoneNumber: '628' });
    expect(await service().connect('p1')).toEqual({ status: 'already_connected', phone: '628' });
    expect(engineManager.connectProfile).not.toHaveBeenCalled();
  });

  it('a profile that is not there is a 404, and no engine is asked', async () => {
    db.profile.findUnique.mockResolvedValue(null);
    for (const run of [() => service().connect('p9'), () => service().disconnect('p9'), () => service().getStatus('p9'), () => service().getQr('p9')]) {
      await expect(run()).rejects.toMatchObject({ status: 404 });
    }
    expect([engineManager.connectProfile, engineManager.disconnectProfile, engineManager.getEngineStatus, engineManager.getQrImage].every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });
});
