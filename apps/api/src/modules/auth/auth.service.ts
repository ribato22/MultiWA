// MultiWA Gateway API - Auth Service
// apps/api/src/modules/auth/auth.service.ts

import { Injectable, UnauthorizedException, ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { prisma } from '@multiwa/database';
import { isTimeZone } from 'class-validator';
import { LoginDto, RegisterDto, TokenResponseDto } from './dto';
import { TwoFactorService } from './two-factor.service';
import { SessionsService } from './sessions.service';
import { assertServerOwnerMayLeave, isServerOwner } from './server-owner';
import { withoutLookupSecret } from '../customers/customer-settings';
import { FailedSignIns, KnownAddresses } from './failed-sign-ins';
import { ProfilesService } from '../profiles/profiles.service';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';

/** The advisory lock every registration takes first: any fixed key no other lock uses. */
const REGISTRATION_LOCK = 4_726_310_001n;

/** A bcrypt hash at the cost hashPassword uses, of no one's password: what a sign-in with an unknown email checks. */
const NO_SUCH_USER_HASH = '$2b$12$87w0wrKN2s/qjE1BG1.ZS.avuQtigcwxigLUWe8spR1us7Ij9MZYC';

// The step between the password and the 2FA code: a token that names the user, signed with a secret of its own (so it
// is never an access or refresh token), that only /auth/2fa/verify takes. It lasts 5 minutes and takes 5 codes at most;
// the right one spends it. Without it the code alone signed a user in, whoever knew their id.
// ponytail: tries are counted in this process; with several API replicas each counts its own. Redis if that matters.
const TWO_FACTOR_TOKEN_TTL = '5m';
const MAX_TWO_FACTOR_TRIES = 5;
const pendingTwoFactor = new Map<string, { tries: number; spent: boolean; expiresAt: number }>();
const SIGN_IN_AGAIN = 'Sign-in expired: enter your email and password again';

@Injectable()
export class AuthService {
  /**
   * Wrong passwords per email and address, 20 per 15 minutes, so one address cannot guess on; and per email from the
   * addresses that never signed in to it, 100 an hour (OWASP ASVS 2.2.1), so many addresses together cannot either.
   * Wrong passwords sent from elsewhere never lock an account out of an address it signed in from before: counted per
   * email alone, anyone could lock anyone out with 20 guesses. Wrong 2FA codes per user, from any address: 10 per 15
   * minutes (reaching them takes the password).
   */
  private readonly failedPasswords = new FailedSignIns(20);
  private readonly failedFromNewAddresses = new FailedSignIns(100, 60 * 60_000);
  private readonly knownAddresses = new KnownAddresses();
  private readonly failedCodes = new FailedSignIns(10);

  constructor(
    private readonly jwtService: JwtService,
    private readonly twoFactorService: TwoFactorService,
    private readonly sessionsService: SessionsService,
    private readonly config: ConfigService,
    private readonly profiles: ProfilesService,
  ) {}

  // Refresh tokens are signed/verified with a SEPARATE secret from access tokens
  // (JWT_REFRESH_SECRET, validated at boot in main.ts). This cryptographically
  // isolates the two token classes: a leaked access-token secret cannot forge a
  // refresh token (and vice versa), and a refresh token cannot be replayed as an
  // access token — JwtStrategy verifies access tokens with JWT_SECRET only.
  private get refreshSecret(): string {
    return this.config.get<string>('JWT_REFRESH_SECRET') as string;
  }

  private get twoFactorSecret(): string {
    return crypto.createHmac('sha256', this.config.get<string>('JWT_SECRET') as string).update('multiwa-2fa-pending').digest('hex');
  }

  /**
   * Whether anyone may create an account (and an organization with it): the first person on a new server always may,
   * since they become its owner; after that only when ALLOW_REGISTRATION=true. Otherwise an admin adds people.
   */
  async registrationOpen(db: Pick<typeof prisma, 'user'> = prisma): Promise<boolean> {
    if (this.config.get<string>('ALLOW_REGISTRATION') === 'true') return true;
    return (await db.user.count()) === 0;
  }

  async register(dto: RegisterDto): Promise<TokenResponseDto> {
    // Before any lookup: a closed registration tells nothing about which emails exist. Checked again under the lock;
    // answering here spares a closed server the hash and the lock.
    await this.assertRegistrationOpen();
    // Hashed before the lock, which every registration waits for.
    const passwordHash = await this.hashPassword(dto.password);

    // One transaction: a failure leaves no organization without its owner. Registrations queue on the lock, and each
    // statement after it sees what the earlier ones committed (READ COMMITTED): two first sign-ups cannot both find
    // the server empty, nor two sign-ups the same email free.
    const user = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REGISTRATION_LOCK})`;
      await this.assertRegistrationOpen(tx);

      // Check if user exists
      const existingUser = await tx.user.findUnique({
        where: { email: dto.email },
      });

      if (existingUser) {
        throw new ConflictException('Email already registered');
      }

      // Create organization and user. The time zone is the browser's: one this server does not know (a browser can
      // answer "Etc/Unknown") leaves the default rather than refuse the sign-up; Settings changes it.
      const organization = await tx.organization.create({
        data: {
          name: dto.organizationName,
          slug: this.generateSlug(dto.organizationName),
          timezone: isTimeZone(dto.timezone) ? dto.timezone : undefined,
        },
      });

      // Create default workspace
      const workspace = await tx.workspace.create({
        data: {
          organizationId: organization.id,
          name: 'Default',
          slug: 'default',
        },
      });

      await tx.account.create({
        data: {
          workspaceId: workspace.id,
          name: 'Default Account',
          description: 'Automatically created for WhatsApp profiles',
          settings: {},
        },
      });

      // Create user
      try {
        return await tx.user.create({
          data: {
            organizationId: organization.id,
            email: dto.email,
            passwordHash,
            name: dto.name,
            role: 'owner',
          },
        });
      } catch (e) {
        // A member added with this email since the check: adding members does not take the lock.
        if ((e as { code?: string }).code === 'P2002') throw new ConflictException('Email already registered');
        throw e;
      }
    });

    return this.generateTokens(user);
  }

  private async assertRegistrationOpen(db?: Pick<typeof prisma, 'user'>): Promise<void> {
    if (!(await this.registrationOpen(db))) {
      throw new ForbiddenException('Registration is closed: ask an admin to add you');
    }
  }

  async login(dto: LoginDto, ipAddress?: string, userAgent?: string): Promise<TokenResponseDto | { requires2FA: true; twoFactorToken: string }> {
    const pair = `${dto.email} ${ipAddress ?? ''}`;
    this.failedPasswords.attempt(pair);
    if (!this.knownAddresses.has(dto.email, ipAddress ?? '')) this.failedFromNewAddresses.attempt(dto.email);
    const user = await prisma.user.findUnique({
      where: { email: dto.email },
      include: { organization: true },
    });

    if (!user) {
      // As slow as a wrong password: a quick answer would tell which emails have an account.
      await bcrypt.compare(dto.password, NO_SUCH_USER_HASH);
      throw new UnauthorizedException('Invalid credentials');
    }
    if (!await this.verifyPassword(dto.password, user.passwordHash)) {
      throw new UnauthorizedException('Invalid credentials');
    }
    this.failedPasswords.clear(pair);
    this.knownAddresses.add(dto.email, ipAddress ?? '');

    // Check if 2FA is enabled
    if (user.twoFactorEnabled) {
      const twoFactorToken = this.jwtService.sign(
        { sub: user.id, typ: '2fa' },
        { secret: this.twoFactorSecret, expiresIn: TWO_FACTOR_TOKEN_TTL, jwtid: crypto.randomUUID() },
      );
      return { requires2FA: true, twoFactorToken };
    }

    // Update last login
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    return this.generateTokens(user, { ipAddress, userAgent });
  }

  /**
   * Complete login with 2FA verification.
   */
  async loginWith2FA(
    twoFactorToken: string,
    token: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<TokenResponseDto> {
    let pending: { sub?: string; typ?: string; jti?: string; exp?: number };
    try {
      pending = this.jwtService.verify(twoFactorToken, { secret: this.twoFactorSecret });
    } catch {
      throw new UnauthorizedException(SIGN_IN_AGAIN);
    }
    if (pending.typ !== '2fa' || !pending.sub || !pending.jti) throw new UnauthorizedException(SIGN_IN_AGAIN);
    const now = Date.now();
    for (const [jti, state] of pendingTwoFactor) if (state.expiresAt < now) pendingTwoFactor.delete(jti);
    const state = pendingTwoFactor.get(pending.jti) ?? { tries: 0, spent: false, expiresAt: (pending.exp ?? 0) * 1000 };
    pendingTwoFactor.set(pending.jti, state);
    if (state.spent || state.tries >= MAX_TWO_FACTOR_TRIES) throw new UnauthorizedException(SIGN_IN_AGAIN);
    const userId = pending.sub;
    this.failedCodes.attempt(userId);
    state.tries += 1; // before the check: tries sent at once cannot all slip under the cap

    const isValid = await this.twoFactorService.verifyTwoFactor(userId, token);
    if (!isValid) throw new UnauthorizedException('Invalid two-factor authentication code');
    this.failedCodes.clear(userId);
    if (state.spent) throw new UnauthorizedException(SIGN_IN_AGAIN); // a right code sent beside it was first
    state.spent = true;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { organization: true },
    });

    if (!user) throw new UnauthorizedException('User not found');

    // Update last login
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    return this.generateTokens(user, { ipAddress, userAgent });
  }

  async refreshToken(refreshToken: string): Promise<TokenResponseDto> {
    let payload: { sub: string };
    try {
      payload = this.jwtService.verify(refreshToken, { secret: this.refreshSecret });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const tokenHash = this.hashToken(refreshToken);
    const stored = await prisma.refreshToken.findUnique({ where: { tokenHash } });

    // Unknown token — not in the store (e.g. issued before rotation existed, or
    // forged). Reject; the holder re-authenticates once.
    if (!stored) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Reuse of an already-rotated token → someone is replaying an old token.
    // Revoke the whole family so neither the attacker nor the victim can refresh.
    if (stored.revokedAt) {
      await this.revokeFamily(stored.family);
      throw new UnauthorizedException('Refresh token reuse detected');
    }

    if (stored.expiresAt.getTime() < Date.now()) {
      throw new UnauthorizedException('Refresh token expired');
    }

    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || !user.isActive) {
      await this.revokeFamily(stored.family);
      throw new UnauthorizedException('Invalid token');
    }

    // Rotate: revoke the presented token, mint a new pair in the SAME family.
    await prisma.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date() },
    });
    return this.generateTokens(
      user,
      { ipAddress: stored.ipAddress ?? undefined, userAgent: stored.userAgent ?? undefined },
      stored.family,
    );
  }

  /**
   * Signs this device out: its session, the access tokens it refreshed before, and its refresh tokens, so it cannot mint
   * new access tokens through /auth/refresh. The user's other devices stay signed in.
   */
  async logout(accessToken: string): Promise<void> {
    await this.sessionsService.removeSessionByToken(accessToken);
  }

  async getProfile(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { organization: true },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const {
      passwordHash: _passwordHash,
      twoFactorSecret: _twoFactorSecret,
      passwordResetHash: _passwordResetHash,
      passwordResetExpiresAt: _passwordResetExpiresAt,
      backupCodes,
      ...profile
    } = user;
    return {
      ...profile,
      organization: withoutLookupSecret(profile.organization),
      twoFactorEnabled: user.twoFactorEnabled,
      backupCodesRemaining: user.twoFactorEnabled ? (backupCodes?.length ?? 0) : 0,
      // The dashboard shows the server-wide settings (SMTP, storage) to the server's owner only.
      isServerOwner: await isServerOwner(user),
    };
  }

  async getPreferences(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { preferences: true },
    });
    if (!user) throw new UnauthorizedException('User not found');
    return user.preferences || {};
  }

  /** Merges the keys given into the stored preferences, in one statement: a key left out keeps its value (it was reset). */
  /** The user's own name, the one the team sees. Answers as getProfile does. */
  async updateMe(userId: string, dto: { name: string }) {
    const { count } = await prisma.user.updateMany({ where: { id: userId }, data: { name: dto.name.trim() } });
    if (!count) throw new UnauthorizedException('User not found');
    return this.getProfile(userId);
  }

  async updatePreferences(userId: string, preferences: Record<string, any>) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`UPDATE users SET preferences = (CASE WHEN jsonb_typeof(preferences) = 'object' THEN preferences ELSE '{}'::jsonb END) || ${JSON.stringify(preferences)}::jsonb, "updatedAt" = now() AT TIME ZONE 'UTC' WHERE id = ${userId} RETURNING id`;
    if (!rows.length) throw new UnauthorizedException('User not found');
    return { success: true };
  }

  /** A new password signs every other device out, refresh tokens included; `currentToken`'s stays signed in. */
  async changePassword(userId: string, currentPassword: string, newPassword: string, currentToken?: string) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');

    const isValid = await this.verifyPassword(currentPassword, user.passwordHash);
    if (!isValid) throw new BadRequestException('Current password is incorrect');

    if (newPassword.length < 12) {
      throw new BadRequestException('New password must be at least 12 characters');
    }

    const newHash = await this.hashPassword(newPassword);
    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash: newHash },
    });
    await this.sessionsService.revokeAllSessions(userId, currentToken);

    return { success: true };
  }

  /** Throws unless `password` is this user's own: a step that weakens the sign-in asks for it again. */
  async confirmPassword(userId: string, password: string): Promise<void> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || !(await this.verifyPassword(password, user.passwordHash))) {
      throw new BadRequestException('Password is incorrect');
    }
  }

  async deleteAccount(userId: string, password: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { organization: true },
    });
    if (!user) throw new UnauthorizedException('User not found');

    const isValid = await this.verifyPassword(password, user.passwordHash);
    if (!isValid) throw new BadRequestException('Password is incorrect');

    // Deleting an owner deletes their organization: never the server owner's while others use this server.
    await assertServerOwnerMayLeave(user);

    // If user is org owner, delete the entire organization (cascades)
    if (user.role === 'owner') {
      await this.profiles.removeAllOf({ organizationId: user.organizationId });
      await prisma.organization.delete({ where: { id: user.organizationId } });
    } else {
      await prisma.user.delete({ where: { id: userId } });
    }

    return { success: true };
  }

  private async generateTokens(
    user: any,
    sessionContext?: { ipAddress?: string; userAgent?: string },
    // Rotation lineage. Fresh logins start a new family; /auth/refresh reuses the
    // rotated token's family so reuse detection spans the whole chain.
    family?: string,
  ): Promise<TokenResponseDto> {
    const payload = {
      sub: user.id,
      email: user.email,
      organizationId: user.organizationId,
      role: user.role,
    };

    // A jti of its own: two sign-ins of one user in the same second would otherwise share one token, and one session.
    const accessToken = this.jwtService.sign(payload, { jwtid: crypto.randomUUID() });
    // A unique jti makes every refresh JWT distinct even when two are issued in the
    // same second for the same user (register+login, rapid rotation) — otherwise
    // identical payload+iat would collide on the stored tokenHash.
    const refreshToken = this.jwtService.sign(
      { ...payload, jti: crypto.randomUUID() },
      {
        secret: this.refreshSecret,
        expiresIn: this.config.get('JWT_REFRESH_EXPIRES_IN', '30d'),
      },
    );

    // Persist the refresh token (hashed) so it is revocable + rotatable. Without
    // this a stateless refresh JWT would keep minting access tokens after logout.
    const tokenFamily = family ?? crypto.randomUUID();
    await this.storeRefreshToken(user.id, refreshToken, tokenFamily, sessionContext);

    // Every issued access token is bound to a server-side session so logout and
    // session revocation actually invalidate it (JwtStrategy checks the session
    // on each request). Centralized here so no issuance path can forget it.
    await this.sessionsService.createSession(
      user.id,
      accessToken,
      sessionContext?.ipAddress,
      sessionContext?.userAgent,
      tokenFamily,
    );

    return {
      accessToken,
      refreshToken,
      expiresIn: 604800, // 7 days
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        organizationId: user.organizationId,
        // Stored by the dashboard with the role: it shows the server owner's pages to them only.
        isServerOwner: await isServerOwner(user),
      },
    };
  }

  // Store a refresh token as a SHA-256 hash (never the raw JWT), with its expiry
  // taken from the token's own `exp` claim so the row and the JWT agree.
  private async storeRefreshToken(
    userId: string,
    rawToken: string,
    family: string,
    ctx?: { ipAddress?: string; userAgent?: string },
  ): Promise<void> {
    const decoded = this.jwtService.decode(rawToken) as { exp?: number } | null;
    const expiresAt = decoded?.exp
      ? new Date(decoded.exp * 1000)
      : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: this.hashToken(rawToken),
        family,
        expiresAt,
        ipAddress: ctx?.ipAddress,
        userAgent: ctx?.userAgent,
      },
    });
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private async revokeFamily(family: string): Promise<void> {
    await prisma.refreshToken.updateMany({
      where: { family, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  private async hashPassword(password: string): Promise<string> {
    const saltRounds = 12;
    return bcrypt.hash(password, saltRounds);
  }

  private async verifyPassword(password: string, storedHash: string): Promise<boolean> {
    // Support bcrypt hashes (start with $2b$, $2a$, $2y$)
    if (storedHash.startsWith('$2')) {
      return bcrypt.compare(password, storedHash);
    }
    // Legacy PBKDF2 format (salt:hash)
    const [salt, hash] = storedHash.split(':');
    if (!salt || !hash) return false;
    const verifyHash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
    return hash === verifyHash;
  }

  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      + '-' + crypto.randomBytes(4).toString('hex');
  }
}
