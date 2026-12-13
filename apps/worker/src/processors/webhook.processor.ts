// apps/worker/src/processors/webhook.processor.ts
import { Job } from 'bullmq';
import { prisma } from '@multiwa/database';
import { Counter } from 'prom-client';
import { deliverWebhook } from '@multiwa/engine-runtime';

/** Delivery attempts, for the worker's /metrics (main.ts registers it). */
export const webhookDeliveriesTotal = new Counter({
  name: 'multiwa_webhook_deliveries_total',
  help: 'Webhook delivery attempts: delivered (a 2xx), failed (no answer, or not a 2xx: retried), skipped (event not subscribed)',
  labelNames: ['outcome'] as const,
  registers: [],
});
// From 0: an increase(...) alert never fires on a series' first count.
for (const outcome of ['delivered', 'failed', 'skipped'] as const) webhookDeliveriesTotal.inc({ outcome }, 0);

export interface WebhookJob {
  webhookId: string;
  event: string;
  payload: any;
}

/**
 * Apply the WebhookLog PII policy. WEBHOOK_LOG_PAYLOAD_MAX_BYTES:
 *   0  -> store {} (omit payload entirely)
 *   -1 -> store the full payload (no redaction)
 *   N  -> truncate common message-body fields to N characters (default 512)
 * A deployment that must keep no message text in its webhook log should set this to 0.
 */
function policedLogPayload(payload: any): any {
  const max = parseInt(process.env.WEBHOOK_LOG_PAYLOAD_MAX_BYTES ?? '512', 10);
  if (max === 0) return {};
  if (Number.isNaN(max) || max < 0) return payload;
  const clone = { ...(payload || {}) };
  for (const key of ['body', 'text', 'caption', 'message']) {
    if (typeof clone[key] === 'string' && clone[key].length > max) {
      clone[key] = clone[key].slice(0, max) + '…[truncated]';
    }
  }
  return clone;
}

export class WebhookProcessor {
  async process(job: Job<WebhookJob>) {
    const { webhookId, event, payload } = job.data;

    // Get webhook (schema model: Webhook)
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId },
    });

    if (!webhook || !webhook.enabled) {
      throw new Error('Webhook not found or disabled');
    }

    // Check if event is subscribed
    if (!webhook.events.includes(event) && !webhook.events.includes('*')) {
      webhookDeliveriesTotal.inc({ outcome: 'skipped' });
      return { skipped: true, reason: 'Event not subscribed' };
    }

    // The signed POST through the SSRF guard, and its WebhookLog row (@multiwa/engine-runtime's deliverWebhook, which the
    // API's test delivery makes too).
    const attempt = await deliverWebhook(webhook, event, payload, policedLogPayload(payload));
    webhookDeliveriesTotal.inc({ outcome: attempt.success ? 'delivered' : 'failed' });
    // No answer (the URL was refused, the connection failed, or the attempt timed out), or not a 2xx: BullMQ retries the job.
    if (attempt.statusCode === null) throw attempt.error;
    if (!attempt.success) throw new Error(`Webhook returned ${attempt.statusCode}`);
    return { success: true, status: attempt.statusCode };
  }
}
