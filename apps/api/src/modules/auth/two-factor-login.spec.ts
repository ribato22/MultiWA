// Signing in with 2FA. A code alone signs no one in: it must come with the token the password step gave, which only
// this server signs, lasts 5 minutes, allows 5 wrong codes and is spent by the right one. Turning 2FA off and new
// backup codes ask for the password. Wrong passwords and wrong codes are capped per account too, from any address.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import * as bcrypt from 'bcrypt';

vi.mock('@multiwa/database', () => ({
  prisma: { user: { findUnique: vi.fn(), update: vi.fn() }, refreshToken: { create: vi.fn() } },
}));
vi.mock('./server-owner', () => ({ isServerOwner: vi.fn().mockResolvedValue(false), assertServerOwnerMayLeave: vi.fn() }));

import { prisma } from '@multiwa/database';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { Verify2FADto } from './dto';
import { FailedSignIns, KnownAddresses } from './failed-sign-ins';

const SECRETS: Record<string, string> = { JWT_SECRET: 'test-access-secret', JWT_REFRESH_SECRET: 'test-refresh-secret' };
const config = { get: (key: string, def?: unknown) => SECRETS[key] ?? def };
const jwt = new JwtService({ secret: SECRETS.JWT_SECRET, signOptions: { expiresIn: '7d' } });
const twoFactor = { verifyTwoFactor: vi.fn(), disableTwoFactor: vi.fn(), regenerateBackupCodes: vi.fn() };
const auth = new AuthService(jwt, twoFactor as any, { createSession: vi.fn() } as any, config as any, {} as any);
const USER = { id: 'user-1', email: 'ada@example.com', name: 'Ada', role: 'owner', organizationId: 'org-1', twoFactorEnabled: true };
let passwordHash: string;

/** The password step, right: its answer's token. */
async function passwordStep(): Promise<string> {
  vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ ...USER, passwordHash } as any);
  const answer = await auth.login({ email: USER.email, password: 'the right password' });
  expect(answer).toEqual({ requires2FA: true, twoFactorToken: expect.any(String) });
  return (answer as { twoFactorToken: string }).twoFactorToken;
}

