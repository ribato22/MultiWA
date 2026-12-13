// MultiWA Gateway API - Notifications Service
// apps/api/src/modules/notifications/notifications.service.ts
// The bell's reads, over the Notifier the worker shares, which writes the notifications and sends their email and push.

import { Injectable } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { Notifier, NotificationType } from '@multiwa/engine-runtime';
import { pageOffset, pageSize } from '../../common/page-size';

export { NotificationType };

@Injectable()
export class NotificationsService extends Notifier {
  /**
   * Get notifications for a user
   */
  async getAll(userId: string, options?: { unreadOnly?: boolean; limit?: number; offset?: number }) {
    const { unreadOnly = false, limit, offset = 0 } = options || {};

    const where: any = { userId };
    if (unreadOnly) {
      where.isRead = false;
    }

    const [notifications, total] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: pageSize(limit),
        skip: pageOffset(offset),
      }),
      prisma.notification.count({ where }),
    ]);

    return { notifications, total };
  }

  /**
   * Get unread count
   */
  async getUnreadCount(userId: string): Promise<number> {
    return prisma.notification.count({
      where: { userId, isRead: false },
    });
  }

  /**
   * Mark a single notification as read
   */
  async markAsRead(notificationId: string, userId: string) {
    return prisma.notification.updateMany({
      where: { id: notificationId, userId },
      data: { isRead: true },
    });
  }

  /**
   * Mark all notifications as read for a user
   */
  async markAllAsRead(userId: string) {
    return prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });
  }

  /**
   * Delete a single notification
   */
  async delete(notificationId: string, userId: string) {
    return prisma.notification.deleteMany({
      where: { id: notificationId, userId },
    });
  }

  /**
   * Clear all notifications for a user
   */
  async clearAll(userId: string) {
    return prisma.notification.deleteMany({
      where: { userId },
    });
  }
}
