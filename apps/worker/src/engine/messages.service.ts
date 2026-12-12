// MultiWA Gateway - Worker messages (send path)
// apps/worker/src/engine/messages.service.ts
//
// Worker-local message sender: in-process send* (for automation replies) and
// deliverQueued (for the outbound-send queue). Persist + per-profile send gate +
// engine dispatch + message.sent/failed bus events. The queued send, the engine
// dispatch and the failing of a send are engine-runtime's, shared with the API.

import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { prisma } from '@multiwa/database';
import {
  SendGateService,
  classifyColdSend,
  deliverQueuedSend,
  dispatchToEngine,
  failSend,
  failureOf,
  repeatDedupeText,
  sendFailure,
  type OutboundSendJob,
} from '@multiwa/engine-runtime';
import { AppEvents, isWhatsAppRecipient, normalizePhone } from '@multiwa/core';
import { EngineManagerService } from './engine-manager.service';

@Injectable()
export class WorkerMessagesService {
  private readonly logger = new Logger(WorkerMessagesService.name);

  constructor(
    @Inject(forwardRef(() => EngineManagerService))
    private readonly engineManager: EngineManagerService,
    private readonly sendGate: SendGateService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  // --- send* wrappers (used by the rule engine for automation replies) ---
  sendText(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'text', { text: dto.text }, dto.quotedMessageId); }
  sendImage(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'image', { url: dto.url, base64: dto.base64, caption: dto.caption, mimetype: dto.mimetype || 'image/jpeg' }); }
  sendVideo(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'video', { url: dto.url, base64: dto.base64, caption: dto.caption, mimetype: dto.mimetype || 'video/mp4' }); }
  sendAudio(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'audio', { url: dto.url, base64: dto.base64, mimetype: dto.mimetype || 'audio/mpeg', ptt: dto.ptt || false }); }
  sendDocument(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'document', { url: dto.url, base64: dto.base64, filename: dto.filename, caption: dto.caption, mimetype: dto.mimetype || 'application/octet-stream' }); }
  sendLocation(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'location', { latitude: dto.latitude, longitude: dto.longitude, name: dto.name, address: dto.address }); }
  sendContact(dto: any) {
    return this.queueMessage(dto.profileId, dto.to, 'contact', {
      contacts: (dto.contacts || []).map((c: any) => ({ displayName: c.name, vcard: this.generateVCard(c) })),
      name: dto.contacts?.[0]?.name,
      phone: dto.contacts?.[0]?.phone,
    });
  }
  sendPoll(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'poll', { question: dto.question, options: dto.options, allowMultipleAnswers: dto.allowMultipleAnswers || false }); }

  // In-process send: persist + gate + dispatch + emit.
  private async queueMessage(profileId: string, to: string, type: string, content: any, quotedMessageId?: string) {
    const profile = await prisma.profile.findUnique({ where: { id: profileId } });
    if (!profile) return { success: false, error: 'Profile not found' };

    // Defense-in-depth: automation/rule-engine replies reach here with a raw `to`
    // and bypass the API DTO gate. Reject junk before it becomes a bad JID + a
    // junk conversation. Shared predicate keeps this in sync with the API gate.
    if (!isWhatsAppRecipient(to)) {
      return { success: false, error: `Invalid recipient: ${to}` };
    }

    const jid = this.normalizeJid(to);

    let conversation = await prisma.conversation.findFirst({ where: { profileId, jid } });
    if (!conversation) {
      conversation = await prisma.conversation.create({
        data: { profileId, jid, name: to, type: jid.includes('@g.us') ? 'group' : 'user' },
      });
    }

    // Classify the send lane once (service reply vs cold) and persist it.
    const isCold = await classifyColdSend(profileId, jid, (profile as any).serviceWindowHours ?? 24);

    const message = await prisma.message.create({
      data: {
        profileId,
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

    const engine = this.engineManager.getEngine(profileId);
    if (!engine) {
      // No live engine means the profile is disconnected. Nothing ever resends a
      // `pending` row, so answering success here lost the message while the rule engine
      // believed it was sent. Fail it visibly: row, event, log and the soft failure
      // (the worker has no HTTP layer). Only DB-generated ids reach the log; the
      // recipient and the body never do (CodeQL js/log-injection).
      await failSend(this.eventEmitter, message.id, profileId, jid, type, sendFailure('PROFILE_DISCONNECTED'), 'Profile not connected');
      this.logger.warn(`Profile ${profile.id} is not connected; message ${message.id} marked failed`);
      return { success: false, messageId: message.id, conversationId: conversation.id, status: 'failed', error: 'Profile not connected' };
    }

    try {
      const result = await this.sendGate.executeWithGate(
        profileId,
        () => dispatchToEngine(engine, type, jid, content, quotedMessageId),
        jid,
        isCold,
        repeatDedupeText(type, content),
      );
      // Engine sends report a failure by RETURNING { success: false, error } (client not
      // ready, a stale group id), they do not throw. Without this guard the row stayed
      // as it was and the caller got success: true plus a message.sent event for a
      // message that never went out. Same guard as the api copy.
      if (result && result.success === false) {
        await failSend(this.eventEmitter, message.id, profileId, jid, type, sendFailure('ENGINE_ERROR', result.error), result.error);
        this.logger.warn(`Engine reported send failure for ${message.id}: ${result.error}`);
        return { success: false, messageId: message.id, conversationId: conversation.id, status: 'failed', error: result.error || 'Engine send failed' };
      }
      if (result?.messageId) {
        await prisma.message.update({ where: { id: message.id }, data: { messageId: result.messageId, status: 'sent' } });
      }
      this.eventEmitter.emit(AppEvents.MESSAGE.SENT, { profileId, messageId: message.id, waMessageId: result?.messageId, to: jid, type, conversationId: conversation.id });
      return { success: true, messageId: message.id, conversationId: conversation.id, waMessageId: result?.messageId, status: 'sent' };
    } catch (error: any) {
      await failSend(this.eventEmitter, message.id, profileId, jid, type, failureOf(error), error?.message);
      // The row keeps the code in metadata.failure; the log line keeps the whole
      // send-gate body (DAILY_LIMIT_REACHED, COLD_DAILY_LIMIT_REACHED,
      // COLD_CIRCUIT_OPEN, REPEAT_SUPPRESSED, SEND_TIMEOUT, with its limit, count or
      // retry time). message.id is a generated uuid, so there is no untrusted text to sanitise.
      const reason = typeof error?.getResponse === 'function' ? JSON.stringify(error.getResponse()) : error?.message;
      this.logger.warn(`Send failed for message ${message.id}: ${reason}`);
      return { success: false, messageId: message.id, conversationId: conversation.id, status: 'failed', error: error?.message };
    }
  }

  // A queued send (the outbound-send worker): @multiwa/engine-runtime's deliverQueuedSend, which the API runs too.
  async deliverQueued(data: OutboundSendJob, isLastAttempt: boolean): Promise<void> {
    await deliverQueuedSend({ engines: this.engineManager, sendGate: this.sendGate, events: this.eventEmitter }, data, isLastAttempt);
  }

  // Recipient is validated in queueMessage (the only caller) via isWhatsAppRecipient.
  // Trim so leading/trailing whitespace does not leak into the stored JID.
  private normalizeJid(to: string): string {
    const input = to.trim();
    if (input.includes('@')) return input;
    return `${normalizePhone(input)}@s.whatsapp.net`;
  }

  private generateVCard(contact: { name: string; phone: string; email?: string }): string {
    return [
      'BEGIN:VCARD',
      'VERSION:3.0',
      `FN:${contact.name}`,
      `TEL;type=CELL;type=VOICE;waid=${contact.phone.replace(/\D/g, '')}:${contact.phone}`,
      contact.email ? `EMAIL:${contact.email}` : '',
      'END:VCARD',
    ].filter(Boolean).join('\n');
  }
}