beforeAll(async () => {
  passwordHash = await bcrypt.hash('the right password', 4);
});
beforeEach(() => {
  vi.mocked(prisma.user.findUnique).mockReset().mockResolvedValue({ ...USER, passwordHash } as any);
  vi.mocked(prisma.user.update).mockReset().mockResolvedValue({} as any);
  vi.mocked(prisma.refreshToken.create).mockReset().mockResolvedValue({} as any);
  twoFactor.verifyTwoFactor.mockReset();
  twoFactor.disableTwoFactor.mockReset();
  twoFactor.regenerateBackupCodes.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('signing in with 2FA', () => {
  it('the password step answers with a token that is neither an access nor a refresh token', async () => {
    const token = await passwordStep();
    expect(() => jwt.verify(token)).toThrow();
    expect(() => jwt.verify(token, { secret: SECRETS.JWT_REFRESH_SECRET })).toThrow();
  });

  it('the right code with that token signs in, once', async () => {
    const token = await passwordStep();
    twoFactor.verifyTwoFactor.mockResolvedValue(true);
    const signedIn = await auth.loginWith2FA(token, '123456');
    expect(jwt.verify(signedIn.accessToken).sub).toBe('user-1');
    expect(twoFactor.verifyTwoFactor).toHaveBeenCalledWith('user-1', '123456');
    await expect(auth.loginWith2FA(token, '123456')).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/^Sign-in expired/) });
  });

  it('a user id, an access token or a token the server did not sign, signs no one in', async () => {
    twoFactor.verifyTwoFactor.mockResolvedValue(true);
    const access = jwt.sign({ sub: 'user-1', email: USER.email, role: 'owner' });
    const ownTyp = jwt.sign({ sub: 'user-1', typ: '2fa' }, { jwtid: 'x' }); // the access key, not the 2FA one
    for (const forged of ['user-1', access, ownTyp]) {
      await expect(auth.loginWith2FA(forged, '123456')).rejects.toMatchObject({ status: 401 });
    }
    expect(twoFactor.verifyTwoFactor).not.toHaveBeenCalled();
  });

  it('the token lasts 5 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const token = await passwordStep();
    twoFactor.verifyTwoFactor.mockResolvedValue(true);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
    await expect(auth.loginWith2FA(token, '123456')).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/^Sign-in expired/) });
    expect(twoFactor.verifyTwoFactor).not.toHaveBeenCalled();
  });

  it('five wrong codes use the token up, the right code after them too; the password again gives a new one', async () => {
    const token = await passwordStep();
    twoFactor.verifyTwoFactor.mockResolvedValue(false);
    for (let i = 0; i < 5; i++) {
      await expect(auth.loginWith2FA(token, '000000')).rejects.toMatchObject({ status: 401, message: 'Invalid two-factor authentication code' });
    }
    twoFactor.verifyTwoFactor.mockResolvedValue(true);
    await expect(auth.loginWith2FA(token, '123456')).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/^Sign-in expired/) });
    expect(twoFactor.verifyTwoFactor).toHaveBeenCalledTimes(5);
    await expect(auth.loginWith2FA(await passwordStep(), '123456')).resolves.toHaveProperty('accessToken');
  });

  it('tries sent at once count too: ten check five codes, and two right ones sign in once', async () => {
    const token = await passwordStep();
    twoFactor.verifyTwoFactor.mockImplementation(async (_id: string, code: string) => { await new Promise((r) => setTimeout(r, 5)); return code === '123456'; });
    const guesses = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => auth.loginWith2FA(token, String(i).padStart(6, '0'))));
    expect(guesses.every((g) => g.status === 'rejected')).toBe(true);
    expect(twoFactor.verifyTwoFactor).toHaveBeenCalledTimes(5);

    twoFactor.verifyTwoFactor.mockClear();
    const fresh = await passwordStep();
    const both = await Promise.allSettled([auth.loginWith2FA(fresh, '123456'), auth.loginWith2FA(fresh, '123456')]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('ten wrong codes for one user, over any number of sign-ins, stop its codes for 15 minutes; then the right one works', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const EVE = { ...USER, id: 'user-2', email: 'eve@example.com' };
    const step = async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ ...EVE, passwordHash } as any);
      return ((await auth.login({ email: EVE.email, password: 'the right password' })) as { twoFactorToken: string }).twoFactorToken;
    };
    twoFactor.verifyTwoFactor.mockResolvedValue(false);
    for (let i = 0; i < 2; i++) {
      const token = await step();
      for (let j = 0; j < 5; j++) await expect(auth.loginWith2FA(token, '000000')).rejects.toMatchObject({ status: 401 });
    }
    twoFactor.verifyTwoFactor.mockResolvedValue(true);
    await expect(auth.loginWith2FA(await step(), '123456')).rejects.toMatchObject({ status: 429, response: { error: 'TOO_MANY_FAILED_SIGN_INS' } });
    expect(twoFactor.verifyTwoFactor).toHaveBeenCalledTimes(10);

    vi.setSystemTime(Date.now() + 15 * 60_000);
    await expect(auth.loginWith2FA(await step(), '123456')).resolves.toHaveProperty('accessToken');
  });

  it('the API takes the token, not a user id', async () => {
    const errors = (body: object) => validate(plainToInstance(Verify2FADto, body)).then((e) => e.map((x) => x.property));
    expect(await errors({ userId: 'user-1', token: '123456' })).toEqual(['twoFactorToken']);
    expect(await errors({ twoFactorToken: 'pending', token: '123456' })).toEqual([]);
  });
});

