// MultiWA Gateway API - Push Notification Service
// packages/engine-runtime/src/push.service.ts
// Shared by apps/api (notifications) and apps/worker (engine). SettingsService is
// injected optionally via the 'SETTINGS_SERVICE' token where a module provides it.

import { BadRequestException, Injectable, Logger, OnModuleInit, Inject, Optional } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import * as webpush from 'web-push';
import { assertWebhookUrlSafe, guardedAgent, WebhookUrlError } from './webhook-safety';

// The VAPID subject tells a push service how to reach whoever sends the pushes
// (RFC 8292). MultiWA owns no domain, so it names its repository. Keys generated
// before stored `mailto:admin@multiwa.id`, on a domain nobody owns; that subject is
// replaced like a missing one.
const VAPID_SUBJECT = 'https://github.com/ribato22/MultiWA';
const UNOWNED_VAPID_SUBJECT = 'mailto:admin@multiwa.id';

/**
 * A browser's push service is a public https host. Any other endpoint is refused, whatever
 * WEBHOOK_ALLOW_PRIVATE_TARGETS says: the server would otherwise post to an address of the caller's choosing.
 */
export async function assertPushEndpointSafe(endpoint: string): Promise<void> {
  const url = await assertWebhookUrlSafe(endpoint, { allowPrivate: false });
  if (!url.startsWith('https:')) throw new WebhookUrlError('Push endpoint must use https');
}

export interface PushSubscriptionPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

@Injectable()
export class PushService implements OnModuleInit {
  private readonly logger = new Logger(PushService.name);
  private isConfigured = false;

  @Optional()
  @Inject('SETTINGS_SERVICE')
  private settingsService: any;

  async onModuleInit() {
    await this.configure();
  }

  /**
   * Configure VAPID details from DB or auto-generate
   */
  private async configure() {
    try {
      let vapidConfig = this.settingsService
        ? await this.settingsService.get('vapid')
        : null;

      this.logger.log(`VAPID config from DB: ${vapidConfig ? 'found' : 'not found'}`);

      if (!vapidConfig) {
        // Auto-generate VAPID keys
        const keys = webpush.generateVAPIDKeys();
        vapidConfig = {
          publicKey: keys.publicKey,
          privateKey: keys.privateKey,
          subject: VAPID_SUBJECT,
        };

        // Save to DB
        if (this.settingsService) {
          await this.settingsService.set('vapid', vapidConfig);
          this.logger.log('Generated and saved new VAPID keys');
        }
      } else if (!vapidConfig.subject || vapidConfig.subject === UNOWNED_VAPID_SUBJECT) {
        vapidConfig = { ...vapidConfig, subject: VAPID_SUBJECT };
        if (this.settingsService) await this.settingsService.set('vapid', vapidConfig);
      }

      this.logger.log(`VAPID publicKey (first 20 chars): ${vapidConfig.publicKey?.substring(0, 20)}...`);

      webpush.setVapidDetails(
        vapidConfig.subject,
        vapidConfig.publicKey,
        vapidConfig.privateKey,
      );

      this.isConfigured = true;
      this.logger.log('Web Push configured with VAPID keys');
    } catch (err) {
      this.logger.error(`Failed to configure Web Push: ${(err as Error).message}`);
      this.logger.error((err as Error).stack);
    }
  }

  /**
   * Get the VAPID public key (needed by frontend to subscribe)
   */
  async getVapidPublicKey(): Promise<string | null> {
    if (!this.settingsService) return null;
    const vapidConfig = await this.settingsService.get('vapid');
    return vapidConfig?.publicKey || null;
  }

  /**
   * Save a push subscription for a user
   */
  async subscribe(userId: string, subscription: PushSubscriptionPayload, userAgent?: string): Promise<void> {
    try {
      await assertPushEndpointSafe(subscription?.endpoint);
    } catch (err) {
      if (err instanceof WebhookUrlError) throw new BadRequestException('Push endpoint must be an https URL on a public host');
      throw err;
    }
    await prisma.pushSubscription.upsert({
      where: { endpoint: subscription.endpoint },
      update: {
        userId,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        userAgent,
      },
      create: {
        userId,
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        userAgent,
      },
    });

    this.logger.log(`Push subscription saved for user ${userId}`);
  }

  /**
   * Remove a push subscription
   */
  async unsubscribe(userId: string, endpoint: string): Promise<void> {
    await prisma.pushSubscription.deleteMany({
      where: { userId, endpoint },
    });
    this.logger.log(`Push subscription removed for user ${userId}`);
  }

  /**
   * Get all subscriptions for a user
   */
  async getSubscriptions(userId: string) {
    return prisma.pushSubscription.findMany({
      where: { userId },
      select: { id: true, endpoint: true, userAgent: true, createdAt: true },
    });
  }

