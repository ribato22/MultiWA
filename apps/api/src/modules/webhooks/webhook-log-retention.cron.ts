// MultiWA Gateway - the nightly prune of the webhook delivery log
// apps/api/src/modules/webhooks/webhook-log-retention.cron.ts
//
// Every webhook delivery attempt, the api's and the worker's, writes a webhook_logs row, and nothing deleted them. Each
// night at 03:00 server time this deletes the rows older than WEBHOOK_LOG_RETENTION_DAYS (default 30; 0 keeps every
// row), a batch at a time: the first run on a table that grew for months must not be one long transaction.
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { prisma } from '@multiwa/database';

const DEFAULT_DAYS = 30;
const BATCH = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class WebhookLogRetentionCron {
  private readonly logger = new Logger(WebhookLogRetentionCron.name);

  // The cron library calls the job with its onComplete as the first argument, so the clock is taken here.
  @Cron('0 3 * * *')
  async nightly(): Promise<void> {
    try {
      await this.run(new Date());
    } catch (e) {
      this.logger.error(`The nightly prune of the webhook log failed: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }

  /** Deletes the rows older than the retention, and returns how many. */
  async run(now: Date): Promise<number> {
    const raw = process.env.WEBHOOK_LOG_RETENTION_DAYS?.trim();
    let days = raw ? Number(raw) : DEFAULT_DAYS;
    if (!Number.isInteger(days) || days < 0) {
      this.logger.warn(`WEBHOOK_LOG_RETENTION_DAYS is not a whole number of days; keeping ${DEFAULT_DAYS} days`);
      days = DEFAULT_DAYS;
    }
    if (days === 0) return 0;

    const cutoff = new Date(now.getTime() - days * DAY_MS);
    let deleted = 0;
    for (;;) {
      const rows = await prisma.webhookLog.findMany({ where: { createdAt: { lt: cutoff } }, select: { id: true }, take: BATCH });
      if (!rows.length) break;
      deleted += (await prisma.webhookLog.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })).count;
      if (rows.length < BATCH) break;
    }
    if (deleted) this.logger.log(`Deleted ${deleted} webhook log row(s) older than ${days} days`);
    return deleted;
  }
}
