// packages/engine-runtime/src/inbound-message.ts
//
// One inbound WhatsApp message, in two steps:
// - readInboundMessage skips own and system messages, builds the content
//   (text/media/location/poll/event/vCard) and keeps the media, into an InboundJob:
//   plain JSON that the inbound queue can hold and retry.
// - saveInboundMessage dedups the conversation (incl. @lid resolution + group
//   subject), saves the message once, updates the conversation (+ optional
//   auto-read), emits realtime + app-bus + notification, auto-creates the contact,
//   and runs automation.
// handleInboundMessage runs both, the way the engine's message event always did.
//
// Shared by apps/api and apps/worker so both engine-managers run ONE implementation;
// the injected deps carry the per-process collaborators (realtime emitter,
// notifications, rule engine, engine access). Locked by
// apps/api/.../handle-inbound-message.spec.ts. See architecture/engine-worker-migration-sop.md.

import { prisma } from '@multiwa/database';
import { resolveWaMessageId, serializeWaMessageId } from './wa-message-id';
import { isSystemMessageType } from './system-message';
import { keepInboundMedia } from './inbound-media';
import { removeInboundMedia } from './inbound-media-store';
import type { InboundQueue } from './inbound-queue';
import { withDeadlockRetry } from './db-retry';

/**
 * The rules name a message type the way Baileys does. whatsapp-web.js says chat, ptt (a voice note) and vcard, so a
 * rule on text, audio or contact messages would never see its messages.
 */
const RULE_MESSAGE_TYPES = new Map([['chat', 'text'], ['ptt', 'audio'], ['vcard', 'contact'], ['multi_vcard', 'contact']]);

/** The shape apps/api and apps/worker both use for rule-engine input. */
export interface IncomingMessage {
  profileId: string;
  conversationId: string;
  senderJid: string;
  senderName: string;
  messageType: string;
  content: any;
  timestamp: Date;
  isGroup: boolean;
  isNewContact: boolean;
}

export interface InboundAutomationResult {
  success: boolean;
  action: string;
  error?: string;
  data?: any;
}

export interface InboundMessageDeps {
  /** Per-process logger (NestJS Logger instance). */
  logger: { log(m: string): void; warn(m: string): void; error(m: string, e?: unknown): void; debug(m: string): void };
  /** The live engine for this profile (for @lid resolveIdentity + auto-read markAsRead). */
  getEngine: () => any;
  /** Resolve a group jid's subject, pre-bound to the profile. */
  resolveGroupName: (jid: string, fallback: string) => Promise<string>;
  /** Realtime push, pre-bound to the profile (Socket.IO gateway on api, Redis publisher on worker). */
  emitRealtime: (payload: any) => void;
  /** Realtime `message:outgoing` of a saved row, pre-bound to the profile: a message this number sent. */
  emitOutgoing: (message: unknown) => void;
  /** App-bus MESSAGE.RECEIVED emit (drives webhook delivery + plugins), pre-bound to the profile. */
  emitMessageReceived: (payload: Record<string, unknown>) => void;
  /** Operator notification (pre-scoped to NotificationType.MESSAGE + the profile). */
  notify: (title: string, body: string, meta: Record<string, unknown>) => Promise<unknown>;
  /** Run automation for the message (RuleEngineService on api, WorkerRuleEngineService on worker). */
  processAutomation: (msg: IncomingMessage) => Promise<InboundAutomationResult[]>;
  /** process.env.AUTO_READ_ON_RECEIVE === 'true'. */
  autoReadOnReceive: boolean;
}

/** An incoming message as the inbound queue keeps it: plain JSON read off the engine's message, its media already kept. */
export interface InboundJob {
  profileId: string;
  /** WhatsApp's id, or one made up when it has none. Fixed here, so that a retry saves the same row. */
  messageId: string;
  from: string;
  /** Who wrote it, in a group. */
  author?: string;
  /** whatsapp-web.js's type: chat, image, ptt, ... */
  type: string;
  /** The name the sender gave WhatsApp. */
  pushName?: string;
  content: Record<string, any>;
  /** When WhatsApp says it was sent, in milliseconds. */
  timestamp: number;
  /** Sent by this number, from the phone or another linked device: stored as outgoing, with nothing run after it. */
  own?: boolean;
}

