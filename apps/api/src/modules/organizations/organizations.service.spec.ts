// OrganizationsService Unit Tests — locks the owner-role security invariants of
// member management: `owner` is never assignable through addMember/updateMemberRole,
// the owner row can never be re-roled or removed, an admin can't remove themselves,
// duplicate emails are rejected, and new members get a temp password (never the
// caller-supplied one). Prisma + bcrypt are mocked so these run without a DB.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    organization: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    profile: { updateMany: vi.fn() },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  },
}));

vi.mock('bcrypt', () => ({
  hash: vi.fn(async () => 'HASH'),
  compare: vi.fn(async () => true),
  default: { hash: vi.fn(async () => 'HASH'), compare: vi.fn(async () => true) },
}));

import { prisma } from '@multiwa/database';
import * as bcrypt from 'bcrypt';
import type { EventsGateway } from '../events/events.gateway';
import { OrganizationsService } from './organizations.service';

const OWNER = { id: 'u-owner', role: 'owner' };
const gateway = { disconnectUser: vi.fn() };
const newService = () => new OrganizationsService(gateway as unknown as EventsGateway);

describe('OrganizationsService — member-management invariants', () => {
  let service: OrganizationsService;

  beforeEach(() => {
    vi.mocked(prisma.user.findUnique).mockReset();
    vi.mocked(prisma.user.findFirst).mockReset();
    vi.mocked(prisma.user.create).mockReset();
    vi.mocked(prisma.user.update).mockReset();
    vi.mocked(prisma.user.delete).mockReset();
    vi.mocked(bcrypt.hash).mockClear();
    gateway.disconnectUser.mockReset();
    service = newService();
  });

  describe('assertAssignableRole (via addMember / updateMemberRole)', () => {
    it('addMember rejects the "owner" role — ownership is not mintable here', async () => {
      await expect(
        service.addMember('org-1', OWNER, { email: 'a@x.io', name: 'A', role: 'owner' }),
      ).rejects.toThrow(BadRequestException);
      // Bailed out before any DB lookup / write.
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('addMember rejects an unknown role', async () => {
      await expect(
        service.addMember('org-1', OWNER, { email: 'a@x.io', name: 'A', role: 'superadmin' }),
      ).rejects.toThrow(/Invalid role/);
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('updateMemberRole rejects the "owner" role before touching the member', async () => {
      await expect(
        service.updateMemberRole('org-1', OWNER, 'm-1', 'owner'),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });
  });

  describe('addMember', () => {
    it('rejects a duplicate email and never creates a user', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'dupe' } as any);
      await expect(
        service.addMember('org-1', OWNER, { email: 'taken@x.io', name: 'Dup' }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('creates a member with a generated temp password (hashed, not stored plaintext) and returns it', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.user.create).mockResolvedValueOnce({
        id: 'm-9',
        name: 'New',
        email: 'new@x.io',
        role: 'member',
        isActive: true,
        createdAt: new Date(0),
      } as any);

      const result = await service.addMember('org-1', OWNER, { email: 'new@x.io', name: 'New' });

      // A temp password is returned to the caller...
      expect(typeof result.temporaryPassword).toBe('string');
      expect(result.temporaryPassword.length).toBeGreaterThan(0);

      // ...and it is what got hashed, while the DB row stores only the hash.
      expect(bcrypt.hash).toHaveBeenCalledTimes(1);
      const [hashedInput] = vi.mocked(bcrypt.hash).mock.calls[0];
      expect(hashedInput).toBe(result.temporaryPassword);

      const createArg = vi.mocked(prisma.user.create).mock.calls[0][0] as any;
      expect(createArg.data.passwordHash).toBe('HASH');
      expect(createArg.data.role).toBe('member'); // defaults to member when omitted
      expect(createArg.data).not.toHaveProperty('temporaryPassword');
    });

    it('answers a duplicate added since the check (another add, a sign-up) as it answers one found by it', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.user.create).mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
      await expect(service.addMember('org-1', OWNER, { email: 'taken@x.io', name: 'Dup' })).rejects.toThrow(
        new BadRequestException('A user with this email already exists'),
      );
      const down = new Error('db down');
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.user.create).mockRejectedValueOnce(down);
      await expect(service.addMember('org-1', OWNER, { email: 'new@x.io', name: 'New' })).rejects.toBe(down);
    });

    it('mints a fresh random temp password each call (not a predictable constant)', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.user.create).mockResolvedValue({ id: 'x' } as any);

      const a = await service.addMember('org-1', OWNER, { email: 'a@x.io', name: 'A' });
      const b = await service.addMember('org-1', OWNER, { email: 'b@x.io', name: 'B' });
      expect(a.temporaryPassword).not.toBe(b.temporaryPassword);
    });
  });

  describe('updateMemberRole', () => {
    it('throws NotFound when the member is absent', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce(null);
      await expect(
        service.updateMemberRole('org-1', OWNER, 'ghost', 'admin'),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('refuses to re-role an existing owner (Forbidden) even for a valid target role', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 'owner-1', role: 'owner' } as any);
      await expect(
        service.updateMemberRole('org-1', OWNER, 'owner-1', 'admin'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('updates a normal member to a valid role', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 'm-1', role: 'member' } as any);
      vi.mocked(prisma.user.update).mockResolvedValueOnce({ id: 'm-1', role: 'admin' } as any);
      const out = await service.updateMemberRole('org-1', OWNER, 'm-1', 'admin');
      expect(out).toEqual({ id: 'm-1', role: 'admin' });
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'm-1' }, data: { role: 'admin' } }),
      );
    });
  });

  describe('removeMember', () => {
    it('refuses self-removal before any DB read', async () => {
      await expect(
        service.removeMember('org-1', { id: 'me', role: 'owner' }, 'me'),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
      expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    it('refuses to remove the organization owner (Forbidden)', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 'owner-1', role: 'owner' } as any);
      await expect(
        service.removeMember('org-1', { id: 'admin-1', role: 'admin' }, 'owner-1'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    it('deletes a normal member and returns success', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 'm-1', role: 'member' } as any);
      vi.mocked(prisma.user.delete).mockResolvedValueOnce({ id: 'm-1' } as any);
      const out = await service.removeMember('org-1', { id: 'admin-1', role: 'admin' }, 'm-1');
      expect(out).toEqual({ success: true });
      expect(prisma.user.delete).toHaveBeenCalledWith({ where: { id: 'm-1' } });
    });

    // Closed before the delete, a socket could reconnect as the member, who still exists then.
    it("closes the member's sockets, a login's and an API key's, once the member is deleted, not before", async () => {
      const order: string[] = [];
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 'm-1', role: 'member' } as any);
      vi.mocked(prisma.user.delete).mockImplementationOnce((async () => void order.push('delete')) as any);
      gateway.disconnectUser.mockImplementationOnce(() => void order.push('disconnect'));

      await service.removeMember('org-1', { id: 'admin-1', role: 'admin' }, 'm-1');

      expect(gateway.disconnectUser).toHaveBeenCalledWith('m-1');
      expect(order).toEqual(['delete', 'disconnect']);
    });

    it('closes no socket when the removal is refused (yourself, the owner, an admin by an admin, no such member) or fails', async () => {
      await expect(service.removeMember('org-1', { id: 'me', role: 'owner' }, 'me')).rejects.toThrow(BadRequestException);
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 'owner-1', role: 'owner' } as any);
      await expect(service.removeMember('org-1', { id: 'admin-1', role: 'admin' }, 'owner-1')).rejects.toThrow(ForbiddenException);
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 'admin-2', role: 'admin' } as any);
      await expect(service.removeMember('org-1', { id: 'admin-1', role: 'admin' }, 'admin-2')).rejects.toThrow(ForbiddenException);
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce(null);
      await expect(service.removeMember('org-1', { id: 'admin-1', role: 'admin' }, 'nobody')).rejects.toThrow(NotFoundException);
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 'm-1', role: 'member' } as any);
      vi.mocked(prisma.user.delete).mockRejectedValueOnce(new Error('connection refused'));
      await expect(service.removeMember('org-1', { id: 'admin-1', role: 'admin' }, 'm-1')).rejects.toThrow('connection refused');

      expect(gateway.disconnectUser).not.toHaveBeenCalled();
    });
  });
});

