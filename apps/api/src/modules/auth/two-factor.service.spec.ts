// Two-factor material at rest, and the codes that sign in with it. The TOTP secret is stored sealed under
// ENCRYPTION_KEY and each backup code as an HMAC under a key derived from it, so a copy of the database alone gives
// neither. A backup code signs in once; rows written before this are converted when the API starts.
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

describe('TwoFactorService', () => {
  let service: TwoFactorService;
  const savedKey = process.env.ENCRYPTION_KEY;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = KEY;
    users.clear();
    users.set('u1', { id: 'u1', email: 'owner@example.com', twoFactorEnabled: false, twoFactorSecret: null, backupCodes: [] });
    service = new TwoFactorService();
  });
  afterEach(() => {
    process.env.ENCRYPTION_KEY = savedKey;
  });

  /** Turns 2FA on for u1 through the service, as the settings page does, and returns what the user was shown. */
  async function turnOn() {
    const { secret } = await service.setupTwoFactor('u1');
    const { backupCodes } = await service.enableTwoFactor('u1', totp(secret));
    return { secret, backupCodes };
  }

  it('stores neither the TOTP secret nor the backup codes as the user sees them', async () => {
    const { secret, backupCodes } = await turnOn();
    const row = users.get('u1')!;

    expect(row.twoFactorSecret).not.toContain(secret);
    expect(row.backupCodes).toHaveLength(8);
    for (const code of backupCodes) expect(row.backupCodes.join(' ')).not.toContain(code);
  });

  it('signs in with a code from the authenticator app, spaces and all', async () => {
    const { secret } = await turnOn();
    const code = totp(secret);

    expect(await service.verifyTwoFactor('u1', code)).toBe(true);
    expect(await service.verifyTwoFactor('u1', `${code.slice(0, 3)} ${code.slice(3)}`)).toBe(true);
    expect(await service.verifyTwoFactor('u1', code === '000000' ? '000001' : '000000')).toBe(false);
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
