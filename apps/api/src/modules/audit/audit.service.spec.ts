// The audit log list loads, and says it loaded, a bounded page whatever `limit` and `offset` it is given, and its action
// filter is a prefix of the text typed, where a %, an _ or a \ is that character, no wildcard. Every read is of one
// organization: Prisma reads an undefined filter as none.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HttpException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: { auditLog: { findMany: vi.fn(), count: vi.fn(), create: vi.fn(), groupBy: vi.fn() }, $queryRaw: vi.fn() } }));

import { prisma } from '@multiwa/database';
import { AuditService } from './audit.service';

const db = prisma as any;

describe('AuditService.query', () => {
  beforeEach(() => {
    db.auditLog.findMany.mockReset().mockResolvedValue([]);
    db.auditLog.count.mockReset().mockResolvedValue(0);
  });

  it.each([[undefined, 50], [20, 20], [100_000, 1000], [0.5, 50]])('a limit of %s loads and answers a page of %i', async (limit, take) => {
    const res = await new AuditService().query({ organizationId: 'o1', limit });
    expect(db.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: 'o1' }, take }));
    expect(res.limit).toBe(take);
  });

  it('lists the actions that start with the prefix typed', async () => {
    await new AuditService().query({ organizationId: 'o1', action: 'auth' });
    expect(db.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: 'o1', action: { startsWith: 'auth' } } }));
  });

  it("lists the actions that start with the prefix typed: a prefix's %, _ and \\ are no wildcards", async () => {
    await new AuditService().query({ organizationId: 'o1', action: '50%_off\\' });
    expect(db.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: 'o1', action: { startsWith: '50\\%\\_off\\\\' } } }));
    expect(db.auditLog.count).toHaveBeenCalledWith({ where: { organizationId: 'o1', action: { startsWith: '50\\%\\_off\\\\' } } });
  });
});

const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpException) => [e.getStatus(), e.message]);

describe('AuditService: one organization only', () => {
  beforeEach(() => {
    db.auditLog.findMany.mockReset().mockResolvedValue([]);
    db.auditLog.count.mockReset().mockResolvedValue(0);
    db.auditLog.groupBy.mockReset().mockResolvedValue([]);
    db.$queryRaw.mockReset().mockResolvedValue([]);
  });

  it("without an organization: 403, and not every organization's log", async () => {
    expect(await failure(new AuditService().query({ organizationId: undefined as unknown as string }))).toEqual([403, 'Missing organization context']);
    expect(await failure(new AuditService().getSummary(''))).toEqual([403, 'Missing organization context']);
    expect([db.auditLog.findMany, db.auditLog.groupBy, db.$queryRaw].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it('filters by user, resource and time, and pages from a whole offset of 0 or more', async () => {
    const startDate = new Date('2026-12-01T00:00:00Z');
    const endDate = new Date('2026-12-02T00:00:00Z');
    const res = await new AuditService().query({ organizationId: 'o1', userId: 'u1', resourceType: 'profile', resourceId: 'p1', startDate, endDate, offset: 40 });
    expect(db.auditLog.findMany.mock.calls[0][0]).toMatchObject({
      where: { organizationId: 'o1', userId: 'u1', resourceType: 'profile', resourceId: 'p1', timestamp: { gte: startDate, lte: endDate } },
      skip: 40,
      orderBy: { timestamp: 'desc' },
    });
    expect(res.offset).toBe(40);
    for (const [offset, skip] of [[-5, 0], [2.7, 2], [Number.NaN, 0], [undefined, 0]] as const) {
      db.auditLog.findMany.mockClear();
      expect((await new AuditService().query({ organizationId: 'o1', offset })).offset).toBe(skip);
      expect(db.auditLog.findMany.mock.calls[0][0].skip).toBe(skip);
    }
  });
});

describe('AuditService.getSummary', () => {
  const NOW = new Date('2026-12-13T10:00:00Z');
  const DAY = 24 * 60 * 60 * 1000;
  const since = () => db.auditLog.groupBy.mock.calls[0][0].where.timestamp.gte as Date;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    db.auditLog.groupBy.mockReset().mockResolvedValue([]);
    db.$queryRaw.mockReset().mockResolvedValue([]);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts each action and each category, and each day, over the days asked for', async () => {
    db.auditLog.groupBy.mockResolvedValue([
      { action: 'auth.login', _count: { action: 5 } },
      { action: 'auth.logout', _count: { action: 2 } },
      { action: 'profile.create', _count: { action: 1 } },
    ]);
    db.$queryRaw.mockResolvedValue([{ date: '2026-12-12', count: 8n }]);
    expect(await new AuditService().getSummary('o1', 7)).toEqual({
      byAction: [{ action: 'auth.login', count: 5 }, { action: 'auth.logout', count: 2 }, { action: 'profile.create', count: 1 }],
      byCategory: { auth: 7, profile: 1 },
      daily: [{ date: '2026-12-12', count: 8 }],
      totalLogs: 8,
    });
    expect(db.auditLog.groupBy.mock.calls[0][0].where.organizationId).toBe('o1');
    expect(since().getTime()).toBe(NOW.getTime() - 7 * DAY);
    expect(db.$queryRaw.mock.calls[0].slice(1)).toEqual(['o1', since()]);
  });

  it.each([
    [undefined, 30],
    [Number.NaN, 30],
    [0, 30],
    [-3, 30],
    [0.5, 30],
    [1, 1],
    [7.9, 7],
    [1_000_000_000, 3650],
  ])('%s days reads back %i days', async (days, span) => {
    await new AuditService().getSummary('o1', days as number);
    expect(Math.round((NOW.getTime() - since().getTime()) / DAY)).toBe(span);
  });
});

describe('AuditService.log and fromRequest', () => {
  it('writes the entry, with no metadata as {}', async () => {
    db.auditLog.create.mockReset().mockResolvedValue({ id: 'a1' });
    await new AuditService().log({ action: 'auth.login', userId: 'u1', organizationId: 'o1', ip: '203.0.113.9' });
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'auth.login', userId: 'u1', organizationId: 'o1', metadata: {}, ip: '203.0.113.9', timestamp: expect.any(Date) });
  });

  // Without its organization, a row is in no organization's log.
  it("takes the user, their organization, the address and the browser from a request, the proxy's address when Fastify has none", () => {
    expect(AuditService.fromRequest({ user: { id: 'u1', organizationId: 'o1' }, ip: '203.0.113.9', headers: { 'user-agent': 'UA' } })).toEqual({
      userId: 'u1',
      organizationId: 'o1',
      ip: '203.0.113.9',
      userAgent: 'UA',
    });
    expect(AuditService.fromRequest({ headers: { 'x-forwarded-for': '198.51.100.7' } })).toEqual({ userId: undefined, organizationId: undefined, ip: '198.51.100.7', userAgent: undefined });
  });
});
