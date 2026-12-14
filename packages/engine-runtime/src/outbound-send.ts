// The send of an outgoing message, for the process that hosts the engines. A message is stored first
// (storeOutgoingMessage), then sent at once (sendNow: the API without DURABLE_SEND, the worker's automation replies) or
// queued and delivered from the `outbound-send` queue (deliverQueuedSend: the API with DURABLE_SEND=true, the worker
// with ENGINE_HOST=worker). Each process binds them to its own engine manager, send gate, event bus and realtime
// emitter; a send that settled reaches the open chats as `message:outgoing`.

import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { AppEvents, type RealtimeEmitter } from '@multiwa/core';
import { failureOf, markPendingSendFailed, markSendFailed, markStalePendingSendsFailed, sendFailure, type SendFailure } from './send-failure';
import { resolveOutboundMedia } from './outbound-media';
import { removeInboundMedia } from './inbound-media-store';
import { repeatDedupeText, SEND_TIMEOUT_MS, type SendGateService } from './send-gate.service';

const logger = new Logger('OutboundSend');

/** Delivery attempts per queued send before it is marked failed. */
export const OUTBOUND_SEND_MAX_ATTEMPTS = 3;

/**
 * A send stored pending that is older than this, and not live in this process, was cut off: its server stopped in the
 * middle of it, or an error left it unsettled. Twice SEND_TIMEOUT_MS and at least 10 minutes, as for a scheduled message
 * left `sending`: far longer than the moment the API holds a send pending before it queues it for the worker.
 */
export const INTERRUPTED_SEND_MS = Math.max(10 * 60_000, 2 * SEND_TIMEOUT_MS);

/**
 * A send left pending for longer than this is failed with no message.failed and no realtime event: a webhook about a send
 * from hours or days ago (a server that stopped long before a release that counts them) would only mislead.
 */
export const INTERRUPTED_SEND_EVENT_WINDOW_MS = 60 * 60_000;

/** The sends one sweep fails with their events; the next sweep, a minute later, goes on with the rest. */
const INTERRUPTED_SENDS_PER_SWEEP = 200;

/**
 * The sends this process took on and has not settled. Their rows can stay pending far longer than INTERRUPTED_SEND_MS
 * (an automation reply waits at the gate behind every earlier send of its profile), so the sweep leaves them.
 */
const liveSends = new Set<string>();

/**
 * Whether this process runs the engines: the engine manager sets it once it holds the engine host lock. A process that
 * waits for the lock sweeps nothing, since the sends live in the other process are not in its liveSends.
 */
let hostingEngines = false;
export function setHostingEngines(hosting: boolean): void {
  hostingEngines = hosting;
}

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

/** What a send runs with, in the process that hosts the engines. */
type SendDeps = {
  engines: { getEngine(profileId: string): unknown };
  sendGate: SendGateService;
  events: EventBus;
  realtime: Pick<RealtimeEmitter, 'emitOutgoingMessage'>;
};

/**
 * Shows a settled send (sent or failed) in the profile's open chats as `message:outgoing`, whatever sent it: its row,
 * read again unless given. Best effort: the row is already settled, and a throw out of deliverQueuedSend would send the
 * message again.
 */
export async function showOutgoing(
  realtime: SendDeps['realtime'],
  profileId: string,
  id: string,
  row?: unknown,
): Promise<void> {
  try {
    const message = row ?? (await prisma.message.findUnique({ where: { id } }));
    if (message) realtime.emitOutgoingMessage(profileId, message);
  } catch (err) {
    logger.warn(`Message ${id} not shown live: ${String((err as Error)?.message ?? err).replace(/[\r\n]/g, '')}`);
  }
}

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

/**
 * Fails a send: the row keeps the failure, and message.failed carries the error it always did, and its code, and the
 * conversation where the caller knows it.
 */
export async function failSend(
  events: EventBus,
  messageId: string,
  profileId: string,
  to: string,
  type: string,
  failure: SendFailure,
  errorMsg?: string,
  conversationId?: string,
): Promise<void> {
  await markSendFailed(messageId, failure);
  events.emit(AppEvents.MESSAGE.FAILED, {
    profileId,
    messageId,
    to,
    type,
    ...(conversationId ? { conversationId } : {}),
    error: errorMsg,
    code: failure.code,
  });
}

