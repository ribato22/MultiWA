// DailyResetCron: at midnight WIB every profile's daily and cold counters go back to 0, until the next midnight.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: { profile: { updateMany: vi.fn(async () => ({ count: 3 })) } } }));

import { prisma } from '@multiwa/database';
import { DailyResetCron } from './daily-reset.cron';

describe('DailyResetCron', () => {
  it("zeroes every profile's counters and sets the next reset to the next midnight WIB", async () => {
    vi.useFakeTimers({ now: new Date('2026-12-13T16:59:00Z'), toFake: ['Date'] }); // 23:59 WIB
    try {
      await new DailyResetCron().handleReset();
    } finally {
      vi.useRealTimers();
    }
    expect(prisma.profile.updateMany).toHaveBeenCalledWith({
      data: { dailyMessageCount: 0, coldMessageCount: 0, dailyResetAt: new Date('2026-12-13T17:00:00Z') },
    });
  });
});
