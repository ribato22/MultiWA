// AuthService Unit Tests
// Tests core authentication logic with mocked dependencies

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UnauthorizedException, ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { createHash, pbkdf2Sync } from 'node:crypto';

// Real bcrypt at its lowest cost, whatever cost is asked: a sign-up took a real cost-12 hash and timed out under load.
// The cost the service asks for is checked in changePassword below.
vi.mock('bcrypt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('bcrypt')>();
  return {
    ...actual,
    hash: vi.fn((data: string, rounds: number) => actual.hash(data, Math.min(rounds, 4))),
    // The cost-12 hash a sign-in with an unknown email is checked against: false at once, not after a real compare.
    compare: vi.fn((data: string, hash: string) => (hash.startsWith('$2b$12$') ? Promise.resolve(false) : actual.compare(data, hash))),
  };
});

// Mock Prisma — factory creates fresh mock functions
vi.mock('@multiwa/database', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    organization: {
      create: vi.fn(),
      delete: vi.fn(),
    },
    workspace: {
      create: vi.fn(),
    },
    account: {
      create: vi.fn(),
    },
    refreshToken: {
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
  },
}));

vi.mock('./server-owner', () => ({
  isServerOwner: vi.fn().mockResolvedValue(false),
  assertServerOwnerMayLeave: vi.fn().mockResolvedValue(undefined),
}));

import { prisma } from '@multiwa/database';
import { assertServerOwnerMayLeave, isServerOwner } from './server-owner';
import { AuthService } from './auth.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateMeDto } from './dto';

