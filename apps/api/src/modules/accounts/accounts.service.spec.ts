// AccountsService Unit Tests
// Covers the self-heal logic of findAll() that backs profile creation.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    workspace: { create: vi.fn() },
    account: { findMany: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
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
});
