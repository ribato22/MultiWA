// MultiWA Gateway - Enhanced Messages Service
// apps/api/src/modules/messages/messages.service.ts

import { Injectable, NotFoundException, BadRequestException, HttpException, HttpStatus, Inject, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Queue } from 'bullmq';
import { prisma } from '@multiwa/database';
import { INBOUND_MEDIA_TYPES, inboundMediaStore, removeInboundMedia } from '@multiwa/engine-runtime';
import {
  SendTextDto,
  SendImageDto,
  SendVideoDto,
  SendAudioDto,
  SendDocumentDto,
  SendLocationDto,
  SendContactDto,
  SendReactionDto,
  SendReplyDto,
  SendPollDto,
} from './dto';
import { EngineManagerService } from '../profiles/engine-manager.service';
import {
  SendGateService,
  reportSendGateRejection,
  classifyColdSend,
  effectiveCapForLane,
  isColdCircuitBlocking,
  COLD_CIRCUIT_COOLDOWN_MS,
  isSystemMessageType,
  markSendFailed,
  sendFailure,
  deliverQueuedSend,
  sendNow,
  showOutgoing,
  storeOutgoingMessage,
  outboundContent,
  recipientJid,
  ORG_TIME_ZONE,
  timeZoneOf,
} from '@multiwa/engine-runtime';
import { isWhatsAppRecipient, REALTIME_EMITTER, type RealtimeEmitter } from '@multiwa/core';
import {
  OUTBOUND_SEND_QUEUE,
  OUTBOUND_SEND_MAX_ATTEMPTS,
  OutboundSendJob,
  isDurableSend,
} from './outbound-send';
import { isWorkerEngine } from '../../common/engine-host';
import { clampMessagePage, pageOffset } from '../../common/page-size';
import { queryDate } from '../../common/query-date';
import { EngineCommandsService } from '../engine-commands/engine-commands.service';

/** Why the scheduled-message cron could not send this content for its type, or null when it can. */
export function scheduledContentProblem(type: string, content: unknown): string | null {
  const fields = content !== null && typeof content === 'object' ? (content as Record<string, unknown>) : {};
  // The cron and the engines take an empty string as nothing, as a send's own text and media do.
  const filled = (value: unknown) => typeof value === 'string' && value !== '';
  if (type === 'text') {
    return filled(typeof content === 'string' ? content : fields.text) ? null : 'content must be the text, or { "text": "..." }';
  }
  return filled(fields.url) || filled(fields.base64) ? null : `${type} content needs its "url" or "base64"`;
}

/** A stored media's file name: `<uuid>.<ext>`, nothing else. */
const STORED_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,5}$/;

/** How a send waits for its turn at the send gate. */
export interface SendOptions {
  /** The longest it may wait for the profile's earlier sends; unset, as long as it takes. The HTTP routes set it. */
  maxWaitMs?: number;
}

