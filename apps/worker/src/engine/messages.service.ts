// MultiWA Gateway - Worker messages (send path)
// apps/worker/src/engine/messages.service.ts
//
// Worker-local message sender: in-process send* (for automation replies) and
// deliverQueued (for the outbound-send queue). Storing, sending through the send
// gate and failing a message are engine-runtime's, shared with the API.

import { Injectable, Inject, forwardRef } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { prisma } from '@multiwa/database';
import {
  SendGateService,
  classifyColdSend,
  deliverQueuedSend,
  sendNow,
  storeOutgoingMessage,
  type OutboundSendJob,
} from '@multiwa/engine-runtime';
import { isWhatsAppRecipient, normalizePhone, REALTIME_EMITTER, type RealtimeEmitter } from '@multiwa/core';
import { EngineManagerService } from './engine-manager.service';

@Injectable()
export class WorkerMessagesService {
  constructor(
    @Inject(forwardRef(() => EngineManagerService))
    private readonly engineManager: EngineManagerService,
    private readonly sendGate: SendGateService,
    private readonly eventEmitter: EventEmitter2,
    @Inject(REALTIME_EMITTER) private readonly realtime: RealtimeEmitter,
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
    // The lane, classified once and stored with the pending row.
    const isCold = await classifyColdSend(profileId, jid, (profile as any).serviceWindowHours ?? 24);
    const { conversation, message } = await storeOutgoingMessage(profile, jid, to, type, content, isCold, quotedMessageId);

    // @multiwa/engine-runtime's sendNow, which the API runs too. A message it did not send is already failed and
    // logged; the worker has no HTTP layer, so it answers { success: false }.
    const outcome = await sendNow(
      { engines: this.engineManager, sendGate: this.sendGate, events: this.eventEmitter, realtime: this.realtime },
      { messageDbId: message.id, profileId, conversationId: conversation.id, jid, type, content, quotedMessageId, isCold },
    );
    if (outcome.sent) {
      return { success: true, messageId: message.id, conversationId: conversation.id, waMessageId: outcome.waMessageId, status: 'sent' };
    }
    return { success: false, messageId: message.id, conversationId: conversation.id, status: 'failed', error: outcome.error };
  }

  // A queued send (the outbound-send worker): @multiwa/engine-runtime's deliverQueuedSend, which the API runs too.
  async deliverQueued(data: OutboundSendJob, isLastAttempt: boolean): Promise<void> {
    await deliverQueuedSend({ engines: this.engineManager, sendGate: this.sendGate, events: this.eventEmitter, realtime: this.realtime }, data, isLastAttempt);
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
