// GDPR erasure keeps the user's organization, so an owner is refused before anything is deleted: an owner deletes
// their account with DELETE /auth/account, which deletes the organization with it. It asks for the password again,
// and leaves the organization's audit log, which records the erasure before anything goes.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';

/** Every prisma call the erasure makes, in order: `<model>.<method>`. */
const calls: string[] = [];
vi.mock('@multiwa/database', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_, model) =>
        new Proxy(
          {},
          {
            get: (__, method) => async () => {
              calls.push(`${String(model)}.${String(method)}`);
              return method === 'deleteMany' ? { count: 0 } : {};
            },
          },
        ),
    },
  ),
}));

import { GdprController } from './gdpr.controller';

describe('GdprController.deleteAccount', () => {
  const auth = { confirmPassword: vi.fn() };
  const audit = { log: vi.fn(async () => calls.push('audit.log')) };
  const controller = () => new GdprController(auth as any, audit as any);
  const req = (role: string) => ({ user: { id: 'u2', role, organizationId: 'org-1' }, headers: {} });

  beforeEach(() => {
    calls.length = 0;
    auth.confirmPassword.mockReset().mockResolvedValue(undefined);
    audit.log.mockClear();
  });

  it('refuses an owner before deleting anything, and names the route that deletes an owner', async () => {
    const refused = controller().deleteAccount(req('owner'), { password: 'pw' });
    await expect(refused).rejects.toThrow(ForbiddenException);
    await expect(refused).rejects.toThrow('DELETE /auth/account');
    expect(calls).toEqual([]);
  });

  it('asks for the password again: a wrong one erases and records nothing', async () => {
    auth.confirmPassword.mockRejectedValue(new BadRequestException('Password is incorrect'));
    await expect(controller().deleteAccount(req('member'), { password: 'a-guess' })).rejects.toThrow(BadRequestException);
    expect(auth.confirmPassword).toHaveBeenCalledWith('u2', 'a-guess');
    expect(calls).toEqual([]);
  });

  it.each(['admin', 'member', 'viewer'])('erases an account (%s), records it first, and keeps the audit log', async (role) => {
    await expect(controller().deleteAccount(req(role), { password: 'pw' })).resolves.toBeDefined();
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auth.account_delete', userId: 'u2', organizationId: 'org-1', resourceType: 'user', resourceId: 'u2', metadata: { role } }),
    );
    expect(calls[0]).toBe('audit.log');
    expect(calls[calls.length - 1]).toBe('user.delete');
    expect(calls).not.toContain('auditLog.deleteMany');
  });

  // Every deleteMany filters by { userId }: with none, Prisma would drop the filter and erase every user's rows.
  it('erases nothing without a user id', async () => {
    await expect(controller().deleteAccount({ user: {}, headers: {} }, { password: 'pw' })).rejects.toThrow(UnauthorizedException);
    expect(auth.confirmPassword).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('answers with what it erased', async () => {
    expect(await controller().deleteAccount(req('member'), { password: 'pw' })).toMatchObject({
      success: true,
      deletionSummary: { pushSubscriptions: 0, notifications: 0, sessions: 0, apiKeys: 0, userRoles: 0, user: 1 },
    });
    expect(calls).toEqual([
      'audit.log',
      'pushSubscription.deleteMany',
      'notification.deleteMany',
      'session.deleteMany',
      'apiKey.deleteMany',
      'userRole.deleteMany',
      'user.delete',
    ]);
  });

  it('erases nothing when the erasure cannot be recorded', async () => {
    audit.log.mockRejectedValueOnce(new Error('db down'));
    await expect(controller().deleteAccount(req('member'), { password: 'pw' })).rejects.toThrow('db down');
    expect(calls).toEqual([]);
  });
});
