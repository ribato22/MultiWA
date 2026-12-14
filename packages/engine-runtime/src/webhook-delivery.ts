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

/** The message text fields that WEBHOOK_LOG_PAYLOAD_MAX_BYTES cuts in a logged payload, and the mark a cut one ends with. */
const LOG_TEXT_FIELDS = ['body', 'text', 'caption', 'message'];
const CUT_MARK = '…[truncated]';

/**
 * A payload as the WebhookLog keeps it, by WEBHOOK_LOG_PAYLOAD_MAX_BYTES:
 *   0  -> {} (no payload)
 *   -1 -> the full payload
 *   N  -> each message text field cut to N characters (default 512)
 * A deployment that must keep no message text in its webhook log sets it to 0.
 */
export function policedLogPayload(payload: any): any {
  const max = parseInt(process.env.WEBHOOK_LOG_PAYLOAD_MAX_BYTES ?? '512', 10);
  if (max === 0) return {};
  if (Number.isNaN(max) || max < 0) return payload;
  const clone = { ...(payload || {}) };
  for (const key of LOG_TEXT_FIELDS) {
    if (typeof clone[key] === 'string' && clone[key].length > max) {
      clone[key] = clone[key].slice(0, max) + CUT_MARK;
    }
  }
  return clone;
}

/**
 * Whether a logged payload is the payload that was sent, so it can be sent again: the log kept one (every event's payload
 * names its profile, so an empty one was left out) and cut none of its text.
 */
export function logKeptInFull(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const fields = payload as Record<string, unknown>;
  if (Object.keys(fields).length === 0) return false;
  return !LOG_TEXT_FIELDS.some((key) => typeof fields[key] === 'string' && (fields[key] as string).endsWith(CUT_MARK));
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
