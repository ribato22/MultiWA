// Two-factor material at rest, and the codes that sign in with it. The TOTP secret is stored sealed under
// ENCRYPTION_KEY and each backup code as an HMAC under a key derived from it, so a copy of the database alone gives
// neither. A backup code signs in once; rows written before this are converted when the API starts. A TOTP code is taken
// from the 30 seconds before or after too, and works once.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateSync } from 'otplib';

type Row = { id: string; email: string; twoFactorEnabled: boolean; twoFactorSecret: string | null; backupCodes: string[] };
const users = new Map<string, Row>();
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

vi.mock('@multiwa/database', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: any) => (users.has(where.id) ? { ...users.get(where.id)! } : null)),
      findMany: vi.fn(async () => [...users.values()].map((u) => ({ ...u }))),
      update: vi.fn(async ({ where, data }: any) => {
        const row = users.get(where.id)!;
        Object.assign(row, data);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = users.get(where.id);
        if (!row) return { count: 0 };
        if ('twoFactorSecret' in where && row.twoFactorSecret !== where.twoFactorSecret) return { count: 0 };
        if (where.backupCodes?.equals && !sameList(row.backupCodes, where.backupCodes.equals)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  },
}));

import { TwoFactorService } from './two-factor.service';

const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OTHER_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const totp = (secret: string) => generateSync({ secret });
/** The code `seconds` from now. */
const codeAt = (secret: string, seconds: number) => generateSync({ secret, epoch: Math.floor(Date.now() / 1000) + seconds });
/** 15 s into a 30 s step, so a step before or after is exactly 30 s away. */
const T0 = Date.UTC(2026, 11, 12, 10, 0, 15);
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

