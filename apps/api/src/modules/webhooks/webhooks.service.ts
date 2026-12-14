// MultiWA Gateway - Webhooks Service
// apps/api/src/modules/webhooks/webhooks.service.ts

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { randomBytes } from 'crypto';
import { deliverWebhook, logKeptInFull, policedLogPayload } from '@multiwa/engine-runtime';
import { CreateWebhookDto, DELIVERIES_MAX_LIMIT, UpdateWebhookDto } from './dto';

const DELIVERIES_DEFAULT_LIMIT = 50;
/** The start of a target's answer that the deliveries list and a redelivery show; the log keeps up to 64 KB of it. */
const SHOWN_ANSWER_CHARS = 1000;
const answerStart = (answer: string | null) => (answer && answer.length > SHOWN_ANSWER_CHARS ? answer.slice(0, SHOWN_ANSWER_CHARS) : answer);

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

  /**
   * The webhook's delivery attempts, the latest first, as its WebhookLog rows keep them (WEBHOOK_LOG_RETENTION_DAYS).
   * `redeliverable` says whether the log kept the payload that was sent, which a redelivery needs.
   */
  async listDeliveries(id: string, q: { limit?: number; cursor?: string }) {
    await this.findOne(id);
    const take = Math.min(Math.max(Number(q.limit) || DELIVERIES_DEFAULT_LIMIT, 1), DELIVERIES_MAX_LIMIT);
    // The cursor is the last row of the previous page, one of this webhook's.
    const known = q.cursor
      ? await prisma.webhookLog.findFirst({ where: { id: q.cursor, webhookId: id }, select: { id: true, createdAt: true } })
      : null;
    if (q.cursor && !known) throw new BadRequestException('Invalid cursor');
    const rows = await prisma.webhookLog.findMany({
      where: {
        webhookId: id,
        // Keyset paging in (createdAt, id) order, as the orderBy sorts the rows.
        ...(known ? { OR: [{ createdAt: { lt: known.createdAt } }, { createdAt: known.createdAt, id: { lt: known.id } }] } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    return {
      deliveries: page.map((row) => ({
        id: row.id,
        event: row.event,
        statusCode: row.statusCode,
        success: row.success,
        response: answerStart(row.response),
        payload: row.payload,
        redeliverable: logKeptInFull(row.payload),
        createdAt: row.createdAt,
      })),
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  }

  /**
   * Sends a logged delivery's event and payload to the webhook again, once, as a delivery attempt is made (signed, through
   * the SSRF guard, logged as a new row), and answers what the target said. To the webhook's URL and headers of now.
   */
  async redeliver(id: string, deliveryId: string) {
    const webhook = await this.findOne(id);
    const row = await prisma.webhookLog.findFirst({ where: { id: deliveryId, webhookId: id } });
    if (!row) throw new NotFoundException('Delivery not found');
    if (!logKeptInFull(row.payload)) {
      throw new ConflictException(
        'The log did not keep this delivery\'s payload in full (WEBHOOK_LOG_PAYLOAD_MAX_BYTES), so it cannot be sent again',
      );
    }
    const attempt = await deliverWebhook(webhook, row.event, row.payload, policedLogPayload(row.payload));
    return { success: attempt.success, statusCode: attempt.statusCode, response: answerStart(attempt.response) };
  }
}
