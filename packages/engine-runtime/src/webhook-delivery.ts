// MultiWA Gateway - One webhook delivery attempt
// packages/engine-runtime/src/webhook-delivery.ts
//
// The worker's deliveries and the API's test delivery both make this attempt, so a receiver checks both the same way:
// the SDKs' verifiers sign this body with the webhook's secret.

import { createHmac } from 'crypto';
import { prisma } from '@multiwa/database';
import { safeFetch } from './webhook-safety';

/** The most of an answer an attempt reads and logs: a target that streams without end fills neither memory nor the log. */
export const MAX_WEBHOOK_ANSWER_CHARS = 64 * 1024;

export interface DeliverableWebhook {
  id: string;
  url: string;
  secret: string;
  profileId: string;
  headers: unknown;
}

/** What an attempt came to, as its WebhookLog row says: `statusCode` is null when no answer came, and `error` says why. */
export interface WebhookAttempt {
  statusCode: number | null;
  success: boolean;
  response: string | null;
  error?: unknown;
}

/** How long an attempt waits for an answer: WEBHOOK_TIMEOUT_MS, 30 s by default. */
export function webhookTimeoutMs(): number {
  const ms = parseInt(process.env.WEBHOOK_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 30000;
}

/** The start of an answer, read no further than MAX_WEBHOOK_ANSWER_CHARS; null when it cannot be read. */
async function answerOf(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      text += decoder.decode(chunk.value, { stream: true });
      if (text.length >= MAX_WEBHOOK_ANSWER_CHARS) break;
    }
  } catch {
    return null;
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return text.slice(0, MAX_WEBHOOK_ANSWER_CHARS);
}

/**
 * Posts `event` with `payload` to the webhook, signed, through the SSRF guard (no redirect is followed), and logs the
 * attempt with `logPayload` (by default the payload). Never throws for the target: the attempt says what happened.
 */
export async function deliverWebhook(
  webhook: DeliverableWebhook,
  event: string,
  payload: unknown,
  logPayload: unknown = payload,
): Promise<WebhookAttempt> {
  const log = async (attempt: WebhookAttempt) => {
    const { statusCode, success, response } = attempt;
    await prisma.webhookLog.create({ data: { webhookId: webhook.id, event, payload: logPayload as any, statusCode, success, response } });
    return attempt;
  };
  const body = JSON.stringify({ event, timestamp: new Date().toISOString(), profileId: webhook.profileId, data: payload });
  const signature = createHmac('sha256', webhook.secret).update(body).digest('hex');
  let response: Response;
  try {
    response = await safeFetch(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MultiWA-Signature': `sha256=${signature}`,
        'X-MultiWA-Event': event,
        ...((webhook.headers as Record<string, string>) || {}),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(webhookTimeoutMs()),
    });
  } catch (error) {
    // No answer: the URL was refused, the connection failed, or the attempt timed out.
    return log({ statusCode: null, success: false, response: error instanceof Error ? error.message : 'Unknown error', error });
  }
  return log({ statusCode: response.status, success: response.ok, response: await answerOf(response) });
}