/** whatsapp-web.js gives seconds or milliseconds; none, or a date before 2000 or after 2100, is now. */
function sentAt(raw: unknown): number {
  if (!raw) return Date.now();
  const ts = Number(raw);
  const date = new Date(ts > 10000000000 ? ts : ts * 1000); // if > 10B, already ms
  if (isNaN(date.getTime()) || date.getFullYear() > 2100 || date.getFullYear() < 2000) return Date.now();
  return date.getTime();
}

/**
 * Reads an engine message into an InboundJob, keeping its media; null for system messages. A message this number sent
 * (fromMe) is read too, into its chat (`to`), unless it is a status post, a broadcast list's or a channel post.
 */
export async function readInboundMessage(message: any, profileId: string, logger: InboundMessageDeps['logger']): Promise<InboundJob | null> {
  const own = !!message.fromMe;
  if (own && (!message.to || /@(broadcast|newsletter)$/.test(String(message.to)))) {
    logger.debug(`Skipping an own status post, broadcast or channel post for profile ${profileId}`);
    return null;
  }
  // Skip WhatsApp system/protocol messages — these are not real chat content
  // (E2E-encryption notices, business notification templates, call logs,
  // group-system events, deleted-message markers). Persisting them produced
  // bogus "conversations" with unresolved @lid numbers and noisy notifications.
  if (isSystemMessageType(message.type)) {
    logger.debug(`Skipping system message (type=${message.type}) for profile ${profileId}`);
    return null;
  }
  if (own) logger.log(`📤 Own message for profile ${profileId} to ${String(message.to).replace(/[\r\n]/g, '')}: type=${String(message.type).replace(/[\r\n]/g, '')}`);
  else logger.log(`📨 Incoming message for profile ${profileId} from ${message.from}: type=${message.type}, body=${(message.body || '').substring(0, 50)}`);
  const msgType = message.type || 'chat';

  const content: any = {};
  if (message.body) content.text = message.body;

  // Debug logging for special message types
  if (['location', 'poll', 'poll_creation', 'event', 'event_creation'].includes(msgType)) {
    logger.log(`🔍 Special msg type=${msgType}, keys=${Object.keys(message).join(',')}`);
    logger.log(`🔍 message.location=${JSON.stringify(message.location)}`);
    logger.log(`🔍 message.pollName=${message.pollName}, message.pollOptions=${JSON.stringify(message.pollOptions)}`);
    if (message._data) {
      logger.log(`🔍 message._data keys=${Object.keys(message._data).join(',')}`);
      logger.log(`🔍 message._data.lat=${message._data.lat}, message._data.lng=${message._data.lng}`);
      logger.log(`🔍 message._data.pollName=${message._data.pollName}`);
      logger.log(`🔍 message._data.pollOptions=${JSON.stringify(message._data.pollOptions)}`);
      logger.log(`🔍 message._data.eventName=${message._data.eventName}`);
      logger.log(`🔍 message._data.eventDescription=${message._data.eventDescription}`);
      logger.log(`🔍 message._data.eventStartTime=${message._data.eventStartTime}`);
      logger.log(`🔍 message._data relevant=${JSON.stringify({
        lat: message._data.lat,
        lng: message._data.lng,
        loc: message._data.loc,
        body: (message._data.body || '').substring(0, 100),
        type: message._data.type,
        subtype: message._data.subtype,
        pollName: message._data.pollName,
        pollOptions: message._data.pollOptions,
        pollInvalidated: message._data.pollInvalidated,
        eventName: message._data.eventName,
        eventDescription: message._data.eventDescription,
        eventStartTime: message._data.eventStartTime,
        eventEndTime: message._data.eventEndTime,
        eventLocation: message._data.eventLocation,
      })}`);
    }
  }

  if (message.hasMedia) {
    try {
      const media = await message.downloadMedia?.();
      // Shared: sets mimetype/filename/hasMedia and keeps the media in the inbound media store, or inline when
      // there is none (oversized media is flagged, not kept).
      await keepInboundMedia(content, media, profileId);
    } catch (e) {
      logger.warn(`Failed to download media: ${(e as Error).message}`);
      content.hasMedia = true;
    }
    // For media messages, also store body as caption for frontend display
    if (message.body) {
      content.caption = message.body;
    }
  }

  // Extract location data - try multiple property paths
  if (message.location && message.location.latitude) {
    content.latitude = message.location.latitude;
    content.longitude = message.location.longitude;
    content.description = message.location.description || '';
    content.name = message.location.description || 'Location';
  } else if (message._data) {
    // Fallback: try _data.lat/_data.lng
    const lat = message._data.lat || message._data.latitude;
    const lng = message._data.lng || message._data.longitude;
    if (lat && lng) {
      content.latitude = lat;
      content.longitude = lng;
      content.description = message._data.loc || message._data.description || '';
      content.name = message._data.loc || message._data.description || 'Location';
      logger.log(`📍 Location from _data: ${lat}, ${lng}`);
    }
  }

  // Extract poll data - try multiple property paths
  if (msgType === 'poll_creation' || msgType === 'poll') {
    const pollName = message.pollName || message._data?.pollName || message.body;
    const pollOptions = message.pollOptions || message._data?.pollOptions;
    const allowMultipleAnswers = message.allowMultipleAnswers ?? message._data?.allowMultipleAnswers;
    if (pollName) content.question = pollName;
    if (pollName) content.pollName = pollName;
    if (pollOptions) {
      content.options = pollOptions.map?.((o: any) => typeof o === 'string' ? o : o?.name || o?.optionName || JSON.stringify(o)) || pollOptions;
      content.pollOptions = content.options;
    }
    if (allowMultipleAnswers !== undefined) content.allowMultipleAnswers = allowMultipleAnswers;
    logger.log(`📊 Poll data: name=${pollName}, options=${JSON.stringify(content.options)}`);
  }

  // Extract event data
  if (msgType === 'event_creation' || msgType === 'event') {
    const eventName = message.eventName || message._data?.eventName || message.body;
    const eventDesc = message.eventDescription || message._data?.eventDescription || message._data?.description;
    const eventStart = message.eventStartTime || message._data?.eventStartTime;
    const eventEnd = message.eventEndTime || message._data?.eventEndTime;
    const eventLoc = message.eventLocation || message._data?.eventLocation;
    if (eventName) content.eventName = eventName;
    if (eventDesc) content.eventDescription = eventDesc;
    if (eventStart) content.eventStartTime = eventStart;
    if (eventEnd) content.eventEndTime = eventEnd;
    if (eventLoc) content.eventLocation = eventLoc;
    logger.log(`📅 Event data: name=${eventName}, start=${eventStart}, loc=${eventLoc}`);
  }

  // Extract vCard/contact data
  if (message.vCards && message.vCards.length > 0) {
    content.vcard = message.vCards[0];
    // Parse vCard to extract displayName and phone
    try {
      const vcard = message.vCards[0];
      const fnMatch = vcard.match(/FN:(.*)/i);
      // Bounded quantifiers keep this linear-time: as a shared exported helper
      // the vCard is untrusted input, and the original unbounded /[^:]*:([\d+\-\s]+)/
      // is a polynomial-ReDoS sink. Real vCard TEL lines are short, so the caps
      // are behaviour-equivalent for genuine contacts.
      const telMatch = vcard.match(/TEL[^:]{0,200}:([\d+\-\s]{1,64})/i);
      if (fnMatch) content.displayName = fnMatch[1].trim();
      if (telMatch) content.phone = telMatch[1].trim();
      // Store all vCards if multiple contacts
      if (message.vCards.length > 1) {
        content.vcards = message.vCards;
      }
    } catch (e) {
      logger.warn(`Failed to parse vCard: ${(e as Error).message}`);
    }
  }

  if (own) {
    // from is the chat, as for a message received; author is this number.
    return {
      profileId,
      messageId: serializeWaMessageId(message),
      from: message.to,
      ...(message.from ? { author: message.from } : {}),
      type: msgType,
      content,
      timestamp: sentAt(message.timestamp),
      own: true,
    };
  }
  const pushName = message._data?.notifyName || message.pushName;
  return {
    profileId,
    messageId: serializeWaMessageId(message),
    from: message.from || '',
    ...(message.author ? { author: message.author } : {}),
    type: msgType,
    ...(pushName ? { pushName } : {}),
    content,
    timestamp: sentAt(message.timestamp),
  };
}

