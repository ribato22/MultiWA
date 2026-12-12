// MultiWA Gateway - Two-Factor Authentication Service
// apps/api/src/modules/auth/two-factor.service.ts

import {
  Injectable,
  Logger,
  BadRequestException,
  InternalServerErrorException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { generateSecret, generateURI, verifySync } from 'otplib';
import * as crypto from 'crypto';
import { decrypt, encrypt, getEncryptionKey } from '../../common/crypto/secret-box';

// 2FA material at rest is under ENCRYPTION_KEY, like the other secrets: the TOTP secret sealed (it must read back), each
// backup code as an HMAC under a key derived from it (it only has to match). Rows from before hold both as written: a
// base32 secret has no ':', a plaintext code no HASHED prefix, and onModuleInit converts them.
const HASHED = 'h1:';
const isSealed = (secret: string) => secret.includes(':');
const normalizeCode = (code: string) => code.replace(/[\s-]/g, '').toUpperCase();
const hashBackupCode = (code: string) => {
  const key = Buffer.from(crypto.hkdfSync('sha256', getEncryptionKey(), Buffer.alloc(0), 'multiwa 2fa backup codes', 32));
  return HASHED + crypto.createHmac('sha256', key).update(normalizeCode(code)).digest('hex');
};

@Injectable()
export class TwoFactorService implements OnModuleInit {
  private readonly logger = new Logger(TwoFactorService.name);

  /** Seals the secrets and hashes the backup codes that rows from before hold as written. A second start finds none. */
  async onModuleInit(): Promise<void> {
    const rows = await prisma.user.findMany({
      where: { OR: [{ twoFactorSecret: { not: null } }, { backupCodes: { isEmpty: false } }] },
      select: { id: true, twoFactorSecret: true, backupCodes: true },
    });
    let converted = 0;
    for (const row of rows) {
      const secret = row.twoFactorSecret && !isSealed(row.twoFactorSecret) ? encrypt(row.twoFactorSecret) : row.twoFactorSecret;
      const codes = row.backupCodes.map((c) => (c.startsWith(HASHED) ? c : hashBackupCode(c)));
      if (secret === row.twoFactorSecret && codes.every((c, i) => c === row.backupCodes[i])) continue;
      // Only if the row is still as read: a sign-in or a settings change in between wins, and the next start converts it.
      const { count } = await prisma.user.updateMany({
        where: { id: row.id, twoFactorSecret: row.twoFactorSecret, backupCodes: { equals: row.backupCodes } },
        data: { twoFactorSecret: secret, backupCodes: codes },
      });
      converted += count;
    }
    if (converted > 0) this.logger.log(`2FA secrets and backup codes of ${converted} user(s) are now stored under ENCRYPTION_KEY`);
  }

  /** The TOTP secret of a row, sealed or from before. One sealed under another ENCRYPTION_KEY stops the check. */
  private openSecret(user: { id: string; twoFactorSecret: string }): string {
    if (!isSealed(user.twoFactorSecret)) return user.twoFactorSecret;
    const secret = decrypt(user.twoFactorSecret);
    if (secret) return secret;
    this.logger.error(`The 2FA secret of user ${user.id} cannot be read: ENCRYPTION_KEY is not the one it was sealed under`);
    throw new InternalServerErrorException('Two-factor authentication cannot be checked on this server. Ask its administrator.');
  }

  /**
   * The 30-second step of each user's last accepted code. A code works once (RFC 6238 5.2), so one read over a shoulder or
   * from a proxy log cannot sign in again. Per API process, like the pending sign-ins in AuthService.
   */
  private readonly lastStep = new Map<string, number>();

  /**
   * Whether `token` is the code of the secret for the previous, current or next 30 seconds (a phone clock a little off, or
   * a code typed as it turned), and newer than the last code this user used. Anything but six digits is not.
   */
  private totpMatches(user: { id: string; twoFactorSecret: string }, token: string): boolean {
    const code = token.replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) return false;
    const secret = this.openSecret(user);
    const last = this.lastStep.get(user.id);
    // The server clock went back past the last code: none is newer yet (and otplib throws on such an afterTimeStep).
    if (last !== undefined && last > Math.floor(Date.now() / 30_000) + 1) return false;
    const result = verifySync({ token: code, secret, epochTolerance: 30, afterTimeStep: last });
    if (!result.valid || !('timeStep' in result)) return false;
    this.lastStep.set(user.id, result.timeStep);
    return true;
  }

  /**
   * Generate a TOTP secret and return setup data including QR code.
   */
  async setupTwoFactor(userId: string): Promise<{
    secret: string;
    otpauthUrl: string;
    qrCodeDataUrl: string;
  }> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');

    if (user.twoFactorEnabled) {
      throw new BadRequestException('Two-factor authentication is already enabled');
    }

    const QRCode = await import('qrcode');

    const secret = generateSecret();
    const otpauthUrl = generateURI({ label: user.email, issuer: 'MultiWA', secret });

    // Generate QR code as Data URL
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);

    // Store secret temporarily (not yet enabled), sealed
    await prisma.user.update({
      where: { id: userId },
      data: { twoFactorSecret: encrypt(secret) },
    });

    this.logger.log(`2FA setup initiated for user: ${user.email}`);

    return { secret, otpauthUrl, qrCodeDataUrl };
  }

  /**
   * Verify a TOTP code and enable 2FA. Returns backup codes.
   */
  async enableTwoFactor(userId: string, token: string): Promise<{
    enabled: boolean;
    backupCodes: string[];
  }> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');
    if (!user.twoFactorSecret) {
      throw new BadRequestException('Call /auth/2fa/setup first');
    }
    if (user.twoFactorEnabled) {
      throw new BadRequestException('Two-factor authentication is already enabled');
    }

    if (!this.totpMatches({ id: user.id, twoFactorSecret: user.twoFactorSecret }, token)) {
      throw new BadRequestException('Invalid verification code. Please try again.');
    }

    // Shown once; stored as HMACs
    const backupCodes = this.generateBackupCodes(8);

    await prisma.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: true,
        backupCodes: backupCodes.map(hashBackupCode),
      },
    });

    this.logger.log(`2FA enabled for user: ${user.email}`);

    return { enabled: true, backupCodes };
  }

  /**
   * Verify a TOTP token or backup code during login.
   */
  async verifyTwoFactor(userId: string, token: string): Promise<boolean> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.twoFactorEnabled || !user.twoFactorSecret) {
      throw new BadRequestException('Two-factor authentication is not enabled');
    }

    if (this.totpMatches({ id: user.id, twoFactorSecret: user.twoFactorSecret }, token)) return true;

    // A backup code, matched by its HMAC (or as written, on a row not converted yet), works once: it is removed only if
    // the list is still the one read, so of two sign-ins racing with the same code one fails.
    const code = normalizeCode(token);
    const hashed = hashBackupCode(code);
    const backupIdx = user.backupCodes.findIndex((c) => c === hashed || (!c.startsWith(HASHED) && c === code));
    if (backupIdx === -1) return false;
    const remaining = user.backupCodes.filter((_, i) => i !== backupIdx);
    const { count } = await prisma.user.updateMany({
      where: { id: userId, backupCodes: { equals: user.backupCodes } },
      data: { backupCodes: remaining },
    });
    if (count === 0) return false;
    this.logger.log(`Backup code used for user: ${user.email} (${remaining.length} remaining)`);
    return true;
  }

  /**
   * Disable 2FA after password verification.
   */
  async disableTwoFactor(userId: string): Promise<void> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');

    if (!user.twoFactorEnabled) {
      throw new BadRequestException('Two-factor authentication is not enabled');
    }

    await prisma.user.update({
      where: { id: userId },
      data: {
        twoFactorSecret: null,
        twoFactorEnabled: false,
        backupCodes: [],
      },
    });

    this.logger.log(`2FA disabled for user: ${user.email}`);
  }

  /**
   * Check if user has 2FA enabled.
   */
  async isTwoFactorEnabled(userId: string): Promise<boolean> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { twoFactorEnabled: true },
    });
    return user?.twoFactorEnabled ?? false;
  }

  /**
   * Regenerate backup codes for a user with 2FA enabled.
   */
  async regenerateBackupCodes(userId: string): Promise<{ backupCodes: string[] }> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');
    if (!user.twoFactorEnabled) {
      throw new BadRequestException('Two-factor authentication is not enabled');
    }

    const backupCodes = this.generateBackupCodes(8);

    await prisma.user.update({
      where: { id: userId },
      data: { backupCodes: backupCodes.map(hashBackupCode) },
    });

    this.logger.log(`Backup codes regenerated for user: ${user.email}`);

    return { backupCodes };
  }

  /**
   * Generate random backup codes.
   */
  private generateBackupCodes(count: number): string[] {
    const codes: string[] = [];
    for (let i = 0; i < count; i++) {
      codes.push(crypto.randomBytes(4).toString('hex').toUpperCase());
    }
    return codes;
  }
}
