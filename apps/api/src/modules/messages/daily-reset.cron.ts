// MultiWA Gateway - Daily Send-Counter Reset Cron
// apps/api/src/modules/messages/daily-reset.cron.ts
//
// Each profile's daily and cold counters go back to 0 at the midnight of its organization's time zone. Every 15
// minutes, the cron resets the profiles whose dailyResetAt has passed and sets their next reset from their
// organization's zone: every zone's midnight falls on a quarter hour, +05:30 and +05:45 too. SendGateService resets
// lazily on the same boundary for a send in the minutes before the cron runs.

import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { prisma } from '@multiwa/database';
import { ORG_TIME_ZONE, nextLocalMidnight, timeZoneOf } from '@multiwa/engine-runtime';

@Injectable()
export class DailyResetCron {
  private readonly logger = new Logger(DailyResetCron.name);

  // The cron library calls the job with its `onComplete` as the first argument, so the schedule sits on this wrapper
  // and the reset takes its clock explicitly.
  @Cron('*/15 * * * *')
  tick(): Promise<void> {
    return this.resetDue(new Date());
  }

  async resetDue(now: Date): Promise<void> {
    const due = { OR: [{ dailyResetAt: null }, { dailyResetAt: { lte: now } }] };
    const profiles = await prisma.profile.findMany({ where: due, select: { id: true, ...ORG_TIME_ZONE } });
    const byZone = new Map<string, string[]>();
    for (const p of profiles) {
      const zone = timeZoneOf(p);
      byZone.set(zone, [...(byZone.get(zone) ?? []), p.id]);
    }
    for (const [zone, ids] of byZone) {
      const resetAt = nextLocalMidnight(now, zone);
      // Still due when written: a send gate that reset one meanwhile has counted sends since, which stay.
      const res = await prisma.profile.updateMany({
        where: { id: { in: ids }, ...due },
        data: { dailyMessageCount: 0, coldMessageCount: 0, dailyResetAt: resetAt },
      });
      this.logger.log(
        `Daily message counters reset for ${res.count} profile(s) in ${zone.replace(/[\r\n]/g, '')}; next reset ${resetAt.toISOString()}`,
      );
    }
  }
}
