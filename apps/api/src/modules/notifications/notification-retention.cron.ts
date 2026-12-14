// MultiWA Gateway - the nightly prune of the bell's notifications
// apps/api/src/modules/notifications/notification-retention.cron.ts
//
// Every incoming message writes a notification for each active user of its organization, and nothing deleted them.
// Each night at 03:30 server time this deletes the ones older than NOTIFICATION_RETENTION_DAYS (default 30; 0 keeps
// every one), a batch at a time, as the webhook log's prune does (webhook-log-retention.cron.ts).
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { prisma } from '@multiwa/database';

const DEFAULT_DAYS = 30;
const BATCH = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class NotificationRetentionCron {
  private readonly logger = new Logger(NotificationRetentionCron.name);

  // The cron library calls the job with its onComplete as the first argument, so the clock is taken here.
  @Cron('30 3 * * *')
  async nightly(): Promise<void> {
    try {
      await this.run(new Date());
    } catch (e) {
      this.logger.error(`The nightly prune of the notifications failed: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }

  /** Deletes the notifications older than the retention, read or not, and returns how many. */
  async run(now: Date): Promise<number> {
    const raw = process.env.NOTIFICATION_RETENTION_DAYS?.trim();
    let days = raw ? Number(raw) : DEFAULT_DAYS;
    if (!Number.isInteger(days) || days < 0) {
      this.logger.warn(`NOTIFICATION_RETENTION_DAYS is not a whole number of days; keeping ${DEFAULT_DAYS} days`);
      days = DEFAULT_DAYS;
    }
    if (days === 0) return 0;

    const cutoff = new Date(now.getTime() - days * DAY_MS);
    let deleted = 0;
    for (;;) {
      const rows = await prisma.notification.findMany({ where: { createdAt: { lt: cutoff } }, select: { id: true }, take: BATCH });
      if (!rows.length) break;
      deleted += (await prisma.notification.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })).count;
      if (rows.length < BATCH) break;
    }
    if (deleted) this.logger.log(`Deleted ${deleted} notification(s) older than ${days} days`);
    return deleted;
  }
}
