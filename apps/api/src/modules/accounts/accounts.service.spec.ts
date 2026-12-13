// AccountsService Unit Tests
// Covers the self-heal logic of findAll() that backs profile creation.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    workspace: { create: vi.fn() },
    account: { findMany: vi.fn(), create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    profile: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
  },
}));

import { prisma } from '@multiwa/database';
import { AccountsService } from './accounts.service';

describe('AccountsService', () => {
  let service: AccountsService;

  beforeEach(() => {
    vi.mocked(prisma.user.findUnique).mockReset();
    vi.mocked(prisma.workspace.create).mockReset();
    vi.mocked(prisma.account.findMany).mockReset();
    vi.mocked(prisma.account.create).mockReset();

    service = new AccountsService({} as any, {} as any, {} as any);
  });

  describe('findAll', () => {
    it('returns [] when the user does not exist', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);

      expect(await service.findAll('missing')).toEqual([]);
    });

    it('creates a workspace and account when the organization has no workspace', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        organization: { id: 'org-1', workspaces: [] },
      } as any);
      vi.mocked(prisma.workspace.create).mockResolvedValueOnce({ id: 'ws-new' } as any);
      vi.mocked(prisma.account.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.account.create).mockResolvedValueOnce({
        id: 'acc-new',
        workspaceId: 'ws-new',
      } as any);

      const result = await service.findAll('user-1');

      expect(prisma.workspace.create).toHaveBeenCalledOnce();
      expect(prisma.account.create).toHaveBeenCalledOnce();
      expect(result).toEqual([{ id: 'acc-new', workspaceId: 'ws-new' }]);
    });

    it('auto-creates an account when the workspace exists but has none', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        organization: { id: 'org-1', workspaces: [{ id: 'ws-1' }] },
      } as any);
      vi.mocked(prisma.account.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.account.create).mockResolvedValueOnce({ id: 'acc-new' } as any);

      const result = await service.findAll('user-1');

      expect(prisma.workspace.create).not.toHaveBeenCalled();
      expect(prisma.account.create).toHaveBeenCalledOnce();
      expect(result).toEqual([{ id: 'acc-new' }]);
    });

    it('returns existing active accounts without creating anything', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        organization: { id: 'org-1', workspaces: [{ id: 'ws-1' }] },
      } as any);
      vi.mocked(prisma.account.findMany).mockResolvedValueOnce([{ id: 'acc-1' }] as any);

      const result = await service.findAll('user-1');

      expect(prisma.workspace.create).not.toHaveBeenCalled();
      expect(prisma.account.create).not.toHaveBeenCalled();
      expect(result).toEqual([{ id: 'acc-1' }]);
    });
  });

  describe('createProfile — engine selection', () => {
    const createdEngine = () => (vi.mocked(prisma.profile.create).mock.calls[0][0] as any).data.engine;

    beforeEach(() => {
      vi.mocked(prisma.account.findUnique).mockReset().mockResolvedValue({ id: 'a1', workspaceId: 'w1' } as any);
      vi.mocked(prisma.profile.create).mockReset().mockResolvedValue({} as any);
    });

    it('persists a valid engine from settings.engine (baileys)', async () => {
      await service.createProfile('a1', { displayName: 'x', settings: { engine: 'baileys' } });
      expect(createdEngine()).toBe('baileys');
    });

    it('honors dto.engine when settings.engine is absent (mock)', async () => {
      await service.createProfile('a1', { displayName: 'x', engine: 'mock' });
      expect(createdEngine()).toBe('mock');
    });

    it('falls back to whatsapp-web-js for an unknown engine', async () => {
      await service.createProfile('a1', { displayName: 'x', settings: { engine: 'evil-engine' } });
      expect(createdEngine()).toBe('whatsapp-web-js');
    });

    it('defaults to whatsapp-web-js when no engine is provided', async () => {
      await service.createProfile('a1', { displayName: 'x' });
      expect(createdEngine()).toBe('whatsapp-web-js');
    });

    it('answers whether a webhook secret is set, never the secret', async () => {
      vi.mocked(prisma.profile.create).mockResolvedValue({ id: 'p1', settings: {}, webhookSecret: null } as any);
      expect(await service.createProfile('a1', { displayName: 'x' })).toEqual({ id: 'p1', settings: {}, hasWebhookSecret: false });
    });
  });

  // The dashboard's number page deletes by this route: as DELETE /profiles/:id, the session stops and the recording and
  // session files go with the profile (ProfilesService.remove; its spec checks each step).
  describe('deleteProfile', () => {
    it('deletes the profile as DELETE /profiles/:id does', async () => {
      vi.mocked(prisma.profile.delete).mockReset();
      const remove = vi.fn().mockResolvedValue({ id: 'p1' });
      await new AccountsService({} as any, {} as any, { remove } as any).deleteProfile('a1', 'p1');
      expect(remove).toHaveBeenCalledWith('p1');
      expect(prisma.profile.delete).not.toHaveBeenCalled();
    });
  });

  // As on /profiles: where the announcement's file is kept stays inside the server.
  describe('the account-scoped profile routes answer without the announcement storage key', () => {
    const STORED = { callsAnnouncement: { storageKey: 'announcements/o1/p1/a.mp3', mimeType: 'audio/mpeg', durationSec: 4.2 } };
    const SHOWN = { callsAnnouncement: { mimeType: 'audio/mpeg', durationSec: 4.2 } };
    const accounts = () => new AccountsService({} as any, {} as any, { remove: vi.fn().mockResolvedValue({ id: 'p1', settings: STORED }) } as any);

    beforeEach(() => {
      vi.mocked(prisma.account.findUnique).mockReset().mockResolvedValue({ id: 'a1', workspaceId: 'w1' } as any);
      vi.mocked(prisma.profile.findMany).mockReset().mockResolvedValue([{ id: 'p1', settings: STORED }] as any);
      vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue({ id: 'p1', settings: STORED } as any);
      vi.mocked(prisma.profile.delete).mockReset().mockResolvedValue({ id: 'p1', settings: STORED } as any);
    });

    it('the list', async () => {
      expect((await accounts().getProfiles('a1')).map((p) => p.settings)).toEqual([SHOWN]);
    });

    it('one profile', async () => {
      expect((await accounts().getProfile('a1', 'p1')).settings).toEqual(SHOWN);
    });

    it('a deleted one', async () => {
      expect((await accounts().deleteProfile('a1', 'p1')).settings).toEqual(SHOWN);
    });
  });

  describe('one account, and the changes to one', () => {
    const withWorkspaces = (workspaces: { id: string }[]) =>
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'u1', organization: { id: 'o1', workspaces } } as any);

    beforeEach(() => {
      vi.mocked(prisma.account.findUnique).mockReset();
      vi.mocked(prisma.account.update).mockReset().mockResolvedValue({ id: 'a1' } as any);
    });

    it('reads one account with its workspace, and a 404 for one that is not there', async () => {
      vi.mocked(prisma.account.findUnique).mockResolvedValueOnce({ id: 'a1', workspace: { id: 'w1' } } as any);
      expect(await service.findOne('a1')).toEqual({ id: 'a1', workspace: { id: 'w1' } });
      expect(prisma.account.findUnique).toHaveBeenCalledWith({ where: { id: 'a1' }, include: { workspace: true } });
      await expect(service.findOne('gone')).rejects.toThrow(new NotFoundException('Account not found'));
    });

    it("creates an account in the user's first workspace, named and with settings when the body says so", async () => {
      withWorkspaces([{ id: 'w1' }, { id: 'w2' }]);
      await service.create({}, 'u1');
      withWorkspaces([{ id: 'w1' }]);
      await service.create({ name: 'Sales', description: 'The sales lines', settings: { region: 'west' } }, 'u1');
      expect(vi.mocked(prisma.account.create).mock.calls.map(([args]: any) => args.data)).toEqual([
        { workspaceId: 'w1', name: 'New Account', description: undefined, settings: {} },
        { workspaceId: 'w1', name: 'Sales', description: 'The sales lines', settings: { region: 'west' } },
      ]);
    });

    it('a user whose organization has no workspace gets a 404, and nothing is created', async () => {
      withWorkspaces([]);
      await expect(service.create({ name: 'Sales' }, 'u1')).rejects.toThrow(new NotFoundException('No workspace found'));
      expect(prisma.account.create).not.toHaveBeenCalled();
    });

    it('changes the name, description and settings, and deleting one marks it deleted', async () => {
      await service.update('a1', { name: 'Support' });
      await service.remove('a1');
      expect(vi.mocked(prisma.account.update).mock.calls.map(([args]) => args)).toEqual([
        { where: { id: 'a1' }, data: { name: 'Support', description: undefined, settings: undefined } },
        { where: { id: 'a1' }, data: { status: 'DELETED' } },
      ]);
    });
  });

  describe("an account's profiles", () => {
    beforeEach(() => {
      vi.mocked(prisma.account.findUnique).mockReset().mockResolvedValue({ id: 'a1', workspaceId: 'w1' } as any);
      vi.mocked(prisma.profile.findMany).mockReset().mockResolvedValue([{ id: 'p2', settings: {} }, { id: 'p1', settings: {} }] as any);
      vi.mocked(prisma.profile.findUnique).mockReset();
      vi.mocked(prisma.profile.create).mockReset().mockResolvedValue({ id: 'p3', settings: {} } as any);
    });

    it("lists the profiles of the account's workspace, newest first, and none for an account that is not there", async () => {
      expect((await service.getProfiles('a1')).map((p) => p.id)).toEqual(['p2', 'p1']);
      expect(prisma.profile.findMany).toHaveBeenCalledWith({ where: { workspaceId: 'w1' }, orderBy: { createdAt: 'desc' } });
      vi.mocked(prisma.account.findUnique).mockResolvedValueOnce(null);
      expect(await service.getProfiles('gone')).toEqual([]);
    });

    it('creates a disconnected profile in the account and its workspace, from either name for each field', async () => {
      await service.createProfile('a1', { name: 'Support', phoneNumber: '628111' });
      await service.createProfile('a1', { displayName: 'Sales', phone: '628222' });
      expect(vi.mocked(prisma.profile.create).mock.calls.map(([args]: any) => args.data)).toEqual([
        { accountId: 'a1', workspaceId: 'w1', displayName: 'Support', phoneNumber: '628111', status: 'DISCONNECTED', engine: 'whatsapp-web-js', settings: {} },
        { accountId: 'a1', workspaceId: 'w1', displayName: 'Sales', phoneNumber: '628222', status: 'DISCONNECTED', engine: 'whatsapp-web-js', settings: {} },
      ]);
    });

    it('a profile for an account that is not there, or a profile that is not there, is a 404', async () => {
      vi.mocked(prisma.account.findUnique).mockResolvedValueOnce(null);
      await expect(service.createProfile('gone', { name: 'Support' })).rejects.toThrow(new NotFoundException('Account not found'));
      expect(prisma.profile.create).not.toHaveBeenCalled();
      vi.mocked(prisma.profile.findUnique).mockResolvedValueOnce(null);
      await expect(service.getProfile('a1', 'gone')).rejects.toThrow(new NotFoundException('Profile not found'));
    });
  });

  // ENGINE_HOST=worker runs the engine in the worker: the API asks it over the engine-commands queue.
  describe('connect and disconnect, where the engine runs', () => {
    const engineManager = {
      connectProfile: vi.fn().mockResolvedValue({ status: 'connecting', message: 'Scan the QR' }),
      disconnectProfile: vi.fn().mockResolvedValue({ status: 'disconnected' }),
    };
    const engineCommands = {
      connectProfile: vi.fn().mockResolvedValue({ status: 'connecting', message: 'Queued for the worker' }),
      disconnectProfile: vi.fn().mockResolvedValue({ status: 'disconnected' }),
    };
    const accounts = () => new AccountsService(engineManager as any, engineCommands as any, {} as any);
    const engineHost = process.env.ENGINE_HOST;

    beforeEach(() => vi.clearAllMocks());
    afterEach(() => {
      if (engineHost === undefined) delete process.env.ENGINE_HOST;
      else process.env.ENGINE_HOST = engineHost;
    });

    it('in the API process', async () => {
      delete process.env.ENGINE_HOST;
      expect(await accounts().connectProfile('a1', 'p1')).toEqual({ success: true, status: 'connecting', message: 'Scan the QR' });
      expect(await accounts().disconnectProfile('a1', 'p1')).toEqual({ success: true, status: 'disconnected', message: 'Disconnected' });
      expect(engineManager.connectProfile).toHaveBeenCalledWith('p1');
      expect(engineManager.disconnectProfile).toHaveBeenCalledWith('p1');
      expect(engineCommands.connectProfile).not.toHaveBeenCalled();
      expect(engineCommands.disconnectProfile).not.toHaveBeenCalled();
    });

    it('in the worker', async () => {
      process.env.ENGINE_HOST = 'worker';
      expect(await accounts().connectProfile('a1', 'p1')).toEqual({ success: true, status: 'connecting', message: 'Queued for the worker' });
      expect(await accounts().disconnectProfile('a1', 'p1')).toEqual({ success: true, status: 'disconnected', message: 'Disconnected' });
      expect(engineCommands.connectProfile).toHaveBeenCalledWith('p1');
      expect(engineCommands.disconnectProfile).toHaveBeenCalledWith('p1');
      expect(engineManager.connectProfile).not.toHaveBeenCalled();
      expect(engineManager.disconnectProfile).not.toHaveBeenCalled();
    });

    // The docs say so: the QR arrives over the WebSocket as qr:update.
    it('the QR route is a placeholder', async () => {
      expect(await accounts().getQr('a1', 'p1')).toEqual({ qr: null, status: 'pending', message: 'QR code generation in progress' });
    });
  });
});
