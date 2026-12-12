// Team rules: an admin adds, changes and removes members and viewers only; making someone admin, changing an admin
// and removing one are the owner's; nobody changes their own role. The owner stays untouchable (organizations.service.spec).
// The same rules decide whose password reset link an owner or admin makes.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: { user: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() } },
}));
vi.mock('bcrypt', () => ({ hash: vi.fn().mockResolvedValue('hash') }));

import { prisma } from '@multiwa/database';
import type { EventsGateway } from '../events/events.gateway';
import { OrganizationsService } from './organizations.service';

const users = prisma.user as unknown as Record<'findUnique' | 'findFirst' | 'create' | 'update' | 'delete', ReturnType<typeof vi.fn>>;
const OWNER = { id: 'u-owner', role: 'owner' };
const ADMIN = { id: 'u-admin', role: 'admin' };

describe('team rules', () => {
  const gateway = { disconnectUser: vi.fn() };
  const service = new OrganizationsService(gateway as unknown as EventsGateway);

  beforeEach(() => {
    gateway.disconnectUser.mockReset();
    for (const fn of Object.values(users)) fn.mockReset();
    users.findUnique.mockResolvedValue(null);
    users.create.mockImplementation(async ({ data }: any) => ({ id: 'u-new', role: data.role }));
    users.update.mockImplementation(async ({ data }: any) => ({ id: 'u-x', role: data.role }));
    users.delete.mockResolvedValue({});
  });

  it('an admin adds members and viewers, but not an admin', async () => {
    await expect(service.addMember('org-1', ADMIN, { email: 'v@x.io', name: 'V', role: 'viewer' })).resolves.toMatchObject({ role: 'viewer' });
    await expect(service.addMember('org-1', ADMIN, { email: 'a@x.io', name: 'A', role: 'admin' })).rejects.toThrow(ForbiddenException);
    expect(users.findUnique).toHaveBeenCalledTimes(1);
    expect(users.create).toHaveBeenCalledTimes(1);
  });

  it('the owner adds an admin', async () => {
    await expect(service.addMember('org-1', OWNER, { email: 'a@x.io', name: 'A', role: 'admin' })).resolves.toMatchObject({ role: 'admin' });
  });

  it('an admin neither makes anyone admin nor changes an admin', async () => {
    users.findFirst.mockResolvedValueOnce({ id: 'u-member', role: 'member' });
    await expect(service.updateMemberRole('org-1', ADMIN, 'u-member', 'admin')).rejects.toThrow(ForbiddenException);
    users.findFirst.mockResolvedValueOnce({ id: 'u-admin-2', role: 'admin' });
    await expect(service.updateMemberRole('org-1', ADMIN, 'u-admin-2', 'member')).rejects.toThrow(ForbiddenException);
    expect(users.update).not.toHaveBeenCalled();
  });

  it('an admin moves a member to viewer, and the owner changes an admin', async () => {
    users.findFirst.mockResolvedValueOnce({ id: 'u-member', role: 'member' });
    await expect(service.updateMemberRole('org-1', ADMIN, 'u-member', 'viewer')).resolves.toMatchObject({ role: 'viewer' });
    users.findFirst.mockResolvedValueOnce({ id: 'u-admin-2', role: 'admin' });
    await expect(service.updateMemberRole('org-1', OWNER, 'u-admin-2', 'member')).resolves.toMatchObject({ role: 'member' });
  });

  it('nobody changes their own role, and nothing is looked up for it', async () => {
    await expect(service.updateMemberRole('org-1', ADMIN, ADMIN.id, 'member')).rejects.toThrow(BadRequestException);
    expect(users.findFirst).not.toHaveBeenCalled();
  });

  it('an admin does not remove an admin; the owner does', async () => {
    users.findFirst.mockResolvedValueOnce({ id: 'u-admin-2', role: 'admin' });
    await expect(service.removeMember('org-1', ADMIN, 'u-admin-2')).rejects.toThrow(ForbiddenException);
    users.findFirst.mockResolvedValueOnce({ id: 'u-admin-2', role: 'admin' });
    await expect(service.removeMember('org-1', OWNER, 'u-admin-2')).resolves.toEqual({ success: true });
    expect(users.delete).toHaveBeenCalledTimes(1);
    expect(gateway.disconnectUser.mock.calls).toEqual([['u-admin-2']]); // the refused removal closed no socket
  });

  it("a reset link: an admin makes a member's, the owner an admin's too; nobody the owner's or their own", async () => {
    users.findFirst.mockResolvedValueOnce({ id: 'u-member', role: 'member', isActive: true });
    const link = await service.passwordResetLink('org-1', ADMIN, 'u-member');
    expect(link).toEqual({ token: expect.stringMatching(/^[\w-]{43}$/), expiresAt: expect.any(Date) });
    expect(users.update).toHaveBeenCalledWith({
      where: { id: 'u-member' },
      data: { passwordResetHash: expect.stringMatching(/^[0-9a-f]{64}$/), passwordResetExpiresAt: link.expiresAt },
    });

    users.findFirst.mockResolvedValueOnce({ id: 'u-admin-2', role: 'admin', isActive: true });
    await expect(service.passwordResetLink('org-1', ADMIN, 'u-admin-2')).rejects.toThrow(ForbiddenException);
    users.findFirst.mockResolvedValueOnce({ id: 'u-admin-2', role: 'admin', isActive: true });
    await expect(service.passwordResetLink('org-1', OWNER, 'u-admin-2')).resolves.toMatchObject({ token: expect.any(String) });
    users.findFirst.mockResolvedValueOnce({ id: 'u-owner', role: 'owner', isActive: true });
    await expect(service.passwordResetLink('org-1', ADMIN, 'u-owner')).rejects.toThrow(ForbiddenException);
    await expect(service.passwordResetLink('org-1', ADMIN, ADMIN.id)).rejects.toThrow(BadRequestException);
    users.findFirst.mockResolvedValueOnce({ id: 'u-gone', role: 'member', isActive: false });
    await expect(service.passwordResetLink('org-1', ADMIN, 'u-gone')).rejects.toThrow(BadRequestException);
    users.findFirst.mockResolvedValueOnce(null);
    await expect(service.passwordResetLink('org-1', ADMIN, 'u-elsewhere')).rejects.toThrow(NotFoundException);
    expect(users.findFirst).toHaveBeenLastCalledWith({ where: { id: 'u-elsewhere', organizationId: 'org-1' } }); // in this organization only
    expect(users.update).toHaveBeenCalledTimes(2); // the two links made
  });
});