/**
 * Saves a read message and runs what follows it. Throws when the message could not be saved, so that the inbound
 * queue tries again. A message saved before (WhatsApp sent it twice, or the queue retries one that was saved) is
 * left as it is. Past the save nothing throws: a retry would find the message saved and do nothing.
 */
export async function saveInboundMessage(job: InboundJob, deps: InboundMessageDeps): Promise<void> {
  const { profileId, content } = job;
  const msgType = job.type;
  const isGroup = job.from.includes('@g.us');
  const rawSenderJid = job.author || job.from;
  // Normalize JID: whatsapp-web.js uses @c.us for individual chats,
  // but our API uses @s.whatsapp.net — normalize to prevent duplicate conversations.
  // A message this number sent is from its number, in any chat, as a chat sync stores it (Baileys adds a :device).
  let senderJid = job.own
    ? `${rawSenderJid.split('@')[0].split(':')[0]}@s.whatsapp.net`
    : isGroup ? rawSenderJid : rawSenderJid.replace('@c.us', '@s.whatsapp.net');

  // Get or create conversation — use normalized JID
  const rawJid = job.from;
  let jid = isGroup ? rawJid : rawJid.replace('@c.us', '@s.whatsapp.net');
  // The name a new chat gets: the sender's, or for a message this number sent, the chat's number.
  let senderName = job.own ? jid.split('@')[0] : job.pushName || senderJid.split('@')[0];

  // LID resolution: WhatsApp's hidden-number identity (@lid) is a separate
  // JID from the phone number for the same person -> it would create a
  // duplicate conversation/contact. For DMs, map @lid -> the real phone JID
  // (when WA can resolve it) so everything dedups onto one row.
  let lidJid: string | null = null;
  if (!isGroup && jid.includes('@lid')) {
    lidJid = jid;
    try {
      const lidEngine = deps.getEngine();
      const ident = lidEngine?.resolveIdentity ? await lidEngine.resolveIdentity(jid) : null;
      if (ident?.phoneJid) {
        jid = ident.phoneJid;
        if (job.own) senderName = jid.split('@')[0];
        else senderJid = ident.phoneJid;
      }
      if (ident?.name) senderName = ident.name;
    } catch (err) {
      deps.logger.warn(`LID resolve failed for ${jid}: ${(err as Error).message}`);
    }
  }
  let conversation = await prisma.conversation.findFirst({
    where: { profileId, jid },
  });
  // For groups, use the real WhatsApp group subject — not the sender's name.
  const groupName = isGroup ? await deps.resolveGroupName(jid, senderName || jid) : null;
  if (!conversation) {
    conversation = await prisma.conversation
      .create({
        data: {
          profileId,
          jid,
          name: isGroup ? (groupName || jid) : (senderName || jid),
          type: isGroup ? 'group' : 'user',
          ...(lidJid ? { metadata: { lidJid, lidResolved: jid !== lidJid } } : {}),
        },
      })
      .catch((err: unknown) => {
        // A new chat's first messages often arrive together: each finds no conversation, and the database
        // lets one create it. The others use that row instead of losing their message.
        if ((err as { code?: string })?.code !== 'P2002') throw err;
        return prisma.conversation.findFirstOrThrow({ where: { profileId, jid } });
      });
  } else if (isGroup && groupName && conversation.name !== groupName) {
    // Backfill the authoritative group subject onto a row previously
    // created with a sender's pushName. Only the name is at stake here, never the message.
    try {
      await prisma.conversation.update({ where: { id: conversation.id }, data: { name: groupName } });
      conversation.name = groupName;
    } catch (err) {
      deps.logger.warn(`Group subject not saved on conversation ${conversation.id}: ${(err as Error).message}`);
    }
  }

  // Save message to database
  let savedMessage;
  try {
    savedMessage = await withDeadlockRetry(() => prisma.message.create({
      data: {
        profileId,
        conversationId: conversation.id,
        messageId: job.messageId,
        direction: job.own ? 'outgoing' : 'incoming',
        senderJid,
        type: msgType === 'chat' ? 'text' : msgType,
        content,
        status: job.own ? 'sent' : 'received',
        timestamp: new Date(job.timestamp),
      },
    }));
  } catch (err) {
    if ((err as { code?: string })?.code !== 'P2002') throw err;
    // Saved before, on (profileId, messageId). The media this copy kept goes, unless the saved row is this copy.
    deps.logger.debug(`Incoming message ${job.messageId.replace(/[\r\n]/g, '')} is saved already`);
    if (content.mediaKey) {
      const saved = await prisma.message
        .findFirst({ where: { profileId, messageId: job.messageId }, select: { content: true } })
        .catch(() => null);
      if (saved && (saved.content as { mediaKey?: string } | null)?.mediaKey !== content.mediaKey) {
        await removeInboundMedia([content.mediaKey]);
      }
    }
    return;
  }

  if (job.own) {
    // Sent from the phone or another linked device: it shows in the chat, and nothing runs after it (no notification,
    // contact, webhook or automation), as for a send.
    try {
      await withDeadlockRetry(() => prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: savedMessage.timestamp } }));
    } catch (err) {
      deps.logger.warn(`Conversation ${conversation.id} not updated for an own message: ${(err as Error).message}`);
    }
    deps.emitOutgoing(savedMessage);
    return;
  }

  try {
    // Update conversation. AUTO_READ_ON_RECEIVE (default off): when enabled,
    // immediately send "seen" to WhatsApp (marks read on the phone) and keep
    // the dashboard unread count at zero so both stay consistent.
    const autoRead = deps.autoReadOnReceive;
    const conversationId = conversation.id;
    try {
      await withDeadlockRetry(() => prisma.conversation.update({
        where: { id: conversationId },
        data: {
          // Use the message's real timestamp (from WhatsApp), not the server
          // clock — resilient to host clock skew/drift on air-gapped boxes.
          lastMessageAt: savedMessage.timestamp,
          unreadCount: autoRead ? 0 : { increment: 1 },
          // The customer wrote: the chat is open again, whether it was pending, snoozed or resolved.
          status: 'open',
          snoozedUntil: null,
        },
      }));
      Object.assign(conversation, { status: 'open', snoozedUntil: null }); // what the realtime event below carries
    } catch (err) {
      // The message is saved. A conversation whose unread count or time is off beats a message that never
      // reaches the dashboard, the webhooks or automation.
      deps.logger.warn(`Conversation ${conversationId} not updated for an incoming message: ${(err as Error).message}`);
    }
    if (autoRead) {
      try {
        await deps.getEngine()?.markAsRead?.(jid);
      } catch (err) {
        deps.logger.warn(`Auto-read failed for ${jid}: ${(err as Error).message}`);
      }
    }

    // Emit via WebSocket for real-time chat
    deps.emitRealtime({
      type: 'message:received',
      message: savedMessage,
      conversation,
    });

    // Emit on the app bus (drives webhook delivery + plugins). fromMe is
    // already skipped above.
    deps.emitMessageReceived({
      profileId,
      id: savedMessage.id,
      from: senderJid,
      body: content.text ?? content.caption ?? '',
      type: savedMessage.type,
      hasMedia: !!(content.url || content.hasMedia),
      timestamp: savedMessage.timestamp,
      conversationId: conversation.id,
    });

    // === Notification: new message ===
    const msgPreview = (content.text || content.caption || msgType).substring(0, 80);
    deps.notify(
      `📨 New message from ${senderName}`,
      msgPreview,
      { profileId, conversationId: conversation.id, messageId: savedMessage.id, senderJid },
    ).catch(err => deps.logger.warn(`Notification error (message): ${err.message}`));

    // Check if this is a new contact
    const phone = senderJid.split('@')[0];
    const existingContact = await prisma.contact.findFirst({
      where: { profileId, phone },
    });
    const isNewContact = !existingContact;

    // Auto-create contact if new
    if (isNewContact && phone && !isGroup) {
      await prisma.contact.create({
        data: {
          profileId,
          phone,
          name: senderName || phone,
          tags: [],
        },
      }).catch(() => {}); // Ignore duplicate errors
    }

    // === AUTOMATION: Process through Rule Engine ===
    const incomingMsg: IncomingMessage = {
      profileId,
      conversationId: conversation.id,
      senderJid,
      senderName,
      messageType: RULE_MESSAGE_TYPES.get(msgType) ?? msgType,
      content,
      timestamp: new Date(),
      isGroup,
      isNewContact,
    };

    // Fast-fail guard: skip automation entirely when the profile is at its
    // daily cap. Uses the same warm-up-aware effective cap as the send gate
    // so this short-circuit matches what the gate would enforce. The actual
    // counter increment is owned by SendGateService (every automation reply
    // ultimately goes through MessagesService → the send gate), so
    // incrementing here too would double-count. null cap means unlimited.
    // Automation replies are within the customer-service window (the sender
    // just messaged us), so they are SERVICE traffic and hit only the overall
    // backstop — never the cold/warm-up cap, which would wrongly skip replies.
    const currentProfile = await prisma.profile.findUnique({ where: { id: profileId } });
    const backstop = currentProfile?.dailyMessageLimit ?? null;
    // A pending daily reset means the counter is stale; let automation through
    // so the send gate performs its lazy reset (mirrors the pre-enqueue guard).
    const resetDue = !currentProfile?.dailyResetAt || currentProfile.dailyResetAt <= new Date();
    if (
      currentProfile &&
      backstop != null &&
      !resetDue &&
      currentProfile.dailyMessageCount >= backstop
    ) {
      deps.logger.warn(`Daily message limit reached for profile ${profileId}: ${currentProfile.dailyMessageCount}/${backstop}, skipping automation`);
    } else {
      const results = await deps.processAutomation(incomingMsg);

      // Log automation action results. Counter increments happen in the
      // send gate, not here (see note above).
      for (const result of results) {
        if (result.success) {
          deps.logger.log(`✅ Action "${result.action}" succeeded for ${senderJid}${result.data?.message ? `: ${(result.data.message as string).substring(0, 50)}...` : ''}`);
        } else {
          deps.logger.error(`❌ Action "${result.action}" failed for ${senderJid}: ${result.error || 'Unknown error'}`);
        }
      }

      if (results.length > 0) {
        deps.logger.log(`Automation processed ${results.length} action(s) for message from ${senderJid}`);
      }
    }
  } catch (error) {
    deps.logger.error(`Error after saving incoming message ${job.messageId.replace(/[\r\n]/g, '')}:`, error);
  }
}

