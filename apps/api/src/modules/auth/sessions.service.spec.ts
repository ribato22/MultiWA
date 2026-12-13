// SessionsService.validateAndTouch tests — the revocation check run on every
// authenticated request.

import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({
  prisma: {
    session: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      findMany: vi.fn(),
    },
    refreshToken: { updateMany: vi.fn(), deleteMany: vi.fn() },
  },
}));

import { createHash } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import type { EventsGateway } from '../events/events.gateway';
import { SessionsService } from './sessions.service';

const gateway = { disconnectSession: vi.fn(), disconnectOtherSessions: vi.fn() };
const service = new SessionsService(gateway as unknown as EventsGateway);
/** The sessions table's key of an access token. */
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const future = () => new Date(Date.now() + 60_000);
const past = () => new Date(Date.now() - 60_000);

describe('SessionsService.validateAndTouch', () => {
  beforeEach(() => {
    vi.mocked(prisma.session.findUnique).mockReset();
    vi.mocked(prisma.session.update).mockReset().mockResolvedValue({} as any);
  });

  it('returns false when the session is missing (logged out / revoked)', async () => {
    vi.mocked(prisma.session.findUnique).mockResolvedValue(null as any);
    expect(await service.validateAndTouch('tok')).toBe(false);
    expect(prisma.session.update).not.toHaveBeenCalled();
  });

  it('returns false when the session has expired', async () => {
    vi.mocked(prisma.session.findUnique).mockResolvedValue({
      id: 's1',
      expiresAt: past(),
      lastActiveAt: new Date(),
    } as any);
    expect(await service.validateAndTouch('tok')).toBe(false);
  });

  it('returns true and does NOT write when activity is recent (throttled)', async () => {
    vi.mocked(prisma.session.findUnique).mockResolvedValue({
      id: 's1',
      expiresAt: future(),
      lastActiveAt: new Date(), // just now → within throttle window
    } as any);
    expect(await service.validateAndTouch('tok')).toBe(true);
    expect(prisma.session.update).not.toHaveBeenCalled();
  });

  it('returns true and refreshes lastActiveAt when activity is stale', async () => {
    vi.mocked(prisma.session.findUnique).mockResolvedValue({
      id: 's1',
      expiresAt: future(),
      lastActiveAt: new Date(Date.now() - 10 * 60 * 1000), // 10 min ago → stale
    } as any);
    expect(await service.validateAndTouch('tok')).toBe(true);
    expect(prisma.session.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 's1' } }),
    );
  });
});

// Revoking a session closes the sockets it opened at once, after the session is gone (the sweep is only the safety net).
describe('SessionsService revocation closes the sockets of the session', () => {
  beforeEach(() => {
    gateway.disconnectSession.mockReset();
    gateway.disconnectOtherSessions.mockReset();
    vi.mocked(prisma.session.findFirst).mockReset();
    vi.mocked(prisma.session.delete).mockReset().mockResolvedValue({} as any);
    vi.mocked(prisma.session.deleteMany).mockReset().mockResolvedValue({ count: 2 } as any);
  });

  it("logout: the sockets of that device's sign-in, once its sessions are deleted; a token without one changes nothing", async () => {
    const order: string[] = [];
    const signIn = [{ id: 's0', userId: 'u1', family: 'f1', tokenHash: hash('earlier') }, { id: 's1', userId: 'u1', family: 'f1', tokenHash: hash('tok') }];
    vi.mocked(prisma.session.findUnique).mockReset().mockResolvedValueOnce(signIn[1] as any).mockResolvedValueOnce(null);
    vi.mocked(prisma.session.findMany).mockReset().mockResolvedValueOnce(signIn as any);
    vi.mocked(prisma.refreshToken.updateMany).mockReset().mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.session.deleteMany).mockImplementationOnce((async () => (order.push('delete'), { count: 2 })) as any);
    gateway.disconnectSession.mockImplementation(() => void order.push('disconnect'));

    await service.removeSessionByToken('tok');

    expect(prisma.session.findUnique).toHaveBeenCalledWith({ where: { tokenHash: hash('tok') } });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', revokedAt: null, family: 'f1' }, data: { revokedAt: expect.any(Date) } });
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', family: 'f1' } });
    expect(gateway.disconnectSession.mock.calls).toEqual([[hash('earlier')], [hash('tok')]]);
    expect(order).toEqual(['delete', 'disconnect', 'disconnect']);

    await service.removeSessionByToken('gone');
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.session.deleteMany).toHaveBeenCalledTimes(1);
    expect(gateway.disconnectSession).toHaveBeenCalledTimes(2);
  });

  it("revoking one session: the sockets of that session's token, once it is deleted", async () => {
    const order: string[] = [];
    vi.mocked(prisma.session.findFirst).mockResolvedValueOnce({ id: 's1', userId: 'u1', tokenHash: hash('other-device') } as any);
    vi.mocked(prisma.session.delete).mockImplementationOnce((async () => void order.push('delete')) as any);
    gateway.disconnectSession.mockImplementationOnce(() => void order.push('disconnect'));

    await service.revokeSession('u1', 's1');

    expect(gateway.disconnectSession).toHaveBeenCalledWith(hash('other-device'));
    expect(order).toEqual(['delete', 'disconnect']);
  });

  it('revoking a session that is not the caller\'s closes no socket', async () => {
    vi.mocked(prisma.session.findFirst).mockResolvedValueOnce(null);
    await expect(service.revokeSession('u1', 's-of-someone-else')).rejects.toThrow(NotFoundException);
    expect(prisma.session.delete).not.toHaveBeenCalled();
    expect(gateway.disconnectSession).not.toHaveBeenCalled();
  });

  it("revoking all the others: the user's dashboard sockets but the current session's, once they are deleted", async () => {
    const order: string[] = [];
    vi.mocked(prisma.session.deleteMany).mockImplementationOnce((async () => (order.push('delete'), { count: 2 })) as any);
    gateway.disconnectOtherSessions.mockImplementationOnce(() => void order.push('disconnect'));

    await expect(service.revokeAllSessions('u1', 'current-token')).resolves.toBe(2);

    expect(prisma.session.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', tokenHash: { not: hash('current-token') } } });
    expect(gateway.disconnectOtherSessions).toHaveBeenCalledWith('u1', hash('current-token'));
    expect(order).toEqual(['delete', 'disconnect']);
  });

  it('revoking all with no current token closes all of the user\'s dashboard sockets', async () => {
    await service.revokeAllSessions('u1');
    expect(gateway.disconnectOtherSessions).toHaveBeenCalledWith('u1', undefined);
  });

  it('revoking all for no user deletes nothing and closes nothing', async () => {
    await expect(service.revokeAllSessions('')).resolves.toBe(0);
    expect(prisma.session.deleteMany).not.toHaveBeenCalled();
    expect(gateway.disconnectOtherSessions).not.toHaveBeenCalled();
  });
});