describe('OrganizationsService — the customer lookup settings in settings.customers', () => {
  const db = prisma as any;
  const stored = { theme: 'dark', customers: { lookupUrl: 'https://crm.example.com/lookup', lookupSecretEnc: 'aa:bb:cc', timeoutMs: 5000 } };
  beforeEach(() => {
    db.organization.findUnique.mockReset().mockResolvedValue({ id: 'org-1', name: 'Org', settings: stored });
    db.organization.update.mockReset().mockImplementation(async (args: any) => ({ id: 'org-1', name: args.data.name, settings: args.data.settings }));
    // A transaction's callback runs on the mocked client.
    db.$transaction.mockReset().mockImplementation((run: (tx: unknown) => unknown) => run(db));
    db.$queryRaw.mockReset().mockResolvedValue([{ id: 'org-1' }]);
  });

  it('an update keeps them, whatever settings it is sent: PUT /customers/config writes them', async () => {
    await newService().update('org-1', { settings: { theme: 'light', customers: { lookupUrl: 'https://elsewhere.example.com/' } } });
    expect(db.organization.update).toHaveBeenCalledWith({
      where: { id: 'org-1' },
      data: { name: undefined, settings: { theme: 'light', customers: stored.customers } },
    });
  });

  it('an update with settings locks the organization row, then reads, merges and writes inside the one transaction', async () => {
    // The transaction's client apart from `db`: a read or a write of the row on `db` would not wait for the lock.
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'org-1' }]),
      organization: { findUnique: vi.fn().mockResolvedValue({ settings: stored }), update: vi.fn().mockResolvedValue({ id: 'org-1', settings: {} }) },
    };
    db.$transaction.mockImplementation((run: (client: unknown) => unknown) => run(tx));
    await newService().update('org-1', { name: 'Renamed', settings: { theme: 'light' } });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const [sql, ...values] = tx.$queryRaw.mock.calls[0];
    expect([sql.join('?'), values]).toEqual(['SELECT id FROM organizations WHERE id = ? FOR UPDATE', ['org-1']]);
    const at = (fn: ReturnType<typeof vi.fn>) => fn.mock.invocationCallOrder[0];
    expect(at(tx.$queryRaw)).toBeLessThan(at(tx.organization.findUnique));
    expect(at(tx.organization.findUnique)).toBeLessThan(at(tx.organization.update));
    expect(tx.organization.update).toHaveBeenCalledWith({
      where: { id: 'org-1' },
      data: { name: 'Renamed', settings: { theme: 'light', customers: stored.customers } },
    });
    expect(db.organization.findUnique).not.toHaveBeenCalled();
    expect(db.organization.update).not.toHaveBeenCalled();
  });

  it('an update of an organization without them writes the settings it is sent, less any of them', async () => {
    db.organization.findUnique.mockResolvedValue({ id: 'org-1', name: 'Org', settings: { theme: 'dark' } });
    await newService().update('org-1', { settings: { theme: 'light', customers: { lookupUrl: 'https://elsewhere.example.com/' } } });
    expect(db.organization.update).toHaveBeenCalledWith({ where: { id: 'org-1' }, data: { name: undefined, settings: { theme: 'light' } } });
  });

  it('an update without settings leaves them alone and reads nothing', async () => {
    await newService().update('org-1', { name: 'Renamed' });
    expect(db.organization.update).toHaveBeenCalledWith({ where: { id: 'org-1' }, data: { name: 'Renamed', settings: undefined } });
    expect(db.organization.findUnique).not.toHaveBeenCalled();
  });

  it("writes a new time zone and moves the profiles' next daily reset, when not yet due, to its midnight", async () => {
    vi.useFakeTimers({ now: new Date('2026-12-14T10:00:00Z'), toFake: ['Date'] });
    try {
      db.profile.updateMany.mockReset().mockResolvedValue({ count: 2 });
      await newService().update('org-1', { timezone: 'America/New_York' });
      expect(db.organization.update).toHaveBeenCalledWith({ where: { id: 'org-1' }, data: { timezone: 'America/New_York' } });
      expect(db.profile.updateMany).toHaveBeenCalledWith({
        where: { workspace: { organizationId: 'org-1' }, dailyResetAt: { gt: new Date('2026-12-14T10:00:00Z') } },
        data: { dailyResetAt: new Date('2026-12-15T05:00:00Z') }, // midnight in New York; a due profile is left to the reset
      });

      await newService().update('org-1', { timezone: 'Asia/Kolkata', settings: { theme: 'light' } });
      expect(db.organization.update).toHaveBeenLastCalledWith({
        where: { id: 'org-1' },
        data: { timezone: 'Asia/Kolkata', settings: { theme: 'light', customers: stored.customers } },
      });
      expect(db.profile.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: { dailyResetAt: new Date('2026-12-14T18:30:00Z') } }),
      );

      db.profile.updateMany.mockClear();
      await newService().update('org-1', { name: 'Renamed', settings: { theme: 'light' } });
      expect(db.profile.updateMany).not.toHaveBeenCalled(); // no new zone: the resets stay where they are
    } finally {
      vi.useRealTimers();
    }
  });

  it('no answer carries the encrypted secret', async () => {
    const service = newService();
    for (const org of [await service.findById('org-1'), await service.update('org-1', { settings: { theme: 'light' } })]) {
      expect(JSON.stringify(org)).not.toContain('aa:bb:cc');
      expect((org.settings as any).customers).toEqual({ lookupUrl: 'https://crm.example.com/lookup', timeoutMs: 5000 });
    }
  });
});

describe('OrganizationsService — reads', () => {
  const db = prisma as any;

  it('an organization that is not there: 404', async () => {
    db.organization.findUnique.mockReset().mockResolvedValue(null);
    await expect(newService().findById('org-x')).rejects.toThrow(new NotFoundException('Organization not found'));
  });

  it("lists the organization's members, oldest first, without a password hash or a 2FA secret", async () => {
    db.user.findMany.mockReset().mockResolvedValue([{ id: 'u1' }]);
    expect(await newService().listMembers('org-1')).toEqual([{ id: 'u1' }]);
    const [query] = db.user.findMany.mock.calls[0];
    expect(query.where).toEqual({ organizationId: 'org-1' });
    expect(query.orderBy).toEqual({ createdAt: 'asc' });
    expect(Object.keys(query.select).sort()).toEqual(['createdAt', 'email', 'id', 'isActive', 'lastLoginAt', 'name', 'role']);
  });
});
