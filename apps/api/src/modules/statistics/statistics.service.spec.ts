// The statistics from what Prisma answers: each organization counts its own, and the figures are of every row they
// say they are of. test/statistics.e2e-spec.ts runs the raw SQL against Postgres.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpException } from '@nestjs/common';

const db = vi.hoisted(() => ({
  profile: { findMany: vi.fn(), count: vi.fn() },
  message: { count: vi.fn(), groupBy: vi.fn() },
  contact: { count: vi.fn() },
  broadcast: { count: vi.fn(), findMany: vi.fn(), groupBy: vi.fn() },
  automation: { findMany: vi.fn() },
  organization: { findUnique: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock('@multiwa/database', () => ({ prisma: db }));

import { StatisticsService } from './statistics.service';

const service = new StatisticsService();
const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpException) => [e.getStatus(), e.message]);
const range = { startDate: new Date('2026-12-01T00:00:00Z'), endDate: new Date('2026-12-03T00:00:00Z') };
/** The values a tagged $queryRaw call was given, in order. */
const sqlValues = (call = 0) => db.$queryRaw.mock.calls[call].slice(1);

beforeEach(() => {
  for (const model of [db.profile, db.message, db.contact, db.broadcast, db.automation]) {
    for (const fn of Object.values(model)) fn.mockReset().mockResolvedValue(0);
  }
  db.organization.findUnique.mockReset().mockResolvedValue({ timezone: 'Asia/Jakarta' });
  db.$queryRaw.mockReset().mockResolvedValue([]);
});

describe('the dashboard', () => {
  it("counts the organization's profiles, and the messages, contacts and broadcasts of those only", async () => {
    db.profile.findMany.mockResolvedValue([{ id: 'p1' }, { id: 'p2' }]);
    db.profile.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
    db.message.count.mockResolvedValueOnce(40).mockResolvedValueOnce(3);
    db.contact.count.mockResolvedValue(7);
    db.broadcast.count.mockResolvedValue(2);

    expect(await service.getDashboard('org-1')).toEqual({
      profiles: { total: 2, connected: 1 },
      messages: { total: 40, today: 3 },
      contacts: { total: 7 },
      broadcasts: { total: 2 },
    });
    const ofOrg = { workspace: { organizationId: 'org-1' } };
    const ofProfiles = { profileId: { in: ['p1', 'p2'] } };
    expect(db.profile.findMany.mock.calls[0][0].where).toEqual(ofOrg);
    expect(db.profile.count.mock.calls.map(([q]) => q.where)).toEqual([ofOrg, { ...ofOrg, status: 'connected' }]);
    expect(db.message.count.mock.calls.map(([q]) => q.where)).toEqual([ofProfiles, { ...ofProfiles, timestamp: { gte: expect.any(Date) } }]);
    expect(db.contact.count.mock.calls[0][0].where).toEqual(ofProfiles);
    // Broadcasts only: a bulk batch lasts a day.
    expect(db.broadcast.count.mock.calls[0][0].where).toEqual({ ...ofProfiles, bulkBatch: null });
  });

  it("an organization without a profile counts nothing, never every organization's", async () => {
    db.profile.findMany.mockResolvedValue([]);
    await service.getDashboard('org-new');
    const none = { profileId: { in: [] } };
    for (const count of [db.message.count, db.contact.count, db.broadcast.count]) {
      for (const [query] of count.mock.calls) expect(query.where).toMatchObject(none);
    }
  });

  it("one profile when asked for, and only one of the organization's", async () => {
    db.profile.findMany.mockResolvedValue([{ id: 'p2' }]);
    await service.getDashboard('org-1', 'p2');
    const ofProfile = { workspace: { organizationId: 'org-1' }, id: 'p2' };
    expect(db.profile.findMany.mock.calls[0][0].where).toEqual(ofProfile);
    expect(db.profile.count.mock.calls.map(([q]) => q.where)).toEqual([ofProfile, { ...ofProfile, status: 'connected' }]);
    for (const count of [db.message.count, db.contact.count, db.broadcast.count]) {
      for (const [query] of count.mock.calls) expect(query.where).toMatchObject({ profileId: { in: ['p2'] } });
    }
  });

  it("counts today's messages from the midnight of the organization's time zone", async () => {
    vi.useFakeTimers({ now: new Date('2026-12-14T03:00:00Z'), toFake: ['Date'] }); // 10:00 in Jakarta, 22:00 on the 13th in New York
    try {
      db.profile.findMany.mockResolvedValue([{ id: 'p1' }]);
      db.organization.findUnique.mockResolvedValue({ timezone: 'America/New_York' });
      await service.getDashboard('org-1');
      expect(db.organization.findUnique).toHaveBeenCalledWith({ where: { id: 'org-1' }, select: { timezone: true } });
      expect(db.message.count.mock.calls[1][0].where.timestamp).toEqual({ gte: new Date('2026-12-13T05:00:00Z') });

      db.organization.findUnique.mockResolvedValue({ timezone: 'Asia/Jakarta' });
      await service.getDashboard('org-1');
      expect(db.message.count.mock.calls[3][0].where.timestamp).toEqual({ gte: new Date('2026-12-13T17:00:00Z') });
    } finally {
      vi.useRealTimers();
    }
  });

  it('without an organization: 403, and nothing is read', async () => {
    expect(await failure(service.getDashboard(undefined as unknown as string))).toEqual([403, 'Missing organization context']);
    expect(db.profile.findMany).not.toHaveBeenCalled();
  });
});

describe('message statistics', () => {
  it('counts by direction, type and status, each hour of the day, and the average per day of the range', async () => {
    db.message.count.mockResolvedValue(9);
    db.message.groupBy
      .mockResolvedValueOnce([{ direction: 'incoming', _count: { direction: 5 } }, { direction: 'outgoing', _count: { direction: 4 } }])
      .mockResolvedValueOnce([{ type: 'text', _count: { type: 9 } }])
      .mockResolvedValueOnce([{ status: 'read', _count: { status: 9 } }]);
    // Postgres answers the hour as a numeric and the count as a bigint.
    db.$queryRaw.mockResolvedValue([{ hour: '9', count: 6n }, { hour: '23', count: 3n }]);

    const stats = await service.getMessageStats('p1', range);
    expect(stats).toMatchObject({ total: 9, byDirection: { incoming: 5, outgoing: 4 }, byType: { text: 9 }, byStatus: { read: 9 }, averagePerDay: 5 });
    expect(stats.hourly).toHaveLength(24);
    expect(stats.hourly.filter((h) => h.count > 0)).toEqual([{ hour: 9, count: 6 }, { hour: 23, count: 3 }]);
    expect(db.message.count.mock.calls[0][0].where).toEqual({ profileId: 'p1', timestamp: { gte: range.startDate, lte: range.endDate } });
  });

  it('a range shorter than a day averages over one day', async () => {
    db.message.count.mockResolvedValue(4);
    db.message.groupBy.mockResolvedValue([]);
    const hour = { startDate: new Date('2026-12-01T09:00:00Z'), endDate: new Date('2026-12-01T10:00:00Z') };
    expect((await service.getMessageStats('p1', hour)).averagePerDay).toBe(4);
  });

  it.each([
    ['hour', 'YYYY-MM-DD HH24:00'],
    ['day', 'YYYY-MM-DD'],
    ['week', 'IYYY-"W"IW'],
  ] as const)('the trend by %s', async (granularity, format) => {
    db.$queryRaw.mockResolvedValue([{ period: '2026-12-01', incoming: 2n, outgoing: 1n }]);
    expect(await service.getMessageTrend('p1', range, granularity)).toEqual([{ period: '2026-12-01', incoming: 2, outgoing: 1 }]);
    expect(sqlValues()).toEqual([format, 'p1', range.startDate, range.endDate]);
  });
});

describe('contact statistics', () => {
  it('counts the tagged and the untagged, and answers the top tags and the growth Postgres counts', async () => {
    db.contact.count.mockResolvedValueOnce(10).mockResolvedValueOnce(4).mockResolvedValueOnce(2);
    db.$queryRaw
      .mockResolvedValueOnce([{ tag: 'vip', count: 3n }, { tag: 'new', count: 1n }])
      .mockResolvedValueOnce([{ date: '2026-12-01', count: 5n }]);

    expect(await service.getContactStats('p1')).toEqual({
      total: 10,
      withTags: 4,
      withoutTags: 6,
      recentlyActive: 2,
      topTags: [{ tag: 'vip', count: 3 }, { tag: 'new', count: 1 }],
      growth: [{ date: '2026-12-01', count: 5 }],
    });
    expect(sqlValues(0)).toEqual(['p1', 10]); // the profile, the top ten
    expect(db.contact.count.mock.calls[1][0].where).toEqual({ profileId: 'p1', tags: { isEmpty: false } });
  });
});

describe('broadcast statistics', () => {
  it('totals every broadcast of the profile, not the latest 50', async () => {
    const broadcasts = Array.from({ length: 60 }, (_, i) => ({ id: `b${i}`, name: `B${i}`, status: 'completed', stats: { sent: 10, delivered: 8, failed: 2 }, createdAt: new Date(0) }));
    db.broadcast.findMany.mockResolvedValue(broadcasts);
    db.broadcast.groupBy.mockResolvedValue([{ status: 'completed', _count: { status: 60 } }]);

    const stats = await service.getBroadcastStats('p1');
    expect(stats).toMatchObject({ total: 60, byStatus: { completed: 60 }, messages: { sent: 600, delivered: 480, failed: 120 }, deliveryRate: 80 });
    expect(stats.recentBroadcasts).toEqual(broadcasts.slice(0, 5));
    expect(db.broadcast.findMany.mock.calls[0][0]).not.toHaveProperty('take');
    // Broadcasts only, not bulk batches.
    expect(db.broadcast.findMany.mock.calls[0][0].where).toEqual({ profileId: 'p1', bulkBatch: null });
    expect(db.broadcast.groupBy.mock.calls[0][0].where).toEqual({ profileId: 'p1', bulkBatch: null });
  });

  it('a profile that sent nothing has a delivery rate of 0, and a broadcast without stats counts as none', async () => {
    db.broadcast.findMany.mockResolvedValue([{ id: 'b1', name: 'B', status: 'draft', stats: {}, createdAt: new Date(0) }]);
    db.broadcast.groupBy.mockResolvedValue([]);
    expect(await service.getBroadcastStats('p1')).toMatchObject({ total: 1, messages: { sent: 0, delivered: 0, failed: 0 }, deliveryRate: 0 });
  });
});

describe('automation statistics', () => {
  it('counts the active, the triggers and each trigger type, and answers the five triggered most', async () => {
    const counts = [5, undefined, 9, 1, 7, 3];
    db.automation.findMany.mockResolvedValue(
      counts.map((triggerCount, i) => ({ id: `a${i}`, name: `A${i}`, isActive: i % 2 === 0, triggerType: i < 4 ? 'keyword' : 'schedule', stats: triggerCount === undefined ? {} : { triggerCount } })),
    );

    const stats = await service.getAutomationStats('p1');
    expect(stats).toMatchObject({ total: 6, active: 3, inactive: 3, totalTriggers: 25, byType: { keyword: 4, schedule: 2 } });
    expect(stats.topAutomations).toEqual([
      { id: 'a2', name: 'A2', triggerCount: 9 },
      { id: 'a4', name: 'A4', triggerCount: 7 },
      { id: 'a0', name: 'A0', triggerCount: 5 },
      { id: 'a5', name: 'A5', triggerCount: 3 },
      { id: 'a3', name: 'A3', triggerCount: 1 },
    ]);
  });
});