describe('wrong passwords', () => {
  const email = 'target@example.com';
  const TARGET = { ...USER, id: 'user-3', email, twoFactorEnabled: false };

  it('twenty for one email from one address stop that address for 15 minutes, the right password too, and no other', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ ...TARGET, passwordHash } as any);
    for (let i = 0; i < 20; i++) await expect(auth.login({ email, password: `guess ${i}` }, '203.0.113.9')).rejects.toMatchObject({ status: 401 });
    await expect(auth.login({ email, password: 'the right password' }, '203.0.113.9')).rejects.toMatchObject({ status: 429 });
    await expect(auth.login({ email, password: 'the right password' }, '198.51.100.7')).resolves.toHaveProperty('accessToken');

    vi.setSystemTime(Date.now() + 15 * 60_000);
    await expect(auth.login({ email, password: 'the right password' }, '203.0.113.9')).resolves.toHaveProperty('accessToken');
  });

  it('a hundred in an hour from addresses new to the account stop every new address, never one it signed in from', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const crowd = 'crowd@example.com';
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ ...TARGET, email: crowd, passwordHash } as any);
    // The owner's usual address; as a new address then, its sign-in counted as the first of the hundred.
    await expect(auth.login({ email: crowd, password: 'the right password' }, '192.0.2.1')).resolves.toHaveProperty('accessToken');
    for (let i = 0; i < 99; i++) {
      await expect(auth.login({ email: crowd, password: 'a guess' }, `203.0.113.${i % 50}`)).rejects.toMatchObject({ status: 401 });
    }
    await expect(auth.login({ email: crowd, password: 'the right password' }, '198.51.100.7')).rejects.toMatchObject({
      status: 429, response: { error: 'TOO_MANY_FAILED_SIGN_INS' },
    });
    await expect(auth.login({ email: crowd, password: 'the right password' }, '192.0.2.1')).resolves.toHaveProperty('accessToken');

    vi.setSystemTime(Date.now() + 60 * 60_000);
    await expect(auth.login({ email: crowd, password: 'the right password' }, '198.51.100.7')).resolves.toHaveProperty('accessToken');
  });

  it('the right password clears them, and other emails are not affected', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ ...TARGET, email: 'other@example.com', passwordHash } as any);
    for (let i = 0; i < 19; i++) await expect(auth.login({ email: 'other@example.com', password: 'a guess' })).rejects.toMatchObject({ status: 401 });
    await expect(auth.login({ email: 'other@example.com', password: 'the right password' })).resolves.toHaveProperty('accessToken');
    for (let i = 0; i < 19; i++) await expect(auth.login({ email: 'other@example.com', password: 'a guess' })).rejects.toMatchObject({ status: 401 });
    await expect(auth.login({ email: 'other@example.com', password: 'the right password' })).resolves.toHaveProperty('accessToken');
  });

  it('an account keeps the last 5 addresses it signed in from', () => {
    const known = new KnownAddresses();
    for (let i = 1; i <= 6; i++) known.add('a@example.com', `192.0.2.${i}`);
    expect(known.has('a@example.com', '192.0.2.1')).toBe(false);
    expect(known.has('a@example.com', '192.0.2.2')).toBe(true);
    expect(known.has('a@example.com', '192.0.2.6')).toBe(true);
    expect(known.has('b@example.com', '192.0.2.6')).toBe(false);
  });

  it('forget the oldest of the 10,000 emails they keep, so made-up emails cannot fill memory', () => {
    const limit = new FailedSignIns(1);
    limit.attempt('first@example.com');
    expect(() => limit.attempt('first@example.com')).toThrow();
    for (let i = 0; i < 10_000; i++) limit.attempt(`made-up-${i}@example.com`);
    expect(() => limit.attempt('first@example.com')).not.toThrow();
  });
});

describe('turning 2FA off and new backup codes', () => {
  const controller = new AuthController(auth, twoFactor as any, {} as any, {} as any);
  const req = { user: { id: 'user-1' } };

  it('a wrong password changes nothing', async () => {
    await expect(controller.disable2FA(req, { password: 'a guess' })).rejects.toThrow(BadRequestException);
    await expect(controller.regenerateBackupCodes(req, { password: 'a guess' })).rejects.toThrow(BadRequestException);
    expect(twoFactor.disableTwoFactor).not.toHaveBeenCalled();
    expect(twoFactor.regenerateBackupCodes).not.toHaveBeenCalled();
  });

  it('the right password does them', async () => {
    twoFactor.regenerateBackupCodes.mockResolvedValue({ backupCodes: ['AAAA1111'] });
    await expect(controller.regenerateBackupCodes(req, { password: 'the right password' })).resolves.toEqual({ backupCodes: ['AAAA1111'] });
    await expect(controller.disable2FA(req, { password: 'the right password' })).resolves.toMatchObject({ success: true });
    expect(twoFactor.disableTwoFactor).toHaveBeenCalledWith('user-1');
  });
});
