// MultiWA Gateway - Overdue-backup alert
// apps/api/src/modules/messages/backup-overdue.cron.ts
//
// When the newest complete backup (common/last-backup.ts) is over BACKUP_ALERT_HOURS old, the organization that runs
// this server is told once a day until a backup completes: the bell for its owners and admins, and WhatsApp to the
// alarm numbers (quietAlarmNotify) of its profiles. A server that never completed a backup with scripts/backup.sh
// hears nothing.

import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { prisma } from '@multiwa/database';
import { lastBackupAt } from '../../common/last-backup';
import { serverOrganization } from '../auth/server-owner';
import { NotificationsService, NotificationType } from '../notifications/notifications.service';
import { MessagesService } from './messages.service';
import { sendOpsAlert } from './ops-alert';
import { formatDuration, formatLocal } from './quiet-profile';

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_HOURS = 26; // a backup a night, and time for it to run
const KIND = 'backup_overdue';

@Injectable()
export class BackupOverdueCron {
  private readonly logger = new Logger(BackupOverdueCron.name);
  private readonly hours = this.alertHours();
  // The last alert. The bell's rows keep it across a restart; this also counts one whose bell nobody could get.
  private toldAt = new Date(0);

  constructor(
    private readonly messages: MessagesService,
    private readonly notifications: NotificationsService,
  ) {}

  // The cron library calls the job with its onComplete as the first argument, so the clock is taken here.
  @Cron('*/15 * * * *')
  tick(): Promise<void> {
    return this.check(new Date());
  }

  async check(now: Date): Promise<void> {
    if (!this.hours) return;
    const last = await lastBackupAt();
    if (!last || now.getTime() - last.getTime() <= this.hours * HOUR_MS) return;
    // An alert within the last day counts, if it was about this backup and not an older one.
    const since = new Date(Math.max(last.getTime(), now.getTime() - 24 * HOUR_MS));
    if (this.toldAt > since) return;

    try {
      const org = await serverOrganization();
      if (!org) return;
      const told = await prisma.notification.findFirst({
        where: { type: NotificationType.SYSTEM, createdAt: { gt: since }, metadata: { path: ['kind'], equals: KIND } },
        select: { createdAt: true },
      });
      if (told) {
        this.toldAt = told.createdAt;
        return;
      }
      const profiles = await prisma.profile.findMany({ where: { workspace: { organizationId: org.id } }, select: { settings: true } });
      const text =
        `MultiWA alert: the newest backup of this server finished at ${formatLocal(last, org.timezone)} (${org.timezone}), ` +
        `${formatDuration(now.getTime() - last.getTime())} ago. ` +
        "Every backup since then failed or did not run: check the backup job's log on the server.";
      await this.notifications.createForOrg(org.id, NotificationType.SYSTEM, 'Backup overdue', text, { kind: KIND }, ['owner', 'admin']);
      this.toldAt = now;
      await sendOpsAlert(this.messages, this.logger, {
        what: 'Overdue-backup alert',
        organizationId: org.id,
        excludeProfileId: '', // about the server, not a profile: any connected profile may send it
        ownPhone: null,
        recipients: profiles.flatMap((p) => (p.settings as { quietAlarmNotify?: string[] } | null)?.quietAlarmNotify ?? []),
        text,
      });
    } catch (e) {
      this.logger.warn(`Overdue-backup check failed: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }

  private alertHours(): number {
    const raw = process.env.BACKUP_ALERT_HOURS?.trim();
    const hours = raw ? Number(raw) : DEFAULT_HOURS;
    if (hours >= 0) return hours;
    this.logger.warn(`BACKUP_ALERT_HOURS is not a number of hours; using ${DEFAULT_HOURS}`);
    return DEFAULT_HOURS;
  }
}
