// Why a send failed, kept on its message. `messages` has no error column, so a failed row said nothing about why: the
// reason reached a log line at best, and the message.failed webhook. Now every path that fails a message keeps
// { code, reason, at } in its metadata.failure, which the dashboard shows and the API returns with the message.
import { HttpException } from '@nestjs/common';
import { prisma } from '@multiwa/database';

/** Why a message was not sent. */
export interface SendFailure {
  /**
   * A send-gate code (SEND_GATE_REJECTIONS: DAILY_LIMIT_REACHED, COLD_DAILY_LIMIT_REACHED, COLD_CIRCUIT_OPEN,
   * REPEAT_SUPPRESSED, SEND_QUEUE_FULL, SEND_TIMEOUT), MEDIA_URL_REFUSED or MEDIA_URL_UNAVAILABLE, PROFILE_DISCONNECTED, ACK_ERROR
   * (WhatsApp failed it after the send), INVALID_REQUEST, ENGINE_ERROR (the engine refused or threw), or SEND_INTERRUPTED
   * (a send whose server stopped during it).
   */
  code: string;
  /** What happened, in words; at most 500 characters. */
  reason: string;
}

const REASONS: Record<string, string> = {
  DAILY_LIMIT_REACHED: "The profile's daily message limit was reached",
  COLD_DAILY_LIMIT_REACHED: 'The daily limit for messages that start a conversation was reached',
  COLD_CIRCUIT_OPEN: 'Messages that start a conversation are paused after failed deliveries',
  REPEAT_SUPPRESSED: 'The same text went to this chat moments ago',
  SEND_QUEUE_FULL: "The profile's earlier sends would have held it too long; it was refused, not sent",
  SEND_TIMEOUT: 'WhatsApp did not confirm the send in time; it may still arrive',
  PROFILE_DISCONNECTED: 'The profile is not connected',
  ACK_ERROR: 'WhatsApp reported that the message failed',
  ENGINE_ERROR: 'The WhatsApp engine did not send it',
  SEND_INTERRUPTED: 'The server stopped during the send; it may have gone out, so it was not sent again',
};

const MAX_REASON = 500;
const CODE = /^[A-Z][A-Z0-9_]*$/;

/** The failure with this code, in the words given or the code's own. */
export function sendFailure(code: string, reason?: string | null): SendFailure {
  const text = reason?.trim() || REASONS[code] || code;
  return { code, reason: text.slice(0, MAX_REASON) };
}

/** The failure an error thrown by a send stands for: a send-gate rejection by its code, a 400 as INVALID_REQUEST, the rest as ENGINE_ERROR. */
export function failureOf(error: unknown): SendFailure {
  if (error instanceof HttpException) {
    const body = error.getResponse() as string | { error?: unknown; message?: unknown };
    const message = typeof body === 'string' ? body : body?.message;
    const text = Array.isArray(message) ? message.join('; ') : typeof message === 'string' ? message : undefined;
    const code = typeof body === 'object' && typeof body?.error === 'string' && CODE.test(body.error) ? body.error : undefined;
    if (code) return sendFailure(code, REASONS[code] ?? text);
    if (error.getStatus() === 400) return sendFailure('INVALID_REQUEST', text);
  }
  return sendFailure('ENGINE_ERROR', (error as Error)?.message);
}

/** metadata.failure as written: the failure and when. */
const failurePatch = (failure: SendFailure, at: Date) =>
  JSON.stringify({ failure: { code: failure.code, reason: failure.reason.slice(0, MAX_REASON), at: at.toISOString() } });

/** Marks the message failed, keeping the failure in metadata.failure beside the rest of its metadata, in one statement. */
export async function markSendFailed(id: string, failure: SendFailure, at = new Date()): Promise<void> {
  await prisma.$executeRaw`UPDATE messages SET status = 'failed', metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ${failurePatch(failure, at)}::jsonb WHERE id = ${id}`;
}

/** As markSendFailed, while the message is still pending: false when something settled it first. */
export async function markPendingSendFailed(id: string, failure: SendFailure, at = new Date()): Promise<boolean> {
  const marked = await prisma.$executeRaw`UPDATE messages SET status = 'failed', metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ${failurePatch(failure, at)}::jsonb WHERE id = ${id} AND status = 'pending'`;
  return marked > 0;
}

/**
 * As markPendingSendFailed, at once and with no event, for every send of these profiles still pending under its
 * placeholder id that was stored before `before`, but the ones in `live`. Returns how many rows it marked.
 */
export async function markStalePendingSendsFailed(profileIds: string[], before: Date, failure: SendFailure, at = new Date(), live: string[] = []): Promise<number> {
  let marked = 0;
  // One profile at a time, so that each update finds its rows through the (profileId, status) index.
  for (const profileId of profileIds) {
    marked += await prisma.$executeRaw`UPDATE messages SET status = 'failed', metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ${failurePatch(failure, at)}::jsonb WHERE "profileId" = ${profileId} AND status = 'pending' AND direction = 'outgoing' AND starts_with("messageId", 'pending_') AND "createdAt" < ${before} AND id <> ALL(${live}::text[])`;
  }
  return marked;
}

/** As markSendFailed, for the message an ack names by its WhatsApp id (an ack error). Returns how many rows it marked. */
export async function markAckFailed(waMessageId: string, at = new Date()): Promise<number> {
  return prisma.$executeRaw`UPDATE messages SET status = 'failed', metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ${failurePatch(sendFailure('ACK_ERROR'), at)}::jsonb WHERE "messageId" = ${waMessageId}`;
}
