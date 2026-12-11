// MultiWA Gateway - GDPR Compliance Controller
// apps/api/src/modules/accounts/gdpr.controller.ts

import { Body, Controller, Get, Delete, Req, UseGuards, Logger, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ADMIN_ROLES, ANY_ROLES } from '../auth/roles';
import { ApiAuthErrors, ApiNotFound } from '../../common/decorators/api-responses';
import { prisma } from '@multiwa/database';
import { AuthService } from '../auth/auth.service';
import { PasswordConfirmDto } from '../auth/dto';
import { AuditAction, AuditService } from '../audit/audit.service';

/**
 * GDPR-compliant data export and account deletion endpoints.
 * Enables users to exercise their "Right to Access" and "Right to Erasure".
 */
@ApiTags('GDPR / Privacy')
@ApiBearerAuth()
@ApiAuthErrors()
@UseGuards(JwtAuthGuard)
@Controller('account')
export class GdprController {
  private readonly logger = new Logger(GdprController.name);

  constructor(
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Right to Access — Export all personal data as JSON.
   * Returns user profile, messages, contacts, automations,
   * and audit logs associated with the authenticated user.
   */
  @Get('export')
  @Roles(...ADMIN_ROLES)
  @ApiOperation({
    summary: 'Export all personal data (GDPR Art. 15)',
    description:
      "Returns a JSON archive of the authenticated user: profile (secrets excluded), messages, contacts, automations, audit logs, notifications, push subscriptions, sessions, profiles, and the organization's customers with their links and notes, plus summary statistics.",
  })
  @ApiResponse({ status: 200, description: 'JSON archive of all user data' })
  async exportData(@Req() req: any) {
    const userId = req.user.id;
    const organizationId = req.user.organizationId;
    this.logger.log(`GDPR data export requested by user ${userId}`);

    // Gather all user-related data in parallel
    const [user, auditLogs, pushSubscriptions, notifications, sessions, customers] =
      await Promise.all([
        // User profile (exclude secrets)
        prisma.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
            isActive: true,
            preferences: true,
            twoFactorEnabled: true,
            organizationId: true,
            lastLoginAt: true,
            createdAt: true,
            updatedAt: true,
            // Exclude: passwordHash, twoFactorSecret, backupCodes
          },
        }),

        // Audit logs
        prisma.auditLog.findMany({
          where: { userId },
          select: {
            id: true,
            action: true,
            resourceType: true,
            resourceId: true,
            metadata: true,
            ip: true,
            userAgent: true,
            timestamp: true,
          },
          orderBy: { timestamp: 'desc' },
          take: 5000,
        }),

        // Push subscriptions
        prisma.pushSubscription.findMany({
          where: { userId },
          select: {
            id: true,
            endpoint: true,
            userAgent: true,
            createdAt: true,
          },
        }),

        // Notifications
        prisma.notification.findMany({
          where: { userId },
          select: {
            id: true,
            type: true,
            title: true,
            body: true,
            isRead: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 5000,
        }),

        // Sessions
        prisma.session.findMany({
          where: { userId },
          select: {
            id: true,
            ipAddress: true,
            userAgent: true,
            lastActiveAt: true,
            createdAt: true,
          },
        }),

        // The organization's customers, with their links, notes and tags
        prisma.customer.findMany({
          where: { organizationId },
          select: {
            id: true,
            externalId: true,
            displayName: true,
            tags: true,
            manualFields: true,
            lastLookupAt: true,
            createdAt: true,
            updatedAt: true,
            links: { select: { id: true, phone: true, linkedByUserId: true, linkedByApiKeyId: true, lastUsedAt: true, createdAt: true } },
            notes: { select: { id: true, body: true, authorUserId: true, authorApiKeyId: true, createdAt: true, updatedAt: true } },
          },
        }),
      ]);

    // Get organization workspaces → profiles → profile-dependent data
    const workspaces = await prisma.workspace.findMany({
      where: { organizationId },
      select: { id: true, name: true },
    });
    const workspaceIds = workspaces.map((w) => w.id);

    const profiles = await prisma.profile.findMany({
      where: { workspaceId: { in: workspaceIds } },
      select: {
        id: true,
        displayName: true,
        phoneNumber: true,
        status: true,
        createdAt: true,
      },
    });
    const profileIds = profiles.map((p) => p.id);

    // Fetch profile-dependent data
    const [messages, contacts, automations] = await Promise.all([
      profileIds.length > 0
        ? prisma.message.findMany({
            where: { profileId: { in: profileIds } },
            select: {
              id: true,
              messageId: true,
              senderJid: true,
              direction: true,
              type: true,
              content: true,
              status: true,
              timestamp: true,
            },
            orderBy: { timestamp: 'desc' },
            take: 10000,
          })
        : [],

      profileIds.length > 0
        ? prisma.contact.findMany({
            where: { profileId: { in: profileIds } },
            select: {
              id: true,
              name: true,
              phone: true,
              whatsappName: true,
              tags: true,
              createdAt: true,
            },
          })
        : [],

      profileIds.length > 0
        ? prisma.automation.findMany({
            where: { profileId: { in: profileIds } },
            select: {
              id: true,
              name: true,
              triggerType: true,
              isActive: true,
              createdAt: true,
            },
          })
        : [],
    ]);

