// MultiWA Gateway - Worker messages (send path)
// apps/worker/src/engine/messages.service.ts
//
// Worker-local message sender: in-process send* (for automation replies) and
// deliverQueued (for the outbound-send queue). Storing, sending through the send
// gate and failing a message are engine-runtime's, shared with the API.

import { Injectable, Inject } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { prisma } from '@multiwa/database';
import {
  SendGateService,
  classifyColdSend,
  deliverQueuedSend,
  sendNow,
  storeOutgoingMessage,
  outboundContent,
  recipientJid,
  type OutboundSendJob,
} from '@multiwa/engine-runtime';
import { isWhatsAppRecipient, REALTIME_EMITTER, type RealtimeEmitter } from '@multiwa/core';
import { EngineManagerService } from './engine-manager.service';

@Injectable()
export class WorkerMessagesService {
  constructor(
    private readonly engineManager: EngineManagerService,
    private readonly sendGate: SendGateService,
    private readonly eventEmitter: EventEmitter2,
    @Inject(REALTIME_EMITTER) private readonly realtime: RealtimeEmitter,
  ) {}

  // --- send* wrappers (used by the rule engine for automation replies), with the API's content of each type ---
  sendText(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'text', outboundContent.text(dto), dto.quotedMessageId); }
  sendImage(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'image', outboundContent.image(dto)); }
  sendVideo(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'video', outboundContent.video(dto)); }
  sendAudio(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'audio', outboundContent.audio(dto)); }
  sendDocument(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'document', outboundContent.document(dto)); }
  sendLocation(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'location', outboundContent.location(dto)); }
  sendContact(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'contact', outboundContent.contact(dto)); }
  sendPoll(dto: any) { return this.queueMessage(dto.profileId, dto.to, 'poll', outboundContent.poll(dto)); }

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

    const jid = recipientJid(to);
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
}