describe('SessionsService lists the active sessions', () => {
  it("lists the user's sessions not yet expired, the latest active first, each with its browser", async () => {
    const at = new Date('2026-12-13T05:00:00Z');
    const agents = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0',
      'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0 Safari/537.36 Edge/18.17763',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      'PostmanRuntime/7.43.0',
      'curl/8.7.1',
      'axios/1.7.9',
      'node-fetch/1.0',
      'python-requests/2.32',
      null,
    ];
    vi.mocked(prisma.session.findMany).mockReset().mockResolvedValueOnce(agents.map((userAgent, i) => ({ id: `s${i}`, userAgent, lastActiveAt: at })) as any);
    const listed = await service.getActiveSessions('u1');
    expect(listed.map((s: any) => s.device)).toEqual([
      'Edge', 'Edge', 'Edge', 'Chrome', 'Chrome', 'Firefox', 'Firefox', 'Safari', 'Postman', 'cURL', 'API Client', 'API Client', 'Other', 'Unknown Device',
    ]);
    expect(listed[0]).toMatchObject({ id: 's0', lastActiveAt: at });
    const query = vi.mocked(prisma.session.findMany).mock.calls[0][0] as any;
    expect(query.where.userId).toBe('u1');
    expect(query.where.expiresAt.gt).toBeInstanceOf(Date);
    expect(query.orderBy).toEqual({ lastActiveAt: 'desc' });
    expect(Object.keys(query.select)).not.toContain('tokenHash');
  });
});

describe('SessionsService deletes what has expired, each night', () => {
  const now = new Date('2026-12-13T03:15:00Z');
  beforeEach(() => {
    vi.mocked(prisma.session.deleteMany).mockReset().mockResolvedValue({ count: 3 } as any);
    vi.mocked(prisma.refreshToken.deleteMany).mockReset().mockResolvedValue({ count: 5 } as any);
  });

  it('deletes the sessions and the refresh tokens past their expiry, and no other', async () => {
    expect(await service.cleanupExpiredSessions(now)).toEqual({ sessions: 3, refreshTokens: 5 });
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: now } } });
    expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: now } } });
  });

  it('runs at 03:15, and logs a failed night instead of throwing it', async () => {
    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', SessionsService.prototype.nightlyCleanup)).toMatchObject({ cronTime: '15 3 * * *' });
    vi.mocked(prisma.session.deleteMany).mockRejectedValueOnce(new Error('connection lost\nforged line'));
    const logged = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    await expect(service.nightlyCleanup()).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledWith('The nightly cleanup of expired sessions failed: connection lostforged line');
    await service.nightlyCleanup();
    expect(vi.mocked(prisma.refreshToken.deleteMany).mock.calls[0][0]).toEqual({ where: { expiresAt: { lt: expect.any(Date) } } });
  });
});
