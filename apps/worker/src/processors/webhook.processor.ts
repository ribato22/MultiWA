// apps/worker/src/processors/webhook.processor.ts
import { Job } from 'bullmq';
import { prisma } from '@multiwa/database';
import { Counter } from 'prom-client';
import { deliverWebhook, policedLogPayload } from '@multiwa/engine-runtime';

/** Delivery attempts, for the worker's /metrics (main.ts registers it). */
export const webhookDeliveriesTotal = new Counter({
  name: 'multiwa_webhook_deliveries_total',
  help: 'Webhook delivery attempts: delivered (a 2xx), failed (no answer, or not a 2xx: retried), skipped (event not subscribed, or webhook gone or off)',
  labelNames: ['outcome'] as const,
  registers: [],
});
// From 0: an increase(...) alert never fires on a series' first count.
for (const outcome of ['delivered', 'failed', 'skipped'] as const) webhookDeliveriesTotal.inc({ outcome }, 0);

/** Events given up on: the last attempt failed, so the URL never got them (main.ts counts them, and registers it). */
export const webhookEventsDroppedTotal = new Counter({
  name: 'multiwa_webhook_events_dropped_total',
  help: 'Webhook events given up on after the last attempt (WEBHOOK_RETRY_ATTEMPTS) failed',
  registers: [],
});

export interface WebhookJob {
  webhookId: string;
  event: string;
  payload: any;
}

export class WebhookProcessor {
  async process(job: Job<WebhookJob>) {
    const { webhookId, event, payload } = job.data;

    // Get webhook (schema model: Webhook)
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId },
    });

    // Deleted or switched off since the event was queued: nothing to try again, for hours, and then count as dropped.
    if (!webhook || !webhook.enabled) {
      webhookDeliveriesTotal.inc({ outcome: 'skipped' });
      return { skipped: true, reason: 'Webhook not found or disabled' };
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
