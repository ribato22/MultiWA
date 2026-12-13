// The queued send (the `outbound-send` queue), for the process that hosts the engines: the API with DURABLE_SEND=true,
// or the worker with ENGINE_HOST=worker. Each binds it to its own engine manager, send gate and event bus.

import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { AppEvents } from '@multiwa/core';
import { failureOf, markSendFailed, sendFailure, type SendFailure } from './send-failure';
import { resolveOutboundMedia } from './outbound-media';
import { repeatDedupeText, type SendGateService } from './send-gate.service';

const logger = new Logger('OutboundSend');

/** Delivery attempts per queued send before it is marked failed. */
export const OUTBOUND_SEND_MAX_ATTEMPTS = 3;

/** A job on the `outbound-send` queue: a message row already stored as queued. */
export interface OutboundSendJob {
  messageDbId: string;
  profileId: string;
  to: string;
  type: string;
  content: any;
  quotedMessageId?: string;
}

type EventBus = { emit(event: string, ...values: unknown[]): unknown };

/**
 * Hands a message to the engine by its type. A media URL is downloaded here first, so the engine gets the bytes and
 * never fetches a URL itself (outbound-media.ts).
 */
export async function dispatchToEngine(engine: any, type: string, jid: string, content: any, quotedMessageId?: string): Promise<any> {
  const engineContent = ['image', 'video', 'audio', 'document'].includes(type) ? await resolveOutboundMedia(content) : content;
  switch (type) {
    case 'text':
      return engine.sendText(jid, engineContent.text, { quotedMessageId });
    case 'image':
      return engine.sendImage(jid, engineContent);
    case 'video':
      return engine.sendVideo(jid, engineContent);
    case 'audio':
      return engine.sendAudio(jid, engineContent);
    case 'document':
      return engine.sendDocument(jid, engineContent);
    case 'location':
      return engine.sendLocation(jid, content);
    case 'contact':
      return engine.sendContact(jid, content);
    case 'poll':
      return engine.sendPoll(jid, content);
    case 'reaction':
      return engine.sendReaction(content.messageId, content.emoji);
    default:
      logger.warn(`Unknown message type: ${type}`);
      return engine.sendText(jid, JSON.stringify(content));
  }
}

/** Fails a send: the row keeps the failure, and message.failed carries the error it always did, and its code. */
export async function failSend(
  events: EventBus,
  messageId: string,
  profileId: string,
  to: string,
  type: string,
  failure: SendFailure,
  errorMsg?: string,
): Promise<void> {
  await markSendFailed(messageId, failure);
  events.emit(AppEvents.MESSAGE.FAILED, { profileId, messageId, to, type, error: errorMsg, code: failure.code });
}

/**
 * Delivers one queued send through the send gate, as the synchronous path does.
 * - A transient error, or a profile not connected yet, throws so BullMQ tries again; on the last attempt the message
 *   is failed instead.
 * - A daily limit (429), a media URL refused (400) and a timeout (504) fail it at once: a retry would be refused again,
 *   or, after a timeout, could send it twice.
 */
export async function deliverQueuedSend(
  deps: { engines: { getEngine(profileId: string): unknown }; sendGate: SendGateService; events: EventBus },
  data: OutboundSendJob,
  isLastAttempt: boolean,
): Promise<void> {
  const { messageDbId, profileId, to, type, content, quotedMessageId } = data;
  const fail = (failure: SendFailure, errorMsg?: string) => failSend(deps.events, messageDbId, profileId, to, type, failure, errorMsg);

  const engine = deps.engines.getEngine(profileId);
  if (!engine) {
    if (isLastAttempt) return fail(sendFailure('PROFILE_DISCONNECTED'), 'Profile not connected');
    throw new Error(`Profile ${profileId} not connected; retrying queued send`);
  }

  // The lane classified and stored at enqueue, so the gate's governance and the cold circuit's health accounting agree
  // with the message's stored lane.
  const laneRow = await prisma.message.findUnique({ where: { id: messageDbId }, select: { lane: true } });

  try {
    const result = await deps.sendGate.executeWithGate(
      profileId,
      () => dispatchToEngine(engine, type, to, content, quotedMessageId),
      to,
      laneRow?.lane === 'cold',
      repeatDedupeText(type, content),
    );
    // The engine reports most failures by returning { success: false }. Fail it without retry: the error may be
    // ambiguous (a puppeteer timeout can still send).
    if (result?.success === false) {
      await fail(sendFailure('ENGINE_ERROR', result.error), result.error);
      return;
    }
    await prisma.message.update({
      where: { id: messageDbId },
      data: { ...(result?.messageId ? { messageId: result.messageId } : {}), status: 'sent' },
    });
    deps.events.emit(AppEvents.MESSAGE.SENT, { profileId, messageId: messageDbId, waMessageId: result?.messageId, to, type });
  } catch (error: any) {
    const status = error instanceof HttpException ? error.getStatus?.() : undefined;
    if (status === HttpStatus.TOO_MANY_REQUESTS) return fail(failureOf(error), 'DAILY_LIMIT_REACHED');
    if (status === HttpStatus.BAD_REQUEST) return fail(failureOf(error), error.message);
    if (status === HttpStatus.GATEWAY_TIMEOUT) return fail(failureOf(error), 'SEND_TIMEOUT');
    if (isLastAttempt) return fail(failureOf(error), error?.message);
    throw error; // transient: BullMQ tries again, with backoff
  }
}
