// MultiWA Gateway - Notifier
// packages/engine-runtime/src/notifier.ts
// Writes the bell's notifications and sends their email and push. apps/api extends it (NotificationsService, which
// adds the bell's reads); apps/worker injects it for the engine events of worker mode.

import { Injectable, Logger } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { EmailService } from './email.service';
import { PushService } from './push.service';
import { NotificationType } from './notification-type';

export interface CreateNotificationDto {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  metadata?: Record<string, any>;
}

@Injectable()
export class Notifier {
  protected readonly logger = new Logger(this.constructor.name);

  constructor(
    private readonly emailService: EmailService,
    private readonly pushService: PushService,
  ) {}

  /**
   * Create a notification and optionally send via enabled channels
   */
  async create(dto: CreateNotificationDto) {
    const notification = await prisma.notification.create({
      data: {
        userId: dto.userId,
        type: dto.type,
        title: dto.title,
        body: dto.body,
        metadata: dto.metadata || undefined,
      },
    });

    this.logger.debug(`Notification created: [${dto.type}] ${dto.title} for user ${dto.userId}`);

    // Fire-and-forget: send email if user has it enabled
    this.sendEmailIfEnabled(dto.userId, dto.title, dto.body).catch(err =>
      this.logger.warn(`Email notification failed: ${err.message}`),
    );

    // Fire-and-forget: send push notification if user has subscriptions
    this.sendPushIfEnabled(dto.userId, dto.title, dto.body, dto.metadata).catch(err =>
      this.logger.warn(`Push notification failed: ${err.message}`),
    );

    return notification;
  }

  /**
   * Create notifications for all users in an organization, or only for those of the `roles` given (an alert only an
   * owner or admin can act on). A user whose notification cannot be written does not stop the others.
   */
  async createForOrg(orgId: string, type: NotificationType, title: string, body: string, metadata?: Record<string, any>, roles?: string[]) {
    const users = await prisma.user.findMany({
      where: { organizationId: orgId, isActive: true, ...(roles ? { role: { in: roles } } : {}) },
      select: { id: true, email: true, preferences: true },
    });

    const notifications = [];
    for (const user of users) {
      if (!this.isNotificationEnabled(user.preferences as any, type)) continue;
      try {
        notifications.push(await this.create({ userId: user.id, type, title, body, metadata }));
      } catch (err) {
        this.logger.warn(`Notification create failed: ${(err as Error).message}`);
      }
    }

    return notifications;
  }

  /**
   * Check if a notification type is enabled in user preferences
   */
  private isNotificationEnabled(preferences: any, type: NotificationType): boolean {
    if (!preferences || typeof preferences !== 'object') return true;

    switch (type) {
      case NotificationType.MESSAGE:
        return preferences.notifyOnMessage !== false;
      case NotificationType.CONNECTION:
        return preferences.notifyOnConnect !== false;
      case NotificationType.DISCONNECTION:
        return preferences.notifyOnDisconnect !== false;
      default:
        return true;
    }
  }

  /**
   * Send email notification if user has email channel enabled
   */
  private async sendEmailIfEnabled(userId: string, title: string, body: string) {
    if (!this.emailService.enabled) return;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, preferences: true },
    });

    if (!user?.email) return;

    // Opt-in: Settings shows email off until the user turns it on, so a user who never did gets none.
    const prefs = (user.preferences as any) || {};
    if (prefs.emailNotifications !== true) return;

    await this.emailService.send({
      to: user.email,
      subject: `[MultiWA] ${title}`,
      text: body,
    });
  }

  /**
   * Send push notification if user has push enabled
   */
  private async sendPushIfEnabled(userId: string, title: string, body: string, metadata?: Record<string, any>) {
    if (!this.pushService.enabled) return;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { preferences: true },
    });

    const prefs = (user?.preferences as any) || {};
    if (prefs.pushNotifications === false) return;

    await this.pushService.sendPush(userId, title, body, metadata);
  }
}
