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