describe('TwoFactorService', () => {
  let service: TwoFactorService;
  const savedKey = process.env.ENCRYPTION_KEY;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = KEY;
    users.clear();
    users.set('u1', { id: 'u1', email: 'owner@example.com', twoFactorEnabled: false, twoFactorSecret: null, backupCodes: [] });
    service = new TwoFactorService();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    process.env.ENCRYPTION_KEY = savedKey;
    vi.useRealTimers();
  });

  /** Turns 2FA on for u1 through the service, as the settings page does, and returns what the user was shown. */
  async function turnOn() {
    const { secret } = await service.setupTwoFactor('u1');
    const { backupCodes } = await service.enableTwoFactor('u1', totp(secret));
    return { secret, backupCodes };
  }

  it('turns 2FA off, with its secret and codes, only while it is on, and for a user that is there', async () => {
    await turnOn();
    await service.disableTwoFactor('u1');
    expect(users.get('u1')).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null, backupCodes: [] });
    await expect(service.disableTwoFactor('u1')).rejects.toMatchObject({ status: 400, message: 'Two-factor authentication is not enabled' });
    await expect(service.disableTwoFactor('u9')).rejects.toMatchObject({ status: 401 });
  });

  it('refuses a setup, an enabling, a sign-in code or new backup codes out of their turn', async () => {
    const refusal = (run: Promise<unknown>) => run.then(() => null, (e) => [e.status, e.message]);
    expect(await refusal(service.enableTwoFactor('u1', '123456'))).toEqual([400, 'Call /auth/2fa/setup first']);
    expect(await refusal(service.verifyTwoFactor('u1', '123456'))).toEqual([400, 'Two-factor authentication is not enabled']);
    expect(await refusal(service.regenerateBackupCodes('u1'))).toEqual([400, 'Two-factor authentication is not enabled']);
    const { secret } = await service.setupTwoFactor('u1');
    expect(await refusal(service.enableTwoFactor('u1', '000000'))).toEqual([400, 'Invalid verification code. Please try again.']);
    await service.enableTwoFactor('u1', totp(secret));
    expect(await refusal(service.setupTwoFactor('u1'))).toEqual([400, 'Two-factor authentication is already enabled']);
    expect(await refusal(service.enableTwoFactor('u1', totp(secret)))).toEqual([400, 'Two-factor authentication is already enabled']);
    for (const run of [service.setupTwoFactor('u9'), service.enableTwoFactor('u9', '1'), service.regenerateBackupCodes('u9')]) {
      expect(await refusal(run)).toEqual([401, 'User not found']);
    }
  });

  it('stores neither the TOTP secret nor the backup codes as the user sees them', async () => {
    const { secret, backupCodes } = await turnOn();
    const row = users.get('u1')!;

    expect(row.twoFactorSecret).not.toContain(secret);
    expect(row.backupCodes).toHaveLength(8);
    for (const code of backupCodes) expect(row.backupCodes.join(' ')).not.toContain(code);
  });

  it('signs in with a code from the authenticator app, spaces and all', async () => {
    const { secret } = await turnOn();
    later(30);
    const code = totp(secret);

    expect(await service.verifyTwoFactor('u1', code === '000000' ? '000001' : '000000')).toBe(false);
    expect(await service.verifyTwoFactor('u1', `${code.slice(0, 3)} ${code.slice(3)}`)).toBe(true);
  });

  it('takes a code once: not the one that turned 2FA on, not again, and of two sent at once only one', async () => {
    const { secret } = await turnOn();
    expect(await service.verifyTwoFactor('u1', totp(secret))).toBe(false);

    later(30);
    const code = totp(secret);
    const results = await Promise.all([service.verifyTwoFactor('u1', code), service.verifyTwoFactor('u1', code)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await service.verifyTwoFactor('u1', code)).toBe(false);
  });

  it('takes the code of the 30 seconds before or after, not of a minute away, and none older than the last one', async () => {
    const { secret } = await turnOn();
    later(120);

    expect(await service.verifyTwoFactor('u1', codeAt(secret, -60))).toBe(false);
    expect(await service.verifyTwoFactor('u1', codeAt(secret, 60))).toBe(false);
    expect(await service.verifyTwoFactor('u1', codeAt(secret, -30))).toBe(true); // a phone clock 30 s behind
    expect(await service.verifyTwoFactor('u1', codeAt(secret, 30))).toBe(true); // or ahead
    expect(await service.verifyTwoFactor('u1', codeAt(secret, 0))).toBe(false); // older than the last one used
  });

  it('takes no code while the server clock is back before the last one used', async () => {
    const { secret } = await turnOn();
    later(-90);

    expect(await service.verifyTwoFactor('u1', totp(secret))).toBe(false);
    later(120);
    expect(await service.verifyTwoFactor('u1', totp(secret))).toBe(true);
  });

  it('signs in with a backup code once, in any case', async () => {
    const { backupCodes } = await turnOn();

    expect(await service.verifyTwoFactor('u1', backupCodes[0].toLowerCase())).toBe(true);
    expect(users.get('u1')!.backupCodes).toHaveLength(7);
    expect(await service.verifyTwoFactor('u1', backupCodes[0])).toBe(false);
    expect(await service.verifyTwoFactor('u1', 'NOTACODE')).toBe(false);
  });

  it('lets only one of two sign-ins racing with the same backup code through', async () => {
    const { backupCodes } = await turnOn();

    const results = await Promise.all([service.verifyTwoFactor('u1', backupCodes[1]), service.verifyTwoFactor('u1', backupCodes[1])]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(users.get('u1')!.backupCodes).toHaveLength(7);
  });

  it('new backup codes replace the old ones, stored the same way', async () => {
    const { backupCodes: first } = await turnOn();
    const { backupCodes: second } = await service.regenerateBackupCodes('u1');

    expect(users.get('u1')!.backupCodes.join(' ')).not.toContain(second[0]);
    expect(await service.verifyTwoFactor('u1', first[0])).toBe(false);
    expect(await service.verifyTwoFactor('u1', second[0])).toBe(true);
  });

  describe('a row from before (plaintext secret and codes)', () => {
    const legacySecret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    beforeEach(() => {
      users.set('u1', { id: 'u1', email: 'owner@example.com', twoFactorEnabled: true, twoFactorSecret: legacySecret, backupCodes: ['AAAA1111', 'BBBB2222'] });
    });

    it('still signs in', async () => {
      expect(await service.verifyTwoFactor('u1', totp(legacySecret))).toBe(true);
      expect(await service.verifyTwoFactor('u1', 'AAAA1111')).toBe(true);
    });

    it('is converted when the API starts, and still signs in after', async () => {
      await service.onModuleInit();
      const row = users.get('u1')!;

      expect(row.twoFactorSecret).not.toContain(legacySecret);
      expect(row.backupCodes.join(' ')).not.toMatch(/AAAA1111|BBBB2222/);
      expect(await service.verifyTwoFactor('u1', totp(legacySecret))).toBe(true);
      expect(await service.verifyTwoFactor('u1', 'bbbb2222')).toBe(true);

      const converted = { ...users.get('u1')! };
      await service.onModuleInit(); // a second start changes nothing
      expect(users.get('u1')).toEqual(converted);
    });
  });

  it('says so when ENCRYPTION_KEY is not the one the secret was sealed under, instead of letting anyone in', async () => {
    const { secret } = await turnOn();
    process.env.ENCRYPTION_KEY = OTHER_KEY;

    await expect(service.verifyTwoFactor('u1', totp(secret))).rejects.toThrow(/cannot be checked/);
  });
});