/** How long a message this number sent waits before it is read: when MultiWA sent it, the send has stored its id by then. */
export const OWN_MESSAGE_WAIT_MS = 5_000;

/**
 * Whether a message this number sent is one to store: typed on the phone or another linked device. One whose WhatsApp
 * id is stored after the wait is MultiWA's own send, stored by it; one with no id cannot be told apart, so it is left.
 * A send slower than the wait is stored here first, and its send's markSent then keeps its own row.
 */
async function isOwnMessageToStore(message: any, profileId: string): Promise<boolean> {
  const id = resolveWaMessageId(message);
  if (!id) return false;
  // ponytail: an in-memory wait; a process that stops inside it drops the message live, and a chat sync stores it.
  await new Promise((resolve) => setTimeout(resolve, OWN_MESSAGE_WAIT_MS));
  return !(await prisma.message.findFirst({ where: { profileId, messageId: id }, select: { id: true } }));
}

/**
 * Reads and saves an engine message. With the inbound queue, a copy waits there first: when the save fails, or the
 * process stops before it is done, the queue saves it. Never throws.
 */
export async function handleInboundMessage(message: any, profileId: string, deps: InboundMessageDeps, queue?: InboundQueue): Promise<void> {
  let held = false;
  try {
    if (message?.fromMe && !(await isOwnMessageToStore(message, profileId))) return;
    const job = await readInboundMessage(message, profileId, deps.logger);
    if (!job) return;
    const saved = queue?.hold(job);
    held = !!saved;
    await saveInboundMessage(job, deps);
    saved?.();
  } catch (error) {
    const id = String(resolveWaMessageId(message) ?? '(no id)').replace(/[\r\n]/g, '');
    const from = String(message.from ?? '').replace(/[\r\n]/g, '');
    deps.logger.error(`Error processing incoming message ${id} from ${from}${held ? ' (the inbound queue tries again)' : ''}:`, error);
  }
}