/**
 * Stores an outgoing message as pending, in its conversation (made on the first send to the chat) and in its lane: a
 * reply in the service window, or a cold send (classifyColdSend). The lane is classified once, by the caller, so the
 * gate, the pre-enqueue check and the cold circuit's health accounting agree.
 */
export async function storeOutgoingMessage(
  profile: { id: string; phoneNumber?: string | null },
  jid: string,
  name: string,
  type: string,
  content: any,
  isCold: boolean,
  quotedMessageId?: string,
) {
  let conversation = await prisma.conversation.findFirst({ where: { profileId: profile.id, jid } });
  if (!conversation) {
    conversation = await prisma.conversation.create({
      data: { profileId: profile.id, jid, name, type: jid.includes('@g.us') ? 'group' : 'user' },
    });
  }

  const message = await prisma.message.create({
    data: {
      profileId: profile.id,
      conversationId: conversation.id,
      messageId: `pending_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      direction: 'outgoing',
      senderJid: profile.phoneNumber || 'unknown',
      type,
      content,
      status: 'pending',
      lane: isCold ? 'cold' : 'service',
      timestamp: new Date(),
      quotedMessageId,
    },
  });
  await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: new Date() } });

  return { conversation, message };
}

/** A stored message, ready to send. */
export interface StoredSend {
  messageDbId: string;
  profileId: string;
  conversationId: string;
  jid: string;
  type: string;
  content: any;
  quotedMessageId?: string;
  isCold: boolean;
  /** The longest it may wait for the profile's earlier sends, when a caller is waiting for it (send-gate.service.ts). */
  maxWaitMs?: number;
}

/**
 * What a send came to. A message that was not sent is already failed, in its row and by message.failed, with its
 * reason logged; the caller only answers: the API with its HTTP error where there is one (`thrown`), the worker with
 * { success: false }.
 */
export type SendNowOutcome =
  | { sent: true; waMessageId?: string }
  | { sent: false; code: string; error?: string; thrown?: unknown };

/** Sends a stored message now, through the send gate. */
export async function sendNow(deps: SendDeps, m: StoredSend): Promise<SendNowOutcome> {
  liveSends.add(m.messageDbId);
  try {
    return await sendStored(deps, m);
  } finally {
    liveSends.delete(m.messageDbId);
  }
}

async function sendStored(deps: SendDeps, m: StoredSend): Promise<SendNowOutcome> {
  const fail = async (failure: SendFailure, errorMsg?: string) => {
    await failSend(deps.events, m.messageDbId, m.profileId, m.jid, m.type, failure, errorMsg, m.conversationId);
    await showOutgoing(deps.realtime, m.profileId, m.messageDbId);
  };

  // No live engine means the profile is disconnected. Nothing ever resends a pending row, so it fails visibly. Only
  // DB-generated ids reach the log; the recipient and the body never do (CodeQL js/log-injection).
  const engine = deps.engines.getEngine(m.profileId);
  if (!engine) {
    await fail(sendFailure('PROFILE_DISCONNECTED'), 'Profile not connected');
    logger.warn(`Profile ${m.profileId} is not connected; message ${m.messageDbId} marked failed`);
    return { sent: false, code: 'PROFILE_DISCONNECTED', error: 'Profile not connected' };
  }

  let result: any;
  try {
    result = await deps.sendGate.executeWithGate(
      m.profileId,
      () => dispatchToEngine(engine, m.type, m.jid, m.content, m.quotedMessageId),
      m.jid,
      m.isCold,
      repeatDedupeText(m.type, m.content),
      m.maxWaitMs,
    );
  } catch (error: any) {
    const failure = failureOf(error);
    await fail(failure, error?.message);
    // The row keeps the code in metadata.failure; the log keeps the whole send-gate body (DAILY_LIMIT_REACHED,
    // COLD_DAILY_LIMIT_REACHED, COLD_CIRCUIT_OPEN, REPEAT_SUPPRESSED, SEND_QUEUE_FULL, SEND_TIMEOUT, with its limit,
    // count or retry time), which is our own object.
    if (error instanceof HttpException) {
      logger.warn(`Send gate rejected message ${m.messageDbId}: ${JSON.stringify(error.getResponse())}`);
    } else {
      logger.error(`Failed to send message ${m.messageDbId}: ${error?.message}`);
    }
    return { sent: false, code: failure.code, error: error?.message, thrown: error };
  }

  // The engine reports most failures by returning { success: false, error } (a client not ready, a stale group id),
  // not by throwing. Without this, the message would count as sent.
  if (result?.success === false) {
    await fail(sendFailure('ENGINE_ERROR', result.error), result.error);
    logger.warn(`Engine reported send failure for ${m.messageDbId}: ${result.error}`);
    return { sent: false, code: 'ENGINE_ERROR', error: result.error || 'Engine send failed' };
  }

  const row = await markSent(m.profileId, m.messageDbId, result?.messageId);
  deps.events.emit(AppEvents.MESSAGE.SENT, {
    profileId: m.profileId,
    messageId: m.messageDbId,
    waMessageId: result?.messageId,
    to: m.jid,
    type: m.type,
    conversationId: m.conversationId,
  });
  await showOutgoing(deps.realtime, m.profileId, m.messageDbId, row);
  return { sent: true, waMessageId: result?.messageId };
}

/**
 * Delivers one queued send through the send gate, as the synchronous path does.
 * - A transient error, or a profile not connected yet, throws so BullMQ tries again; on the last attempt the message
 *   is failed instead.
 * - A daily limit (429), a media URL refused (400) and a timeout (504) fail it at once: a retry would be refused again,
 *   or, after a timeout, could send it twice.
 */
export async function deliverQueuedSend(deps: SendDeps, data: OutboundSendJob, isLastAttempt: boolean): Promise<void> {
  const { messageDbId, profileId, to, type, content, quotedMessageId } = data;
  const fail = async (failure: SendFailure, errorMsg?: string) => {
    await failSend(deps.events, messageDbId, profileId, to, type, failure, errorMsg);
    await showOutgoing(deps.realtime, profileId, messageDbId);
  };

  const engine = deps.engines.getEngine(profileId);
  if (!engine) {
    if (isLastAttempt) return fail(sendFailure('PROFILE_DISCONNECTED'), 'Profile not connected');
    throw new Error(`Profile ${profileId} not connected; retrying queued send`);
  }

  // The lane classified and stored at enqueue, so the gate's governance and the cold circuit's health accounting agree
  // with the message's stored lane.
  const laneRow = await prisma.message.findUnique({ where: { id: messageDbId }, select: { lane: true } });

  // The message is claimed, queued to pending, right before the engine call, after the gate's wait. A process that
  // stops in the middle of the send leaves it pending, and BullMQ runs the job again (a stalled job): that run finds it
  // no longer queued and fails it instead of sending it twice, since it may have gone out. A scheduled message is
  // handled the same way.
  let claimed = false;
  liveSends.add(messageDbId);
  try {
    const result = await deps.sendGate.executeWithGate(
      profileId,
      async () => {
        const claim = await prisma.message.updateMany({ where: { id: messageDbId, status: 'queued' }, data: { status: 'pending' } });
        claimed = claim.count === 1;
        return claimed ? dispatchToEngine(engine, type, to, content, quotedMessageId) : NOT_SENT;
      },
      to,
      laneRow?.lane === 'cold',
      repeatDedupeText(type, content),
    );
    if (!claimed) {
      // Failed if still pending (the sweep may have failed it first); else sent or failed by an earlier run, or deleted.
      await failInterrupted(deps, { id: messageDbId, profileId, to, type });
      return;
    }
    // The engine reports most failures by returning { success: false }. Fail it without retry: the error may be
    // ambiguous (a puppeteer timeout can still send).
    if (result?.success === false) {
      await fail(sendFailure('ENGINE_ERROR', result.error), result.error);
      return;
    }
    const row = await markSent(profileId, messageDbId, result?.messageId);
    deps.events.emit(AppEvents.MESSAGE.SENT, { profileId, messageId: messageDbId, waMessageId: result?.messageId, to, type });
    await showOutgoing(deps.realtime, profileId, messageDbId, row);
  } catch (error: any) {
    const status = error instanceof HttpException ? error.getStatus?.() : undefined;
    if (status === HttpStatus.TOO_MANY_REQUESTS) return fail(failureOf(error), 'DAILY_LIMIT_REACHED');
    if (status === HttpStatus.BAD_REQUEST) return fail(failureOf(error), error.message);
    if (status === HttpStatus.GATEWAY_TIMEOUT) return fail(failureOf(error), 'SEND_TIMEOUT');
    if (isLastAttempt) return fail(failureOf(error), error?.message);
    // Queued again, so that the next attempt can claim it.
    if (claimed) await prisma.message.updateMany({ where: { id: messageDbId, status: 'pending' }, data: { status: 'queued' } });
    throw error; // transient: BullMQ tries again, with backoff
  } finally {
    liveSends.delete(messageDbId);
  }
}

/** A send its server stopped in the middle of, as the sweep and a stalled queued job find it. */
type InterruptedSend = { id: string; profileId: string; to: string; type: string; conversationId?: string };

/**
 * Fails a send its server stopped in the middle of, with the row, message.failed and the realtime event failSend gives,
 * unless something settled it first: the sweep and a queued job run again after a restart can both find it. True when
 * it failed it.
 */
async function failInterrupted(deps: Pick<SendDeps, 'events' | 'realtime'>, m: InterruptedSend): Promise<boolean> {
  if (!(await markPendingSendFailed(m.id, sendFailure('SEND_INTERRUPTED')))) return false;
  deps.events.emit(AppEvents.MESSAGE.FAILED, {
    profileId: m.profileId,
    messageId: m.id,
    to: m.to,
    type: m.type,
    ...(m.conversationId ? { conversationId: m.conversationId } : {}),
    error: 'SEND_INTERRUPTED',
    code: 'SEND_INTERRUPTED',
  });
  await showOutgoing(deps.realtime, m.profileId, m.id);
  return true;
}

/**
 * Fails, as SEND_INTERRUPTED, every send left pending: stored more than INTERRUPTED_SEND_MS ago and not live in this
 * process, which hosts the engines. It may have gone out, so it is not sent again. A queued send is its queue's, and a
 * scheduled message its cron's. Returns how many it failed.
 */
export async function failInterruptedSends(deps: Pick<SendDeps, 'events' | 'realtime'>, now = new Date()): Promise<number> {
  if (!hostingEngines) return 0;
  // By profile, so that the (profileId, status) index finds the few pending rows among all the messages.
  const profiles = await prisma.profile.findMany({ select: { id: true } });
  const profileIds = profiles.map((p) => p.id);
  const eventsSince = new Date(now.getTime() - INTERRUPTED_SEND_EVENT_WINDOW_MS);
  // Older than the event window, but not live here: behind sends that each time out, a send can wait an hour.
  let failed = await markStalePendingSendsFailed(profileIds, eventsSince, sendFailure('SEND_INTERRUPTED'), now, [...liveSends]);
  const stuck = await prisma.message.findMany({
    where: {
      profileId: { in: profileIds },
      status: 'pending',
      direction: 'outgoing',
      // storeOutgoingMessage's placeholder, until the send takes WhatsApp's id: never a message an ack set pending.
      messageId: { startsWith: 'pending_' },
      createdAt: { lt: new Date(now.getTime() - INTERRUPTED_SEND_MS), gte: eventsSince },
      id: { notIn: [...liveSends] },
    },
    select: { id: true, profileId: true, conversationId: true, type: true, conversation: { select: { jid: true } } },
    orderBy: { createdAt: 'asc' },
    take: INTERRUPTED_SENDS_PER_SWEEP,
  });
  for (const m of stuck) {
    const send = { id: m.id, profileId: m.profileId, to: m.conversation.jid, type: m.type, conversationId: m.conversationId };
    if (await failInterrupted(deps, send)) failed++;
  }
  if (failed) logger.warn(`Failed ${failed} send(s) left pending by a server that stopped during the send, as SEND_INTERRUPTED`);
  return failed;
}

/**
 * Marks a send done, under WhatsApp's id. A chat sync that read the chat meanwhile, or the engine's echo of this send
 * read as a message this number sent, may have stored the message under that id already, and a message is stored once
 * per profile: that copy gives way, with the media it kept, since this row is the send's own.
 */
async function markSent(profileId: string, id: string, waMessageId: string | undefined) {
  const data = { ...(waMessageId ? { messageId: waMessageId } : {}), status: 'sent' };
  try {
    return await prisma.message.update({ where: { id }, data });
  } catch (err) {
    if ((err as { code?: string })?.code !== 'P2002' || !waMessageId) throw err;
    const copies = { profileId, messageId: waMessageId, NOT: { id } };
    const kept = await prisma.message.findMany({ where: copies, select: { content: true } });
    await prisma.message.deleteMany({ where: copies });
    await removeInboundMedia(kept.map((c) => (c.content as { mediaKey?: string } | null)?.mediaKey));
    return prisma.message.update({ where: { id }, data });
  }
}

/** What the gate is given when the message was not claimed: no send, so it is not counted. */
const NOT_SENT = { success: false } as const;
