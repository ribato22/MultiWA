// MultiWA Gateway - Active Session Management Service
// apps/api/src/modules/auth/sessions.service.ts

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { prisma } from '@multiwa/database';
import * as crypto from 'crypto';
import { EventsGateway } from '../events/events.gateway';

@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);

  constructor(private readonly gateway: EventsGateway) {}

  // Throttle lastActiveAt writes: the session is checked on every authenticated
  // request, but we only persist activity at most once per this interval.
  private static readonly TOUCH_THROTTLE_MS = 5 * 60 * 1000;

  /**
   * Create a new session when user logs in.
   */
  async createSession(
    userId: string,
    accessToken: string,
    ipAddress?: string,
    userAgent?: string,
    family?: string,
    expiresInDays: number = 7,
  ): Promise<string> {
    const tokenHash = this.hashToken(accessToken);
    const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);

    // Upsert on the unique tokenHash: two tokens signed in the same second with
    // the same payload are byte-identical, so a plain create could hit the
    // unique constraint. Idempotent create keeps token issuance robust.
    const session = await prisma.session.upsert({
      where: { tokenHash },
      create: {
        userId,
        tokenHash,
        ipAddress: ipAddress || null,
        userAgent: userAgent ? userAgent.substring(0, 255) : null,
        expiresAt,
        family: family ?? null,
      },
      update: { lastActiveAt: new Date(), expiresAt },
    });

    this.logger.log(`Session created for user ${userId} from ${ipAddress || 'unknown'}`);
    return session.id;
  }

  /**
   * Validate a session by access token and refresh its activity timestamp.
   * Called on every authenticated request (JwtStrategy), so the lastActiveAt
   * write is throttled to avoid a DB write per request. Returns false when the
   * session is missing (logged out / revoked) or expired.
   */
  async validateAndTouch(accessToken: string): Promise<boolean> {
    const tokenHash = this.hashToken(accessToken);
    const session = await prisma.session.findUnique({ where: { tokenHash } });

    if (!session || session.expiresAt < new Date()) {
      return false;
    }

    if (Date.now() - session.lastActiveAt.getTime() > SessionsService.TOUCH_THROTTLE_MS) {
      await prisma.session
        .update({ where: { id: session.id }, data: { lastActiveAt: new Date() } })
        .catch(() => {}); // best-effort; never block the request
    }
    return true;
  }

  /**
   * Get all active sessions for a user.
   */
  async getActiveSessions(userId: string) {
    const sessions = await prisma.session.findMany({
      where: {
        userId,
        expiresAt: { gt: new Date() },
      },
      select: {
        id: true,
        ipAddress: true,
        userAgent: true,
        lastActiveAt: true,
        createdAt: true,
        expiresAt: true,
      },
      orderBy: { lastActiveAt: 'desc' },
    });

    return sessions.map((s) => ({
      ...s,
      // Parse user agent for display
      device: this.parseUserAgent(s.userAgent),
    }));
  }

  /**
   * Revoke a specific session.
   */
  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const session = await prisma.session.findFirst({
      where: { id: sessionId, userId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.endSignIn(session);
    this.logger.log(`Session ${sessionId} revoked for user ${userId}`);
  }

  /**
   * Ends a device's whole sign-in: its refresh tokens, or it would refresh straight back in, and the access tokens it
   * refreshed before this one. A session from before families were kept names none, so every refresh token goes.
   */
  private async endSignIn(session: { id: string; userId: string; family: string | null; tokenHash: string }): Promise<void> {
    const { userId, family } = session;
    await prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null, ...(family ? { family } : {}) },
      data: { revokedAt: new Date() },
    });
    const gone = family ? await prisma.session.findMany({ where: { userId, family } }) : [session];
    if (family) await prisma.session.deleteMany({ where: { userId, family } });
    else await prisma.session.delete({ where: { id: session.id } });
    for (const s of gone) this.gateway.disconnectSession(s.tokenHash);
  }

  /**
   * Revoke all sessions except the current one.
   */
  async revokeAllSessions(userId: string, currentToken?: string): Promise<number> {
    // Fail closed: an undefined userId would make deleteMany drop the filter
    // (WHERE 1=1) and delete EVERY user's sessions. Guard the destructive path.
    if (!userId) return 0;
    const where: any = { userId };
    const currentHash = currentToken ? this.hashToken(currentToken) : undefined;
    const current = currentHash ? await prisma.session.findUnique({ where: { tokenHash: currentHash } }) : null;
    const keep = current?.userId === userId ? current.family : null;

    // Their refresh tokens go too, or they would refresh straight back in. This device's sign-in stays; one from before
    // families were kept cannot be told apart, so its refresh token goes as well (it signs in again when its access ends).
    await prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null, ...(keep ? { family: { not: keep } } : {}) },
      data: { revokedAt: new Date() },
    });
    if (currentHash) where.tokenHash = { not: currentHash };

    const result = await prisma.session.deleteMany({ where });
    this.gateway.disconnectOtherSessions(userId, currentHash);
    this.logger.log(`Revoked ${result.count} sessions for user ${userId}`);
    return result.count;
  }

  /** Signs out the device this access token belongs to, as revoking its session does; the user's other devices stay. */
  async removeSessionByToken(accessToken: string): Promise<void> {
    const session = await prisma.session.findUnique({ where: { tokenHash: this.hashToken(accessToken) } });
    if (session) await this.endSignIn(session);
  }

  /** Each night at 03:15 server time. Nothing ran the cleanup before, and every sign-in and refresh added rows for good. */
  @Cron('15 3 * * *')
  async nightlyCleanup(): Promise<void> {
    try {
      await this.cleanupExpiredSessions(new Date());
    } catch (e) {
      this.logger.error(`The nightly cleanup of expired sessions failed: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }

  /**
   * Deletes the sessions and the refresh tokens past their expiry, and returns how many. An expired refresh token fails
   * its signature check before its row is read, so a revoked one no longer needs its row to be told apart.
   */
  async cleanupExpiredSessions(now: Date): Promise<{ sessions: number; refreshTokens: number }> {
    const sessions = (await prisma.session.deleteMany({ where: { expiresAt: { lt: now } } })).count;
    const refreshTokens = (await prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: now } } })).count;
    if (sessions || refreshTokens) this.logger.log(`Deleted ${sessions} expired session(s) and ${refreshTokens} expired refresh token(s)`);
    return { sessions, refreshTokens };
  }

  /**
   * Hash a token for storage (don't store raw tokens).
   */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Simple user agent parser for display purposes.
   */
  private parseUserAgent(ua: string | null): string {
    if (!ua) return 'Unknown Device';

    // Edge names Chrome too, and says Edg/ (EdgA/, EdgiOS/ on phones); it was shown as Chrome. iOS browsers say CriOS/, FxiOS/.
    if (/Edg(e|A|iOS)?\//.test(ua)) return 'Edge';
    if (ua.includes('Chrome') || ua.includes('CriOS')) return 'Chrome';
    if (ua.includes('Firefox') || ua.includes('FxiOS')) return 'Firefox';
    if (ua.includes('Safari')) return 'Safari';
    if (ua.includes('Postman')) return 'Postman';
    if (ua.includes('curl')) return 'cURL';
    if (ua.includes('axios') || ua.includes('node-fetch')) return 'API Client';
    return 'Other';
  }
}