@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  constructor(
    private readonly engineManager: EngineManagerService,
    private readonly sendGate: SendGateService,
    private readonly eventEmitter: EventEmitter2,
    @Inject(OUTBOUND_SEND_QUEUE)
    private readonly outboundQueue: Queue,
    // Engine commands client — drives worker-hosted engine ops (presence/read/
    // delete) when ENGINE_HOST=worker; idle when ENGINE_HOST=api.
    private readonly engineCommands: EngineCommandsService,
    // Where a settled send goes live (EventsGateway): the dashboard shows what went out, whatever sent it.
    @Inject(REALTIME_EMITTER)
    private readonly realtime: RealtimeEmitter,
  ) {}
  // The content of each type is engine-runtime's outboundContent, which the worker's automation replies use too.
  async sendText(dto: SendTextDto, opts?: SendOptions) {
    return this.queueMessage(dto.profileId, dto.to, 'text', outboundContent.text(dto), dto.quotedMessageId, opts);
  }

  async sendImage(dto: SendImageDto, opts?: SendOptions) {
    return this.queueMessage(dto.profileId, dto.to, 'image', outboundContent.image(dto), undefined, opts);
  }

  async sendVideo(dto: SendVideoDto, opts?: SendOptions) {
    return this.queueMessage(dto.profileId, dto.to, 'video', outboundContent.video(dto), undefined, opts);
  }

  async sendAudio(dto: SendAudioDto, opts?: SendOptions) {
    return this.queueMessage(dto.profileId, dto.to, 'audio', outboundContent.audio(dto), undefined, opts);
  }

  async sendDocument(dto: SendDocumentDto, opts?: SendOptions) {
    return this.queueMessage(dto.profileId, dto.to, 'document', outboundContent.document(dto), undefined, opts);
  }

  async sendLocation(dto: SendLocationDto, opts?: SendOptions) {
    return this.queueMessage(dto.profileId, dto.to, 'location', outboundContent.location(dto), undefined, opts);
  }

  async sendContact(dto: SendContactDto, opts?: SendOptions) {
    return this.queueMessage(dto.profileId, dto.to, 'contact', outboundContent.contact(dto), undefined, opts);
  }

  // Send reaction
  async sendReaction(dto: SendReactionDto, opts?: SendOptions) {
    // A message of the sending profile's chats: another profile's would name a chat this profile is not in.
    const message = await prisma.message.findFirst({
      where: { id: dto.messageId, profileId: dto.profileId },
      include: { conversation: true },
    });
    
    if (!message) throw new NotFoundException('Message not found');

    return this.queueMessage(
      dto.profileId,
      message.conversation.jid,
      'reaction',
      {
        messageId: message.messageId,
        emoji: dto.emoji,
      },
      undefined,
      opts,
    );
  }

  // Reply to message
  async sendReply(dto: SendReplyDto, opts?: SendOptions) {
    // A message of the sending profile's chats, as for a reaction.
    const quotedMessage = await prisma.message.findFirst({
      where: { id: dto.quotedMessageId, profileId: dto.profileId },
      include: { conversation: true },
    });
    
    if (!quotedMessage) throw new NotFoundException('Quoted message not found');

    // The engine quotes a message by its WhatsApp id; dto.quotedMessageId is MultiWA's.
    return this.queueMessage(
      dto.profileId,
      quotedMessage.conversation.jid,
      'text',
      { text: dto.text },
      quotedMessage.messageId,
      opts,
    );
  }

  // Send poll
  async sendPoll(dto: SendPollDto, opts?: SendOptions) {
    if (dto.options.length < 2) {
      throw new BadRequestException('Poll must have at least 2 options');
    }
    if (dto.options.length > 12) {
      throw new BadRequestException('Poll cannot have more than 12 options');
    }
    
    return this.queueMessage(dto.profileId, dto.to, 'poll', outboundContent.poll(dto), undefined, opts);
  }

  // Core queue method

  private async queueMessage(
    profileId: string,
    to: string,
    type: string,
    content: any,
    quotedMessageId?: string,
    opts?: SendOptions,
  ) {
    // With its organization's time zone, the day of the warm-up ramp in the check before a send is queued.
    const profile = await prisma.profile.findUnique({ where: { id: profileId }, include: ORG_TIME_ZONE });
    if (!profile) throw new NotFoundException('Profile not found');

    // Normalize phone/JID
    this.logger.debug(`Normalizing JID: input="${to}"`);
    const jid = this.normalizeJid(to);
    this.logger.debug(`Normalized JID: output="${jid}"`);

    // Classify the send lane ONCE (service reply vs cold) and store it with the pending row, so the gate, the
    // pre-enqueue check, and the cold-circuit health eval all agree.
    const isCold = await classifyColdSend(profileId, jid, (profile as any).serviceWindowHours ?? 24);
    const { conversation, message } = await storeOutgoingMessage(profile, jid, to, type, content, isCold, quotedMessageId);

    // Worker-hosted engine OR durable mode: enqueue and return 202 immediately.
    // The consumer (in the worker when ENGINE_HOST=worker; in-API when
    // DURABLE_SEND=true) performs the real send through the send gate, so the send
    // survives a restart and gets bounded retry. In worker mode the API has no
    // engine of its own, so it must enqueue rather than check a local engine.
    if (isWorkerEngine() || isDurableSend()) {
      // Pre-enqueue daily-limit check so the common case still gets a synchronous
      // 429 (the send gate in the consumer is the authoritative increment).
      const now = new Date();
      const resetDue = !profile.dailyResetAt || profile.dailyResetAt <= now;
      // Lane-aware pre-enqueue check (mirrors the authoritative send-gate): a cold
      // send hits the cold cap on the cold counter; a reply hits the overall
      // backstop. Gives the common case a synchronous 429 instead of an async fail.
      // Reuses the lane classified once above.
      // Cold circuit breaker: reject synchronously while open.
      if (isCold && isColdCircuitBlocking((profile as any).coldCircuitState, (profile as any).coldCircuitOpenedAt, now)) {
        await markSendFailed(message.id, sendFailure('COLD_CIRCUIT_OPEN'));
        await showOutgoing(this.realtime, profileId, message.id);
        throw reportSendGateRejection(
          new HttpException(
            { error: 'COLD_CIRCUIT_OPEN', lane: 'cold', retryAt: new Date(((profile as any).coldCircuitOpenedAt?.getTime() ?? now.getTime()) + COLD_CIRCUIT_COOLDOWN_MS) },
            HttpStatus.TOO_MANY_REQUESTS,
          ),
        );
      }
      const laneCap = effectiveCapForLane(profile, isCold, now, timeZoneOf(profile));
      const laneCount = isCold ? (profile.coldMessageCount ?? 0) : (profile.dailyMessageCount ?? 0);
      if (laneCap != null && !resetDue && laneCount >= laneCap) {
        await markSendFailed(message.id, sendFailure(isCold ? 'COLD_DAILY_LIMIT_REACHED' : 'DAILY_LIMIT_REACHED'));
        await showOutgoing(this.realtime, profileId, message.id);
        throw reportSendGateRejection(
          new HttpException(
            {
              error: isCold ? 'COLD_DAILY_LIMIT_REACHED' : 'DAILY_LIMIT_REACHED',
              lane: isCold ? 'cold' : 'service',
              limit: laneCap,
              count: laneCount,
              resetAt: profile.dailyResetAt,
            },
            HttpStatus.TOO_MANY_REQUESTS,
          ),
        );
      }

      await prisma.message.update({ where: { id: message.id }, data: { status: 'queued' } });
      const job: OutboundSendJob = { messageDbId: message.id, profileId, to: jid, type, content, quotedMessageId };
      await this.outboundQueue.add('send', job, {
        jobId: `send-${message.id}`,
        attempts: OUTBOUND_SEND_MAX_ATTEMPTS,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 500,
        removeOnFail: 200,
      });

      return {
        success: true,
        messageId: message.id,
        conversationId: conversation.id,
        status: 'queued',
      };
    }

    // API-hosted synchronous send (ENGINE_HOST=api, DURABLE_SEND off): @multiwa/engine-runtime's sendNow, which the
    // worker runs for its automation replies. A message it did not send is already failed and logged; this answers.
    const outcome = await sendNow(
      { engines: this.engineManager, sendGate: this.sendGate, events: this.eventEmitter, realtime: this.realtime },
      { messageDbId: message.id, profileId, conversationId: conversation.id, jid, type, content, quotedMessageId, isCold, maxWaitMs: opts?.maxWaitMs },
    );
    if (outcome.sent) {
      this.logger.log(`Message sent successfully: ${outcome.waMessageId}`);
      return { success: true, messageId: message.id, conversationId: conversation.id, waMessageId: outcome.waMessageId, status: 'sent' };
    }
    if (outcome.code === 'PROFILE_DISCONNECTED') {
      throw new HttpException(
        {
          statusCode: HttpStatus.CONFLICT,
          error: 'PROFILE_DISCONNECTED',
          message: 'Profile is not connected; the message was not sent',
        },
        HttpStatus.CONFLICT,
      );
    }
    // A send-gate rejection (429) and the other HTTP errors keep their status; an engine failure keeps the soft
    // { success: false } answer.
    if (outcome.thrown instanceof HttpException) throw outcome.thrown;
    return { success: false, messageId: message.id, conversationId: conversation.id, status: 'failed', error: outcome.error };
  }

  /**
   * Delivers one queued send (OutboundSendConsumer, with DURABLE_SEND=true) through the send gate, as the synchronous
   * path does: @multiwa/engine-runtime's deliverQueuedSend, which the worker runs too.
   */
  async deliverQueued(data: OutboundSendJob, isLastAttempt: boolean): Promise<void> {
    await deliverQueuedSend({ engines: this.engineManager, sendGate: this.sendGate, events: this.eventEmitter, realtime: this.realtime }, data, isLastAttempt);
  }

  // Normalize phone to JID
  private normalizeJid(to: string): string {
    // Defense-in-depth: the DTO @IsWhatsAppRecipient gate only runs in the HTTP
    // ValidationPipe. Internal callers (automation rule-engine, AI actions) reach
    // here with a raw `to`, so re-validate with the same shared predicate to keep
    // junk out of the engine + DB. Trim first so leading/trailing whitespace (the
    // validator tolerates it) does not leak into the stored JID.
    const input = typeof to === 'string' ? to.trim() : to;
    if (!isWhatsAppRecipient(input)) {
      throw new BadRequestException(`Invalid recipient: ${to}`);
    }

    return recipientJid(input);
  }

  // Find messages by profile
  async findByProfile(profileId: string, options: { 
    limit?: number; 
    offset?: number;
    type?: string;
    direction?: string;
  }) {
    const where: any = { profileId };
    if (options.type) where.type = options.type;
    if (options.direction) where.direction = options.direction;

    return prisma.message.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: clampMessagePage(options.limit),
      skip: pageOffset(options.offset),
      include: { conversation: true },
    });
  }

  // Find messages by conversation
  async findByConversation(conversationId: string, options: { limit?: number; before?: string }) {
    const where: any = { conversationId };
    
    if (options.before) {
      const beforeMsg = await prisma.message.findUnique({ 
        where: { id: options.before },
        select: { timestamp: true },
      });
      if (beforeMsg) {
        where.timestamp = { lt: beforeMsg.timestamp };
      }
    }

    const messages = await prisma.message.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: clampMessagePage(options.limit),
    });

    messages.reverse();
    return { messages, hasMore: messages.length === clampMessagePage(options.limit) };
  }

  /**
   * On-demand "load older": pull up to `limit` most-recent messages for a
   * conversation directly from WhatsApp, persist any not yet in the DB (deduped,
   * system-types filtered), then return the refreshed DB page. Increasing `limit`
   * across calls walks further back in history. Requires the profile's engine to
   * be connected; otherwise returns the current DB page unchanged.
   */
  async loadOlderMessages(conversationId: string, limit: number) {
    const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conversation) throw new NotFoundException('Conversation not found');
    const profileId = conversation.profileId;
    const cap = Math.max(1, Math.min(limit || 100, 500));

    const engine = this.engineManager.getEngine(profileId) as any;
    if (!engine?.fetchChatMessages || !engine.isReady?.()) {
      const current = await this.findByConversation(conversationId, { limit: cap });
      return { synced: 0, engineReady: false, ...current };
    }

    const isGroup = conversation.type === 'group' || conversation.jid.includes('@g.us');
    const profile = await prisma.profile.findUnique({ where: { id: profileId }, select: { phoneNumber: true } });
    const selfDigits = (profile?.phoneNumber || '').replace(/\D/g, '');
    const selfJid = selfDigits ? `${selfDigits}@s.whatsapp.net` : '';

    let synced = 0;
    try {
      const fetched = await engine.fetchChatMessages(conversation.jid, cap);
      for (const m of fetched || []) {
        const msgType: string = m?.type || 'chat';
        if (isSystemMessageType(msgType)) continue;
        const messageId: string = m?.id || '';
        if (!messageId) continue;
        const exists = await prisma.message.findFirst({ where: { profileId, messageId }, select: { id: true } });
        if (exists) continue;

        const content: Record<string, any> = {};
        if (m.body) content.text = m.body;
        if (m.hasMedia) content.hasMedia = true;
        const fromMe = !!m.fromMe;
        const senderJid = fromMe
          ? (selfJid || conversation.jid)
          : (isGroup ? (m.author || m.from || conversation.jid) : conversation.jid);
        const t = Number(m.timestamp);
        const ms = t > 10_000_000_000 ? t : t * 1000;
        let ts = new Date(ms);
        if (isNaN(ts.getTime()) || ts.getFullYear() > 2100 || ts.getFullYear() < 2000) ts = new Date();

        const saved = await prisma.message.create({
          data: {
            profileId, conversationId, messageId,
            direction: fromMe ? 'outgoing' : 'incoming',
            senderJid, type: msgType === 'chat' ? 'text' : msgType,
            content, status: fromMe ? 'sent' : 'received', timestamp: ts,
          },
        }).catch((err: unknown) => {
          // Saved meanwhile, by the message event or a send: a message is stored once per profile.
          if ((err as { code?: string })?.code === 'P2002') return null;
          throw err;
        });
        if (saved) synced++;
      }
    } catch (err) {
      this.logger.warn(`loadOlderMessages: fetch failed for ${conversationId}: ${(err as Error).message}`);
    }

    const refreshed = await this.findByConversation(conversationId, { limit: cap });
    return { synced, engineReady: true, ...refreshed };
  }

  // Get message by ID
  async findOne(id: string) {
    const message = await prisma.message.findUnique({ 
      where: { id },
      include: { conversation: true },
    });
    if (!message) throw new NotFoundException('Message not found');
    return message;
  }

  // Delete message (from database only), and the media it kept
  async delete(id: string) {
    const message = await this.findOne(id);
    await prisma.message.delete({ where: { id } });
    await removeInboundMedia([(message.content as { mediaKey?: string } | null)?.mediaKey]);
    return { success: true };
  }

  /** A customer's media as the inbound media store keeps it (inbound/<profileId>/<file>), and the type it is served as. */
  async inboundMedia(profileId: string, file: string) {
    const store = STORED_FILE.test(file) ? await inboundMediaStore() : null;
    const found = store ? await store.open(`inbound/${profileId}/${file}`) : null;
    if (!found) throw new NotFoundException('Media not found');
    return { ...found, type: INBOUND_MEDIA_TYPES[file.slice(file.lastIndexOf('.') + 1)] ?? 'application/octet-stream' };
  }

  // ========== NEW FEATURES ==========

  // Send typing indicator
  async sendTyping(profileId: string, to: string, state: 'composing' | 'recording' | 'available' = 'composing', _duration?: number) {
    const jid = this.normalizeJid(to);

    if (isWorkerEngine()) {
      await this.engineCommands.presenceUpdate(profileId, jid, state);
      return { success: true, state, to: jid };
    }

    const engine = this.engineManager.getEngine(profileId);
    if (!engine) throw new NotFoundException('Profile not connected');
    await engine.sendPresenceUpdate(jid, state);

    // Note: We don't auto-clear typing. WhatsApp automatically clears
    // the typing indicator when a message is sent from the same account.
    // Auto-clearing was causing the typing to disappear before the message arrived.

    return { success: true, state, to: jid };
  }

  // Mark messages as read
  async markAsRead(profileId: string, chatId: string, messageIds?: string[]) {
    const jid = this.normalizeJid(chatId);

    if (isWorkerEngine()) {
      await this.engineCommands.markRead(profileId, jid, messageIds);
      return { success: true, chatId: jid, messageIds };
    }

    const engine = this.engineManager.getEngine(profileId);
    if (!engine) throw new NotFoundException('Profile not connected');
    await engine.markAsRead(jid, messageIds);

    return { success: true, chatId: jid, messageIds };
  }

  // Delete message for everyone on WhatsApp
  async deleteForEveryone(profileId: string, chatId: string, messageId: string) {
    const jid = this.normalizeJid(chatId);

    if (isWorkerEngine()) {
      await this.engineCommands.deleteForEveryone(profileId, jid, messageId);
    } else {
      const engine = this.engineManager.getEngine(profileId);
      if (!engine) throw new NotFoundException('Profile not connected');
      await engine.deleteForEveryone(jid, messageId);
    }

    // Also update DB record if it exists
    try {
      const dbMessage = await prisma.message.findFirst({
        where: { messageId, profileId },
      });
      if (dbMessage) {
        await prisma.message.update({
          where: { id: dbMessage.id },
          data: { status: 'deleted' },
        });
      }
    } catch (e) {
      // It is gone from WhatsApp all the same, so the answer stays a success.
      this.logger.warn(
        `deleteForEveryone: ${messageId.replace(/[\r\n]/g, '')} was deleted on WhatsApp, but its row was not marked deleted: ${String((e as Error)?.message).replace(/[\r\n]/g, '')}`,
      );
    }

    return { success: true, chatId: jid, messageId };
  }

  // Schedule a message
  async scheduleMessage(profileId: string, to: string, type: string, content: any, scheduledAt: string) {
    const profile = await prisma.profile.findUnique({ where: { id: profileId } });
    if (!profile) throw new NotFoundException('Profile not found');

    // A date that is not one is a 400 too: it is never in the past, and Prisma fails to store it (a 500).
    const scheduledDate = queryDate(scheduledAt, 'scheduledAt');
    if (!scheduledDate || scheduledDate <= new Date()) {
      throw new BadRequestException('scheduledAt must be in the future');
    }
    // Content the cron cannot send was stored and failed at its time, and a text's object without its text went out as the object.
    const problem = scheduledContentProblem(type, content);
    if (problem) throw new BadRequestException(problem);

    const scheduled = await prisma.scheduledMessage.create({
      data: {
        profileId,
        to,
        type,
        content,
        scheduledAt: scheduledDate,
      },
    });

    this.logger.log(`Scheduled message ${scheduled.id} for ${scheduledDate.toISOString()}`);
    return scheduled;
  }

  // Get scheduled messages
  async getScheduledMessages(profileId: string, status?: string) {
    return prisma.scheduledMessage.findMany({
      where: {
        profileId,
        ...(status ? { status } : {}),
      },
      orderBy: { scheduledAt: 'asc' },
    });
  }

  // Cancel scheduled message
  async cancelScheduledMessage(id: string) {
    // In one statement: the cron may claim the row between a read and a write, and a message it is sending
    // must not read as cancelled.
    const { count } = await prisma.scheduledMessage.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'cancelled' },
    });
    const scheduled = await prisma.scheduledMessage.findUnique({ where: { id } });
    if (!scheduled) throw new NotFoundException('Scheduled message not found');
    if (count === 0) throw new BadRequestException('Only pending messages can be cancelled');
    return scheduled;
  }
}
