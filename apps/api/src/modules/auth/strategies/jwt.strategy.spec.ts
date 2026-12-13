// JwtStrategy: the user a signed-in request carries never holds the organization's customer lookup secret, and a token
// the guard verified still needs an active user and a live session.
import { describe, it, expect, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: { user: { findUnique: vi.fn() } } }));

import { prisma } from '@multiwa/database';
import { JwtStrategy } from './jwt.strategy';

const config = { getOrThrow: () => 'test-jwt-secret' } as any;
const sessions = { validateAndTouch: vi.fn().mockResolvedValue(true) } as any;

describe('JwtStrategy', () => {
  it("does not carry the organization's customer lookup secret", async () => {
    (prisma as any).user.findUnique.mockResolvedValue({
      id: 'u1', email: 'viewer@example.com', name: 'Vera', role: 'viewer', organizationId: 'o1', isActive: true,
      organization: { id: 'o1', settings: { theme: 'dark', customers: { idLabel: 'ID Pelanggan', lookupSecretEnc: 'iv:tag:data' } } },
    });
    const user = await new JwtStrategy(config, sessions).validate({ headers: { authorization: 'Bearer t' } }, { sub: 'u1' } as any);
    expect(JSON.stringify(user)).not.toContain('lookupSecretEnc');
    expect(user.organization.settings).toEqual({ theme: 'dark', customers: { idLabel: 'ID Pelanggan' } });
  });

  it('checks the session of the token the guard took, its scheme in any case', async () => {
    (prisma as any).user.findUnique.mockReset().mockResolvedValue({ id: 'u1', isActive: true, organization: { id: 'o1' } });
    await new JwtStrategy(config, sessions).validate({ headers: { authorization: 'bearer t2' } }, { sub: 'u1' } as any);
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' }, include: { organization: true } });
    expect(sessions.validateAndTouch).toHaveBeenCalledWith('t2');
  });

  it.each([
    ['a user that is gone', null, 'Bearer t', true],
    ['a deactivated user', { id: 'u1', isActive: false, organization: { id: 'o1' } }, 'Bearer t', true],
    ['a session signed out or revoked', { id: 'u1', isActive: true, organization: { id: 'o1' } }, 'Bearer t', false],
    ['a request without a bearer token', { id: 'u1', isActive: true, organization: { id: 'o1' } }, 'Basic dXNlcjpwdw==', true],
  ])('refuses %s', async (_case, found, authorization, live) => {
    (prisma as any).user.findUnique.mockReset().mockResolvedValue(found);
    const session = { validateAndTouch: vi.fn().mockResolvedValue(live) } as any;
    const signedIn = new JwtStrategy(config, session).validate({ headers: { authorization } }, { sub: 'u1' } as any);
    await expect(signedIn).rejects.toThrow(UnauthorizedException);
  });
});
