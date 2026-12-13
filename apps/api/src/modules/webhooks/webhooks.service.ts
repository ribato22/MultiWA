// MultiWA Gateway - Webhooks Service
// apps/api/src/modules/webhooks/webhooks.service.ts

import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { randomBytes } from 'crypto';
import { deliverWebhook } from '@multiwa/engine-runtime';
import { CreateWebhookDto, UpdateWebhookDto } from './dto';

@Injectable()
export class WebhooksService {
  // Create webhook endpoint
  async create(dto: CreateWebhookDto) {
    const secret = randomBytes(32).toString('hex');
    
    return prisma.webhook.create({
      data: {
        profileId: dto.profileId,
        url: dto.url,
        events: dto.events,
        secret,
        enabled: true,
        headers: dto.headers || {},
      },
    });
  }

  // List a profile's webhooks. Prisma reads an undefined filter as none: without the profile, every organization's.
  async findAll(profileId: string) {
    if (!profileId) throw new ForbiddenException('Missing profileId');
    return prisma.webhook.findMany({
      where: { profileId },
      include: { profile: { select: { id: true, displayName: true } } },
    });
  }

  // Get webhook by ID
  async findOne(id: string) {
    const webhook = await prisma.webhook.findUnique({ where: { id } });
    if (!webhook) throw new NotFoundException('Webhook not found');
    return webhook;
  }

  // Update webhook
  async update(id: string, dto: UpdateWebhookDto) {
    await this.findOne(id);
    return prisma.webhook.update({
      where: { id },
      data: dto,
    });
  }

  // Delete webhook
  async delete(id: string) {
    await this.findOne(id);
    await prisma.webhook.delete({ where: { id } });
    return { success: true };
  }

  // Test webhook delivery
  async testDelivery(id: string) {
    const webhook = await this.findOne(id);
    
    const testPayload = {
      test: true,
      message: 'This is a test webhook delivery from MultiWA Gateway',
      timestamp: new Date().toISOString(),
    };

    // The attempt a delivery makes (signed, through the SSRF guard, logged), so a test passes when a delivery would.
    const attempt = await deliverWebhook(webhook, 'test', testPayload);
    if (attempt.success) return { success: true, message: 'Test webhook delivered successfully' };
    return { success: false, message: attempt.statusCode === null ? attempt.response : `Webhook delivery failed: ${attempt.statusCode}` };
  }
}