    const exportData = {
      exportedAt: new Date().toISOString(),
      gdprArticle: 'Art. 15 — Right of Access',
      user,
      statistics: {
        totalMessages: messages.length,
        totalContacts: contacts.length,
        totalAutomations: automations.length,
        totalAuditLogs: auditLogs.length,
        totalNotifications: notifications.length,
        totalPushSubscriptions: pushSubscriptions.length,
        totalSessions: sessions.length,
        totalProfiles: profiles.length,
        totalCustomers: customers.length,
      },
      profiles,
      messages,
      contacts,
      automations,
      customers,
      auditLogs,
      notifications,
      pushSubscriptions,
      sessions,
    };

    this.logger.log(`GDPR export completed for user ${userId}: ${JSON.stringify(exportData.statistics)}`);
    return exportData;
  }

  /**
   * Right to Erasure — Delete account and all associated data.
   * This action is IRREVERSIBLE. Cascade-deletes all user data.
   */
  @Delete('delete')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Roles(...ANY_ROLES)
  @ApiOperation({
    summary: 'Delete account and all data (GDPR Art. 17)',
    description:
      "Irreversibly erases the authenticated user and their push subscriptions, notifications, sessions, API keys, and role assignments; remaining data cascades via FK constraints. Asks for the user's password, as DELETE /auth/account does. The organization's audit log keeps its rows, which no longer name the user, and records the erasure.",
  })
  @ApiResponse({ status: 200, description: 'Account and all data permanently deleted' })
  @ApiResponse({ status: 400, description: 'Password incorrect' })
  @ApiResponse({ status: 403, description: 'An owner: owners delete their account with DELETE /auth/account' })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiNotFound('User')
  async deleteAccount(@Req() req: any, @Body() body: PasswordConfirmDto) {
    const userId = req.user?.id;
    // Fail closed: every deleteMany below filters by { userId }. With an undefined
    // userId, Prisma drops the filter (WHERE 1=1) and would erase EVERY user's push
    // subscriptions/notifications/sessions/API keys. The auth guard already
    // guarantees a user id, but this operation is IRREVERSIBLE, so we double-check.
    if (!userId) {
      throw new UnauthorizedException('Authenticated user id is required');
    }
    // Before anything is erased: this keeps the user's organization, which an owner's erasure would leave without its
    // owner. An owner's account goes with the organization, through DELETE /auth/account.
    if (req.user.role === 'owner') {
      throw new ForbiddenException('An owner deletes their account with DELETE /auth/account, which deletes the organization too');
    }
    // As DELETE /auth/account: the password again, so a stolen token or an unattended session cannot erase the account.
    await this.auth.confirmPassword(userId, body?.password ?? '');
    this.logger.warn(`GDPR account deletion requested by user ${userId}`);

    // The audit log is the organization's record, and keeps its rows: deleting the user sets their userId to null
    // (onDelete: SetNull), so none names them. The erasure is recorded before anything goes: no record, no erasure.
    await this.audit.log({
      ...AuditService.fromRequest(req),
      action: AuditAction.ACCOUNT_DELETE,
      organizationId: req.user.organizationId,
      resourceType: 'user',
      resourceId: userId,
      metadata: { role: req.user.role },
    });

    const deletionLog: Record<string, number> = {};

    // 1. Push subscriptions
    const pushResult = await prisma.pushSubscription.deleteMany({ where: { userId } });
    deletionLog.pushSubscriptions = pushResult.count;

    // 2. Notifications
    const notifResult = await prisma.notification.deleteMany({ where: { userId } });
    deletionLog.notifications = notifResult.count;

    // 3. Sessions
    const sessionResult = await prisma.session.deleteMany({ where: { userId } });
    deletionLog.sessions = sessionResult.count;

    // 4. API keys
    const apiKeyResult = await prisma.apiKey.deleteMany({ where: { userId } });
    deletionLog.apiKeys = apiKeyResult.count;

    // 5. User roles
    const roleResult = await prisma.userRole.deleteMany({ where: { userId } });
    deletionLog.userRoles = roleResult.count;

    // 6. Delete user record (other data cascades via FK constraints)
    await prisma.user.delete({ where: { id: userId } });
    deletionLog.user = 1;

    this.logger.warn(`GDPR account deletion completed for user ${userId}: ${JSON.stringify(deletionLog)}`);

    return {
      success: true,
      gdprArticle: 'Art. 17 — Right to Erasure',
      deletedAt: new Date().toISOString(),
      deletionSummary: deletionLog,
      message: 'Your account and all associated data have been permanently deleted.',
    };
  }
}