describe('AuthService', () => {
  let authService: AuthService;
  const mockJwtService = {
    sign: vi.fn().mockReturnValue('mock-token'),
    verify: vi.fn(),
    decode: vi.fn(),
  };
  const mockTwoFactorService = {
    verifyTwoFactor: vi.fn(),
  };
  const mockSessionsService = {
    createSession: vi.fn(),
    removeSessionByToken: vi.fn(),
    revokeAllSessions: vi.fn(),
  };
  const mockProfilesService = { removeAllOf: vi.fn() };
  let allowRegistration: string | undefined;
  const mockConfigService = {
    // refresh-token secret + ttl (defaults mirror ConfigService.get(key, default))
    get: vi.fn((key: string, def?: unknown) => {
      if (key === 'JWT_SECRET') return 'test-access-secret';
      if (key === 'JWT_REFRESH_SECRET') return 'test-refresh-secret';
      if (key === 'ALLOW_REGISTRATION') return allowRegistration;
      return def;
    }),
  };

  beforeEach(() => {
    // Reset all mocks — clears call history AND resets implementations
    vi.mocked(prisma.user.findUnique).mockReset();
    vi.mocked(prisma.user.create).mockReset();
    vi.mocked(prisma.user.update).mockReset();
    vi.mocked(prisma.user.delete).mockReset();
    vi.mocked(prisma.user.count).mockReset().mockResolvedValue(0 as any);
    vi.mocked(prisma.organization.create).mockReset();
    vi.mocked(prisma.organization.delete).mockReset();
    vi.mocked(prisma.workspace.create).mockReset();
    vi.mocked(prisma.account.create).mockReset();
    vi.mocked(prisma.refreshToken.create).mockReset().mockResolvedValue({} as any);
    vi.mocked(prisma.refreshToken.findUnique).mockReset();
    vi.mocked(prisma.refreshToken.update).mockReset().mockResolvedValue({} as any);
    vi.mocked(prisma.refreshToken.updateMany).mockReset().mockResolvedValue({ count: 0 } as any);
    // A transaction's callback runs on the mocked client.
    vi.mocked(prisma.$transaction as any).mockReset().mockImplementation((fn: (tx: typeof prisma) => unknown) => fn(prisma));
    vi.mocked(prisma.$executeRaw).mockReset().mockResolvedValue(1);
    vi.mocked(prisma.$queryRaw).mockReset();
    vi.mocked(bcrypt.hash).mockClear();

    mockJwtService.sign.mockReset().mockReturnValue('mock-token');
    mockJwtService.verify.mockReset();
    mockJwtService.decode.mockReset();
    mockSessionsService.createSession.mockReset();
    mockSessionsService.removeSessionByToken.mockReset();
    mockTwoFactorService.verifyTwoFactor.mockReset();

    mockConfigService.get.mockClear();
    allowRegistration = undefined;
    // Calls only: the factory's default answers stay.
    vi.mocked(isServerOwner).mockClear();
    vi.mocked(assertServerOwnerMayLeave).mockClear();

    mockProfilesService.removeAllOf.mockReset();
    authService = new AuthService(
      mockJwtService as any,
      mockTwoFactorService as any,
      mockSessionsService as any,
      mockConfigService as any,
      mockProfilesService as any,
    );
  });

  // ──────────── register ────────────
  describe('register', () => {
    it('should throw ConflictException if email already exists', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'existing' } as any);

      await expect(
        authService.register({
          email: 'test@test.com',
          password: 'password123',
          name: 'Test',
          organizationName: 'TestOrg',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should create organization, workspace, and user on successful registration', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.organization.create).mockResolvedValueOnce({ id: 'org-1' } as any);
      vi.mocked(prisma.workspace.create).mockResolvedValueOnce({ id: 'ws-1' } as any);
      vi.mocked(prisma.user.create).mockResolvedValueOnce({
        id: 'user-1',
        email: 'test@test.com',
        name: 'Test',
        role: 'owner',
        organizationId: 'org-1',
      } as any);

      const result = await authService.register({
        email: 'test@test.com',
        password: 'password123',
        name: 'Test',
        organizationName: 'TestOrg',
      });

      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(result).toHaveProperty('user');
      expect(prisma.organization.create).toHaveBeenCalledOnce();
      expect(prisma.workspace.create).toHaveBeenCalledOnce();
      expect(prisma.user.create).toHaveBeenCalledOnce();
      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it("gives the new organization the browser's time zone, and the default for one this server does not know", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.organization.create).mockResolvedValue({ id: 'org-1' } as any);
      vi.mocked(prisma.workspace.create).mockResolvedValue({ id: 'ws-1' } as any);
      vi.mocked(prisma.user.create).mockResolvedValue({ id: 'u1', email: 'tz@test.com', name: 'Tz', role: 'owner', organizationId: 'org-1' } as any);
      const dto = { email: 'tz@test.com', password: 'password123', name: 'Tz', organizationName: 'TzOrg' };
      const zoneWritten = () => (vi.mocked(prisma.organization.create).mock.lastCall![0] as any).data.timezone;

      await authService.register({ ...dto, timezone: 'America/New_York' });
      expect(zoneWritten()).toBe('America/New_York');
      for (const timezone of ['Etc/Unknown', '', undefined]) {
        await authService.register({ ...dto, timezone });
        expect(zoneWritten()).toBeUndefined(); // the column's default, Asia/Jakarta
      }
    });

    it('takes the registration lock, then checks the gate again under it: of two first sign-ups, the later finds the owner', async () => {
      vi.mocked(prisma.user.count).mockResolvedValueOnce(0 as any).mockResolvedValueOnce(1 as any);
      await expect(
        authService.register({ email: 'second@test.com', password: 'password123', name: 'Second', organizationName: 'SecondOrg' }),
      ).rejects.toThrow(ForbiddenException);
      const lock = vi.mocked(prisma.$executeRaw).mock;
      expect((lock.calls[0][0] as unknown as string[]).join('?')).toBe('SELECT pg_advisory_xact_lock(?)');
      expect(lock.invocationCallOrder[0]).toBeLessThan(vi.mocked(prisma.user.count).mock.invocationCallOrder[1]);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.organization.create).not.toHaveBeenCalled();
    });

    it('answers 409 when a member was added with the email meanwhile, and lets any other failure through', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.organization.create).mockResolvedValue({ id: 'org-1' } as any);
      vi.mocked(prisma.workspace.create).mockResolvedValue({ id: 'ws-1' } as any);
      const dto = { email: 'taken@test.com', password: 'password123', name: 'Taken', organizationName: 'TakenOrg' };

      vi.mocked(prisma.user.create).mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
      const taken = authService.register(dto);
      await expect(taken).rejects.toThrow(ConflictException);
      await expect(taken).rejects.toThrow('Email already registered');

      vi.mocked(prisma.user.create).mockRejectedValueOnce(new Error('connection lost'));
      await expect(authService.register(dto)).rejects.toThrow('connection lost');
    });

    it('refuses a registration once the server has its owner, unless ALLOW_REGISTRATION=true', async () => {
      vi.mocked(prisma.user.count).mockResolvedValue(1 as any);
      await expect(
        authService.register({ email: 'late@test.com', password: 'password123', name: 'Late', organizationName: 'LateOrg' }),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.organization.create).not.toHaveBeenCalled();
      expect(prisma.user.findUnique).not.toHaveBeenCalled(); // a closed registration tells nothing about who exists
      expect(prisma.$transaction).not.toHaveBeenCalled(); // nor waits for the lock
    });

    it('opens registration for the first user', async () => {
      await expect(authService.registrationOpen()).resolves.toBe(true); // count 0
    });

    // One user: the owner alone, as on every server just set up.
    describe('once the server has its owner', () => {
      beforeEach(() => vi.mocked(prisma.user.count).mockResolvedValue(1 as any));

      // Exactly 'true': .env.example sets 'false', which a truthy parse would open.
      it.each([undefined, 'false', 'TRUE', '1', ' true'])('keeps registration closed with ALLOW_REGISTRATION=%j', async (value) => {
        allowRegistration = value;
        await expect(authService.registrationOpen()).resolves.toBe(false);
      });

      it('opens registration with ALLOW_REGISTRATION=true', async () => {
        allowRegistration = 'true';
        await expect(authService.registrationOpen()).resolves.toBe(true);
      });
    });

    it("the sign-in answer's user says whether they are the server's owner", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.organization.create).mockResolvedValueOnce({ id: 'org-1' } as any);
      vi.mocked(prisma.workspace.create).mockResolvedValueOnce({ id: 'ws-1' } as any);
      vi.mocked(prisma.user.create).mockResolvedValueOnce({ id: 'u1', email: 'first@test.com', name: 'First', role: 'owner', organizationId: 'org-1' } as any);
      vi.mocked(isServerOwner).mockResolvedValueOnce(true);
      const result = await authService.register({ email: 'first@test.com', password: 'password123', name: 'First', organizationName: 'FirstOrg' });
      expect(result.user).toMatchObject({ id: 'u1', role: 'owner', isServerOwner: true });
    });
  });

  // ──────────── login ────────────
  describe('login', () => {
    it('should throw UnauthorizedException for wrong email', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);

      await expect(
        authService.login({ email: 'wrong@test.com', password: 'password123' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('checks the password of an unknown email at the cost of a real one, so its answer is no quicker', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      vi.mocked(bcrypt.compare).mockClear();

      await expect(authService.login({ email: 'nobody@test.com', password: 'password123' })).rejects.toThrow('Invalid credentials');

      expect(bcrypt.compare).toHaveBeenCalledTimes(1);
      const [password, hash] = vi.mocked(bcrypt.compare).mock.calls[0] as unknown as [string, string];
      expect(password).toBe('password123');
      expect(bcrypt.getRounds(hash)).toBe(12); // hashPassword's cost
    });

    it('should throw UnauthorizedException for wrong password', async () => {
      const hash = await bcrypt.hash('password123', 10);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        email: 'test@test.com',
        passwordHash: hash,
        twoFactorEnabled: false,
        organization: { id: 'org-1' },
      } as any);

      await expect(
        authService.login({ email: 'test@test.com', password: 'wrongpassword' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should return requires2FA when 2FA is enabled', async () => {
      const hash = await bcrypt.hash('password123', 10);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        email: 'test@test.com',
        passwordHash: hash,
        twoFactorEnabled: true,
        organization: { id: 'org-1' },
      } as any);

      const result = await authService.login({ email: 'test@test.com', password: 'password123' });

      expect(result).toEqual({ requires2FA: true, twoFactorToken: 'mock-token' }); // no user id: two-factor-login.spec.ts
    });

    it('should return tokens on successful login', async () => {
      const hash = await bcrypt.hash('password123', 10);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        email: 'test@test.com',
        name: 'Test',
        role: 'owner',
        organizationId: 'org-1',
        passwordHash: hash,
        twoFactorEnabled: false,
        organization: { id: 'org-1', name: 'TestOrg' },
      } as any);
      vi.mocked(prisma.user.update).mockResolvedValueOnce({} as any);

      const result = await authService.login({ email: 'test@test.com', password: 'password123' });

      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(mockSessionsService.createSession).toHaveBeenCalledOnce();
    });
  });

  // ──────────── changePassword ────────────
  describe('changePassword', () => {
    it('should throw BadRequestException for wrong current password', async () => {
      const hash = await bcrypt.hash('oldpassword', 10);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        passwordHash: hash,
      } as any);

      await expect(
        authService.changePassword('user-1', 'wrongpassword', 'newpassword123'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException for short new password', async () => {
      const hash = await bcrypt.hash('oldpassword', 10);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        passwordHash: hash,
      } as any);

      await expect(
        authService.changePassword('user-1', 'oldpassword', 'short'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should successfully change password', async () => {
      const hash = await bcrypt.hash('oldpassword', 10);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        passwordHash: hash,
      } as any);
      vi.mocked(prisma.user.update).mockResolvedValueOnce({} as any);

      const result = await authService.changePassword('user-1', 'oldpassword', 'newpassword123');

      expect(result).toEqual({ success: true });
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-1' },
          data: expect.objectContaining({ passwordHash: expect.any(String) }),
        }),
      );
      expect(bcrypt.hash).toHaveBeenCalledWith('newpassword123', 12);
    });

    it('401 for a user that is gone', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      await expect(authService.changePassword('u9', 'oldpassword', 'newpassword123')).rejects.toThrow(UnauthorizedException);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });
  });

  // ──────────── getProfile ────────────
  describe('updateMe', () => {
    it("saves the user's own name, trimmed, and answers as GET /auth/me does", async () => {
      vi.mocked(prisma.user.updateMany).mockResolvedValueOnce({ count: 1 });
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'user-1', name: 'Budi Santoso', passwordHash: 'h', organization: { id: 'org-1' } } as any);

      const me = await authService.updateMe('user-1', { name: '  Budi Santoso ' });

      expect(prisma.user.updateMany).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { name: 'Budi Santoso' } });
      expect(me).toMatchObject({ id: 'user-1', name: 'Budi Santoso' });
      expect(me).not.toHaveProperty('passwordHash');
    });

    it('401 for a user deleted since they signed in', async () => {
      vi.mocked(prisma.user.updateMany).mockResolvedValueOnce({ count: 0 });
      await expect(authService.updateMe('gone', { name: 'Ana' })).rejects.toThrow(UnauthorizedException);
    });

    it('takes a name of 1 to 100 characters, and refuses an empty or blank one', async () => {
      const errors = async (name: unknown) => (await validate(plainToInstance(UpdateMeDto, { name }))).map((e) => e.property);
      expect(await errors('Ana')).toEqual([]);
      expect(await errors('x'.repeat(100))).toEqual([]);
      for (const bad of ['', '   ', 'x'.repeat(101), 42, undefined]) expect(await errors(bad)).toEqual(['name']);
    });
  });

  describe('getProfile', () => {
    it('should throw if user not found', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);

      await expect(authService.getProfile('nonexistent')).rejects.toThrow(UnauthorizedException);
    });

    it('should return profile without sensitive fields', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'user-1',
        email: 'test@test.com',
        name: 'Test',
        passwordHash: 'secret',
        twoFactorSecret: 'secret',
        twoFactorEnabled: false,
        backupCodes: [],
        organization: { id: 'org-1' },
      } as any);

      const profile = await authService.getProfile('user-1');

      expect(profile).not.toHaveProperty('passwordHash');
      expect(profile).not.toHaveProperty('twoFactorSecret');
      expect(profile).toHaveProperty('email', 'test@test.com');
    });

    it('counts the backup codes left while 2FA is on, never the codes themselves', async () => {
      const user = { id: 'u1', passwordHash: 'h', twoFactorSecret: 's', organization: { id: 'org-1' } };
      vi.mocked(prisma.user.findUnique)
        .mockResolvedValueOnce({ ...user, twoFactorEnabled: true, backupCodes: ['a', 'b', 'c'] } as any)
        .mockResolvedValueOnce({ ...user, twoFactorEnabled: true, backupCodes: null } as any)
        .mockResolvedValueOnce({ ...user, twoFactorEnabled: false, backupCodes: ['a'] } as any);
      const on = await authService.getProfile('u1');
      expect(on.backupCodesRemaining).toBe(3);
      expect(on).not.toHaveProperty('backupCodes');
      expect((await authService.getProfile('u1')).backupCodesRemaining).toBe(0);
      expect((await authService.getProfile('u1')).backupCodesRemaining).toBe(0);
    });

    it("getProfile says whether the caller is the server's owner, for the dashboard's server settings", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'u1', role: 'owner', organizationId: 'org-1', passwordHash: 'h', twoFactorSecret: null, backupCodes: [], twoFactorEnabled: false, organization: { id: 'org-1' } } as any);
      vi.mocked(isServerOwner).mockResolvedValueOnce(true);
      const me = await authService.getProfile('u1');
      expect(me).toMatchObject({ id: 'u1', isServerOwner: true });
      expect(me).not.toHaveProperty('passwordHash');
      expect(isServerOwner).toHaveBeenCalledWith(expect.objectContaining({ role: 'owner', organizationId: 'org-1' }));
    });

    it("never carries the customer lookup's encrypted secret, and keeps the organization's other settings", async () => {
      const customers = { idLabel: 'ID Pelanggan', lookupUrl: 'https://crm.example.com/lookup', timeoutMs: 3000 };
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
        id: 'u1', role: 'viewer', organizationId: 'org-1', passwordHash: 'h', twoFactorSecret: null, backupCodes: [], twoFactorEnabled: false,
        organization: { id: 'org-1', name: 'Org', settings: { theme: 'dark', customers: { ...customers, lookupSecretEnc: 'aa:bb:cc' } } },
      } as any);
      const me = await authService.getProfile('u1');
      expect(JSON.stringify(me)).not.toContain('lookupSecretEnc');
      expect(JSON.stringify(me)).not.toContain('aa:bb:cc');
      expect(me.organization).toEqual({ id: 'org-1', name: 'Org', settings: { theme: 'dark', customers } });
    });
  });

  // ──────────── deleteAccount ────────────
  describe('deleteAccount', () => {
    it("refuses the server's owner while other organizations use the server, and deletes nothing", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'u1', role: 'owner', organizationId: 'org-1', passwordHash: await bcrypt.hash('pw', 4) } as any);
      vi.mocked(assertServerOwnerMayLeave).mockRejectedValueOnce(new ForbiddenException("The server's owner cannot delete their account while other organizations use this server"));
      await expect(authService.deleteAccount('u1', 'pw')).rejects.toThrow(ForbiddenException);
      expect(prisma.organization.delete).not.toHaveBeenCalled();
      expect(mockProfilesService.removeAllOf).not.toHaveBeenCalled();
    });

    it("an owner who may leave deletes their organization, its profiles first as one profile is deleted", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'u1', role: 'owner', organizationId: 'org-1', passwordHash: await bcrypt.hash('pw', 4) } as any);
      vi.mocked(prisma.organization.delete).mockResolvedValueOnce({} as any);
      await expect(authService.deleteAccount('u1', 'pw')).resolves.toEqual({ success: true });
      expect(assertServerOwnerMayLeave).toHaveBeenCalledWith(expect.objectContaining({ role: 'owner', organizationId: 'org-1' }));
      expect(prisma.organization.delete).toHaveBeenCalledWith({ where: { id: 'org-1' } });
      expect(mockProfilesService.removeAllOf).toHaveBeenCalledWith({ organizationId: 'org-1' });
      expect(mockProfilesService.removeAllOf.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(prisma.organization.delete).mock.invocationCallOrder[0]);
    });

    it("deletes a member's own account alone, after their password; 401 for a user that is gone", async () => {
      const member = { id: 'u2', role: 'member', organizationId: 'org-1', passwordHash: await bcrypt.hash('pw', 4) };
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null).mockResolvedValueOnce(member as any).mockResolvedValueOnce(member as any);
      await expect(authService.deleteAccount('u9', 'pw')).rejects.toThrow(UnauthorizedException);
      await expect(authService.deleteAccount('u2', 'wrong')).rejects.toThrow('Password is incorrect');
      expect(prisma.user.delete).not.toHaveBeenCalled();
      await expect(authService.deleteAccount('u2', 'pw')).resolves.toEqual({ success: true });
      expect(prisma.user.delete).toHaveBeenCalledWith({ where: { id: 'u2' } });
      expect(prisma.organization.delete).not.toHaveBeenCalled();
      expect(mockProfilesService.removeAllOf).not.toHaveBeenCalled();
    });
  });

  // ──────────── loginWith2FA ────────────
  describe('loginWith2FA', () => {
    it.each([
      ['no user', { typ: '2fa', jti: 'j-no-user' }],
      ['no id of its own', { typ: '2fa', sub: 'u1' }],
      ['another kind of token', { typ: 'access', sub: 'u1', jti: 'j-access' }],
    ])('a token with %s asks to sign in again, and checks no code', async (_kind, pending) => {
      mockJwtService.verify.mockReturnValueOnce(pending);
      await expect(authService.loginWith2FA('t', '123456')).rejects.toThrow('Sign-in expired: enter your email and password again');
      expect(mockTwoFactorService.verifyTwoFactor).not.toHaveBeenCalled();
    });

    it('a user deleted since the password step is not signed in', async () => {
      mockJwtService.verify.mockReturnValueOnce({ typ: '2fa', sub: 'u-gone', jti: 'j-gone', exp: Math.floor(Date.now() / 1000) + 300 });
      mockTwoFactorService.verifyTwoFactor.mockResolvedValueOnce(true);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      await expect(authService.loginWith2FA('t', '123456')).rejects.toThrow('User not found');
      expect(mockTwoFactorService.verifyTwoFactor).toHaveBeenCalledWith('u-gone', '123456');
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(mockSessionsService.createSession).not.toHaveBeenCalled();
    });
  });

  // ──────────── refreshToken ────────────
  describe('refreshToken', () => {
    const tokenRow = (over: Record<string, unknown> = {}) =>
      ({ id: 'rt-1', family: 'fam-1', userId: 'u1', revokedAt: null, expiresAt: new Date(Date.now() + 60_000), ipAddress: '203.0.113.7', userAgent: 'Firefox', ...over }) as any;
    const familyRevoked = { where: { family: 'fam-1', revokedAt: null }, data: { revokedAt: expect.any(Date) } };
    beforeEach(() => mockJwtService.verify.mockReturnValue({ sub: 'u1' }));

    it('refuses a token the refresh secret did not sign, before reading the store', async () => {
      mockJwtService.verify.mockImplementationOnce(() => {
        throw new Error('invalid signature');
      });
      await expect(authService.refreshToken('forged')).rejects.toThrow('Invalid refresh token');
      expect(mockJwtService.verify).toHaveBeenCalledWith('forged', { secret: 'test-refresh-secret' });
      expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
    });

    it('looks the token up by its SHA-256, and refuses one the store does not know', async () => {
      vi.mocked(prisma.refreshToken.findUnique).mockResolvedValueOnce(null);
      await expect(authService.refreshToken('rt')).rejects.toThrow('Invalid refresh token');
      expect(prisma.refreshToken.findUnique).toHaveBeenCalledWith({ where: { tokenHash: createHash('sha256').update('rt').digest('hex') } });
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    });

    it('a token used before revokes its whole family', async () => {
      vi.mocked(prisma.refreshToken.findUnique).mockResolvedValueOnce(tokenRow({ revokedAt: new Date() }));
      await expect(authService.refreshToken('rt')).rejects.toThrow('Refresh token reuse detected');
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(familyRevoked);
    });

    it('refuses an expired token, and revokes nothing', async () => {
      vi.mocked(prisma.refreshToken.findUnique).mockResolvedValueOnce(tokenRow({ expiresAt: new Date(Date.now() - 1000) }));
      await expect(authService.refreshToken('rt')).rejects.toThrow('Refresh token expired');
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['deleted', null],
      ['deactivated', { id: 'u1', isActive: false }],
    ])('a %s user: revokes the family, and mints nothing', async (_state, user) => {
      vi.mocked(prisma.refreshToken.findUnique).mockResolvedValueOnce(tokenRow());
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(user as any);
      await expect(authService.refreshToken('rt')).rejects.toThrow('Invalid token');
      expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' } });
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(familyRevoked);
      expect(mockJwtService.sign).not.toHaveBeenCalled();
    });

    it.each([
      ['its address and browser', { ipAddress: '203.0.113.7', userAgent: 'Firefox' }, '203.0.113.7', 'Firefox'],
      ['none when it had none', { ipAddress: null, userAgent: null }, undefined, undefined],
    ])('rotates: revokes the token used; the new pair keeps its family, and %s', async (_what, ctx, ip, ua) => {
      vi.mocked(prisma.refreshToken.findUnique).mockResolvedValueOnce(tokenRow(ctx));
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'u1', email: 'ada@example.com', role: 'member', organizationId: 'org-1', isActive: true } as any);
      await expect(authService.refreshToken('rt')).resolves.toMatchObject({ accessToken: 'mock-token', refreshToken: 'mock-token' });
      expect(prisma.refreshToken.update).toHaveBeenCalledWith({ where: { id: 'rt-1' }, data: { revokedAt: expect.any(Date) } });
      expect(prisma.refreshToken.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'u1', family: 'fam-1', ipAddress: ip, userAgent: ua }) });
      expect(mockSessionsService.createSession).toHaveBeenCalledWith('u1', 'mock-token', ip, ua, 'fam-1');
    });
  });

  // ──────────── logout ────────────
  it("logout hands the token to the sessions, which end that device's sign-in (session-revocation.spec.ts)", async () => {
    await authService.logout('at');
    expect(mockSessionsService.removeSessionByToken).toHaveBeenCalledWith('at');
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled(); // the other devices' refresh tokens stay
  });

  // ──────────── preferences ────────────
  describe('preferences', () => {
    it('reads them, {} when none were saved, and 401 for a user that is gone', async () => {
      vi.mocked(prisma.user.findUnique)
        .mockResolvedValueOnce({ preferences: { notifyOnMessage: false } } as any)
        .mockResolvedValueOnce({ preferences: null } as any)
        .mockResolvedValueOnce(null);
      await expect(authService.getPreferences('u1')).resolves.toEqual({ notifyOnMessage: false });
      await expect(authService.getPreferences('u1')).resolves.toEqual({});
      await expect(authService.getPreferences('u9')).rejects.toThrow(UnauthorizedException);
      expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' }, select: { preferences: true } });
    });

    // The merge itself runs in PostgreSQL: app.e2e-spec.ts 'notification preferences'.
    it('merges the keys given into the stored ones in one statement, and 401 for a user that is gone', async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ id: 'u1' }] as any).mockResolvedValueOnce([] as any);
      await expect(authService.updatePreferences('u1', { pushNotifications: false })).resolves.toEqual({ success: true });
      const [sql, ...values] = vi.mocked(prisma.$queryRaw).mock.calls[0] as unknown as [string[], ...unknown[]];
      expect(sql.join('?')).toContain('preferences ELSE \'{}\'::jsonb END) || ?::jsonb');
      expect(values).toEqual(['{"pushNotifications":false}', 'u1']);
      await expect(authService.updatePreferences('u9', { pushNotifications: true })).rejects.toThrow(UnauthorizedException);
    });
  });

  // Hashes this code never wrote (salt:hash, PBKDF2-SHA512, 1000 rounds) still check; a malformed one matches nothing.
  describe('a legacy PBKDF2 password hash', () => {
    const salt = 'a1b2c3d4';
    const hash = pbkdf2Sync('password123', salt, 1000, 64, 'sha512').toString('hex');
    it.each([
      ['takes the right password', `${salt}:${hash}`, 'password123', true],
      ['refuses a wrong one', `${salt}:${hash}`, 'wrongpassword', false],
      ['refuses any without a salt', `:${hash}`, 'password123', false],
      ['refuses any without a hash', `${salt}:`, 'password123', false],
      ['refuses any without the separator', 'password123', 'password123', false],
    ])('%s', async (_case, passwordHash, password, ok) => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ id: 'u1', passwordHash } as any);
      const confirmed = authService.confirmPassword('u1', password);
      if (ok) await expect(confirmed).resolves.toBeUndefined();
      else await expect(confirmed).rejects.toThrow('Password is incorrect');
    });
  });
});