  /**
   * Check if a user has any push subscriptions
   */
  async hasSubscription(userId: string): Promise<boolean> {
    const count = await prisma.pushSubscription.count({ where: { userId } });
    return count > 0;
  }

  get enabled(): boolean {
    return this.isConfigured;
  }

  /**
   * Send a push notification to all of a user's subscriptions
   */
  async sendPush(userId: string, title: string, body: string, data?: Record<string, any>): Promise<number> {
    if (!this.isConfigured) {
      this.logger.debug('Push skipped — not configured');
      return 0;
    }

    const subscriptions = await prisma.pushSubscription.findMany({
      where: { userId },
    });

    if (subscriptions.length === 0) return 0;

    const payload = JSON.stringify({
      title,
      body,
      icon: '/favicon.png',
      badge: '/favicon.png',
      data: { url: '/dashboard', ...data },
      timestamp: Date.now(),
    });

    let sent = 0;
    for (const sub of subscriptions) {
      try {
        await assertPushEndpointSafe(sub.endpoint); // kept when refused: a DNS failure is no reason to delete it
        const result = await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payload,
          { agent: guardedAgent('https:', false) }, // checks the address dialed, not only the one checked above
        );
        this.logger.log(`Push result for ${sub.endpoint.substring(0, 60)}: status=${result.statusCode}`);
        sent++;
      } catch (err: any) {
        // If subscription expired or invalid (410 Gone, 404), remove it
        if (err.statusCode === 410 || err.statusCode === 404) {
          await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
          this.logger.debug(`Removed expired push subscription: ${sub.endpoint.substring(0, 50)}...`);
        } else {
          this.logger.warn(`Push failed for ${sub.endpoint.substring(0, 50)}: statusCode=${err.statusCode}, message=${err.message}, body=${err.body || 'none'}`);
        }
      }
    }

    this.logger.debug(`Push sent to ${sent}/${subscriptions.length} subscriptions for user ${userId}`);
    return sent;
  }

  /**
   * Send push with full diagnostics — used by the test endpoint
   */
  async sendPushWithDiagnostics(userId: string, title: string, body: string, data?: Record<string, any>) {
    const diagnostics: any = {
      success: false,
      isConfigured: this.isConfigured,
      timestamp: new Date().toISOString(),
      subscriptions: [],
      results: [],
      vapidPublicKey: null,
    };

    // Get VAPID public key for comparison
    try {
      const vapidConfig = this.settingsService
        ? await this.settingsService.get('vapid')
        : null;
      diagnostics.vapidPublicKey = vapidConfig?.publicKey?.substring(0, 30) + '...';
    } catch {}

    if (!this.isConfigured) {
      diagnostics.error = 'Web Push not configured — VAPID keys missing or invalid';
      return diagnostics;
    }

    const subscriptions = await prisma.pushSubscription.findMany({
      where: { userId },
    });

    diagnostics.subscriptionCount = subscriptions.length;
    if (subscriptions.length === 0) {
      diagnostics.error = 'No push subscriptions found for this user';
      diagnostics.message = 'No subscriptions found';
      return diagnostics;
    }

    const payload = JSON.stringify({
      title,
      body,
      icon: '/favicon.png',
      badge: '/favicon.png',
      data: { url: '/dashboard', ...data },
      timestamp: Date.now(),
    });

    let sent = 0;
    for (const sub of subscriptions) {
      const subDiag: any = {
        endpointPrefix: sub.endpoint.substring(0, 80) + '...',
        p256dhPrefix: sub.p256dh.substring(0, 20) + '...',
        createdAt: sub.createdAt,
      };

      try {
        await assertPushEndpointSafe(sub.endpoint);
        const result = await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payload,
          { agent: guardedAgent('https:', false) }, // checks the address dialed, not only the one checked above
        );
        // The status only: the answer's headers and body are the push service's, not the caller's to read.
        subDiag.status = result.statusCode;
        subDiag.success = true;
        sent++;

        this.logger.log(`Push diagnostic: status=${result.statusCode}, endpoint=${sub.endpoint.substring(0, 60)}`);
      } catch (err: any) {
        subDiag.success = false;
        subDiag.error = err.message;
        subDiag.statusCode = err.statusCode;

        this.logger.error(`Push diagnostic error: ${err.statusCode || 'unknown'} — ${err.message}`);

        if (err.statusCode === 410 || err.statusCode === 404) {
          await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
          subDiag.cleaned = true;
        }
      }

      diagnostics.results.push(subDiag);
    }

    diagnostics.success = sent > 0;
    diagnostics.sent = sent;
    diagnostics.message = sent > 0 ? `Sent to ${sent} device(s)` : 'All push deliveries failed';
    return diagnostics;
  }
}
