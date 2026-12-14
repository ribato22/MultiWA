// DailyResetCron: every 15 minutes, the profiles whose reset is due get their daily and cold counters back to 0, and
// their next reset at the next midnight of their organization's time zone. A profile not due is left alone.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: { profile: { findMany: vi.fn(), updateMany: vi.fn() } } }));

import { prisma } from '@multiwa/database';
import { DailyResetCron } from './daily-reset.cron';

const inZone = (id: string, timezone?: string) => ({ id, workspace: timezone ? { organization: { timezone } } : null });
const NOW = new Date('2026-12-14T05:00:00Z'); // 00:00 in New York, 12:00 in Jakarta, 10:30 in Kolkata
const due = { OR: [{ dailyResetAt: null }, { dailyResetAt: { lte: NOW } }] };

describe('DailyResetCron', () => {
  beforeEach(() => {
    vi.mocked(prisma.profile.findMany).mockReset();
    vi.mocked(prisma.profile.updateMany).mockReset().mockResolvedValue({ count: 1 } as any);
  });

  it('reads only the profiles whose reset is due, with their organization’s time zone', async () => {
    vi.mocked(prisma.profile.findMany).mockResolvedValue([]);
    await new DailyResetCron().resetDue(NOW);
    expect(prisma.profile.findMany).toHaveBeenCalledWith({
      where: due,
      select: { id: true, workspace: { select: { organization: { select: { timezone: true } } } } },
    });
    expect(prisma.profile.updateMany).not.toHaveBeenCalled();
  });

  it("resets each due profile until its organization's next midnight, one write per zone, only while still due", async () => {
    vi.mocked(prisma.profile.findMany).mockResolvedValue([
      inZone('ny-1', 'America/New_York'),
      inZone('kol-1', 'Asia/Kolkata'),
      inZone('ny-2', 'America/New_York'),
      inZone('loose'), // outside any organization: Asia/Jakarta
    ] as any);
    await new DailyResetCron().resetDue(NOW);

    const counters = (dailyResetAt: string) => ({ dailyMessageCount: 0, coldMessageCount: 0, dailyResetAt: new Date(dailyResetAt) });
    expect(vi.mocked(prisma.profile.updateMany).mock.calls.map(([args]) => args)).toEqual([
      { where: { id: { in: ['ny-1', 'ny-2'] }, ...due }, data: counters('2026-12-15T05:00:00Z') },
      { where: { id: { in: ['kol-1'] }, ...due }, data: counters('2026-12-14T18:30:00Z') },
      { where: { id: { in: ['loose'] }, ...due }, data: counters('2026-12-14T17:00:00Z') },
    ]);
  });

  it('runs every 15 minutes, on its own clock', async () => {
    vi.mocked(prisma.profile.findMany).mockResolvedValue([]);
    const cron = new DailyResetCron();
    const resetDue = vi.spyOn(cron, 'resetDue');
    await cron.tick();
    expect(resetDue).toHaveBeenCalledWith(expect.any(Date));
  });
});
