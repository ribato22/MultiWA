// apps/worker/src/processors/webhook.processor.ts
import { Job } from 'bullmq';
import { createPrismaClient } from '@multiwa/database';
import * as crypto from 'crypto';
import { Counter } from 'prom-client';
import { safeFetch } from '@multiwa/engine-runtime';

const prisma = createPrismaClient();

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
 * Generate HMAC signature for the canonical webhook body.
 */
function generateHmacSignature(body: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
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

/**
 * Delivery timeout per attempt. WEBHOOK_TIMEOUT_MS (default 30s).
 */
function webhookTimeoutMs(): number {
  const v = parseInt(process.env.WEBHOOK_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : 30000;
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

    const logPayload = policedLogPayload(payload);
    // One WebhookLog row per attempt.
    const log = (statusCode: number | null, success: boolean, response: string | null) =>
      prisma.webhookLog.create({ data: { webhookId, event, payload: logPayload as any, statusCode, success, response } });

    let response: Response;
    try {
      // Canonical signed body — MUST match webhooks.service.ts so the SDK
      // verifiers (X-MultiWA-Signature) keep working.
      const body = JSON.stringify({
        event,
        timestamp: new Date().toISOString(),
        profileId: webhook.profileId,
        data: payload,
      });
      const signature = generateHmacSignature(body, webhook.secret);
      const customHeaders = (webhook.headers as Record<string, string>) || {};

      // SSRF guard: safeFetch blocks internal/metadata targets, when the URL is checked and again on the address it
      // dials (opt out per-deploy with WEBHOOK_ALLOW_PRIVATE_TARGETS=true). A redirect is refused, so a 3xx cannot
      // bounce the request to an internal host.
      response = await safeFetch(webhook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MultiWA-Signature': `sha256=${signature}`,
          'X-MultiWA-Event': event,
          ...customHeaders,
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(webhookTimeoutMs()),
      });
    } catch (error) {
      // No answer: the URL was refused, the connection failed, or the attempt timed out. BullMQ retries the job.
      webhookDeliveriesTotal.inc({ outcome: 'failed' });
      await log(null, false, error instanceof Error ? error.message : 'Unknown error');
      throw error;
    }

    const responseText = await response.text().catch((): null => null);
    webhookDeliveriesTotal.inc({ outcome: response.ok ? 'delivered' : 'failed' });
    await log(response.status, response.ok, responseText);
    if (!response.ok) {
      throw new Error(`Webhook returned ${response.status}`);
    }
    return { success: true, status: response.status };
  }
}
