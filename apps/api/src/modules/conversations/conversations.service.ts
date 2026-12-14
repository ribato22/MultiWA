// MultiWA Gateway - Conversations Service
// apps/api/src/modules/conversations/conversations.service.ts

import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { prisma } from '@multiwa/database';
import { NotificationType, removeInboundMedia } from '@multiwa/engine-runtime';
import { GroupsService } from '../groups/groups.service';
import { EventsGateway } from '../events/events.gateway';
import { NotificationsService } from '../notifications/notifications.service';
import { assignableUser } from '../auth/assignable-user';
import { CONVERSATION_STATUSES, UpdateConversationDto } from './dto';
import { clampMessagePage, pageOffset, pageSize } from '../../common/page-size';
import { likeLiteral } from '../../common/like-literal';

/** A conversation's team-inbox fields: the answer of PATCH /conversations/:id and the conversation:update event. */
const TRIAGE_SELECT = {
  id: true,
  profileId: true,
  status: true,
  snoozedUntil: true,
  assignedUserId: true,
  assignedUser: { select: { id: true, name: true } },
} as const;

/**
 * The keys of the media a conversation's messages keep in the inbound media store, to delete with them.
 * ponytail: a media that arrives between this read and the delete stays stored, until its profile is deleted.
 */
async function storedMedia(conversationId: string): Promise<string[]> {
  const messages = await prisma.message.findMany({
    where: { conversationId, content: { path: ['mediaKey'], string_starts_with: 'inbound/' } },
    select: { content: true },
  });
  return messages.map((m) => (m.content as { mediaKey: string }).mediaKey);
}

@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    private readonly groupsService: GroupsService,
    private readonly realtime: EventsGateway,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * The unread messages of the organization's profiles (those GET /profiles lists): in all, and per profile that has
   * any. Only the organization's own profiles: a profile in no workspace belongs to none.
   */
  async getOrgUnreadCount(organizationId: string): Promise<{ count: number; byProfile: Record<string, number> }> {
    const rows = await prisma.conversation.groupBy({
      by: ['profileId'],
      where: { profile: { workspace: { organizationId } }, unreadCount: { gt: 0 } },
      _sum: { unreadCount: true },
    });
    const byProfile = Object.fromEntries(rows.map((r) => [r.profileId, r._sum.unreadCount ?? 0]));
    return { count: Object.values(byProfile).reduce((sum, n) => sum + n, 0), byProfile };
  }

  /**
   * A page of conversations, the latest first: one profile's, or without a profile those of every profile of the
   * organization, which are the profiles GET /profiles lists (ProfilesService.findAll). Each row of that list also
   * names its profile, for a label.
   */
  async findAll(profileId: string | undefined, options: {
    type?: string;
    limit?: number;
    offset?: number;
    search?: string;
    status?: string;
    /** 'me' (with userId), 'unassigned' or a user's id. */
    assignee?: string;
    userId?: string;
    /** The caller's organization: the list without a profile covers its profiles, and nothing else. */
    organizationId?: string;
  }) {
    // Without either, Prisma would read an undefined filter as none: every organization's chats.
    if (!profileId && !options.organizationId) throw new ForbiddenException('Missing organization context');
    const where: any = profileId ? { profileId } : { profile: { workspace: { organizationId: options.organizationId } } };

    if (options.type) {
      where.type = options.type;
    }

    if (options.status) {
      if (!(CONVERSATION_STATUSES as readonly string[]).includes(options.status)) {
        throw new BadRequestException(`status must be one of: ${CONVERSATION_STATUSES.join(', ')}`);
      }
      where.status = options.status;
    }
    if (options.assignee === 'unassigned') where.assignedUserId = null;
    else if (options.assignee === 'me') {
      if (!options.userId) throw new BadRequestException('assignee=me needs a signed-in user');
      where.assignedUserId = options.userId;
    } else if (options.assignee) where.assignedUserId = options.assignee;

    // The chats whose name, contact or number holds the text typed: a list stops at 100, a search finds an older chat.
    const search = typeof options.search === 'string' ? options.search.trim() : '';
    if (search) {
      const text = likeLiteral(search);
      where.OR = [
        { name: { contains: text, mode: 'insensitive' } },
        { jid: { contains: text } },
        { contact: { name: { contains: text, mode: 'insensitive' } } },
        { contact: { whatsappName: { contains: text, mode: 'insensitive' } } },
        { contact: { phone: { contains: text } } },
      ];
    }

    const [conversations, total] = await Promise.all([
      prisma.conversation.findMany({
        where,
        take: Math.min(pageSize(options.limit), 100),
        skip: pageOffset(options.offset),
        orderBy: { lastMessageAt: 'desc' },
        include: {
          _count: { select: { messages: true } },
          contact: { select: { name: true, phone: true } },
          assignedUser: { select: { id: true, name: true } },
          ...(profileId ? {} : { profile: { select: { id: true, displayName: true, phoneNumber: true } } }),
        },
      }),
      prisma.conversation.count({ where }),
    ]);

    // Not a nested `messages: { take: 1 }` include: Prisma 7 serves that on findMany
    // by loading EVERY message of every listed conversation (inline base64 media
    // included) and trimming in memory, which OOM-killed the api on a limit=500
    // list. findFirst pushes LIMIT 1 into SQL.
    const lastMessages = await Promise.all(conversations.map((c) =>
      prisma.message.findFirst({
        where: { conversationId: c.id },
        orderBy: { timestamp: 'desc' },
      }),
    ));

    // For conversations without a contact, try to resolve names by JID phone number, in the chat's own profile's
    // contacts: keyed `profileId:phone`.
    const unlinkedConvs = conversations.filter(c => !c.contact && c.jid?.includes('@s.whatsapp.net'));
    const phoneToName: Record<string, string> = {};

    if (unlinkedConvs.length > 0) {
      const phones = unlinkedConvs.map(c => c.jid.split('@')[0]);
      const contacts = await prisma.contact.findMany({
        where: {
          profileId: { in: [...new Set(unlinkedConvs.map((c) => c.profileId))] },
          phone: { in: phones },
        },
        select: { profileId: true, phone: true, name: true },
      });
      for (const ct of contacts) {
        if (ct.phone && ct.name) {
          phoneToName[`${ct.profileId}:${ct.phone}`] = ct.name;
        }
      }
    }

    // Resolve group names from WhatsApp engine (per-JID for reliability)
    const groupConvs = conversations.filter(c => 
      (c.type === 'group' || c.jid?.includes('@g.us')) &&
      (!c.name || /^[0-9]+(@g\.us|@s\.whatsapp\.net)?$/.test(c.name) || c.name === c.jid)
    );
    const groupJidToName: Record<string, string> = {};

    if (groupConvs.length > 0) {
      // Resolve each group name individually (faster than loading all 270+ groups)
      const resolvePromises = groupConvs.map(async (gc) => {
        try {
          const groupInfo = await this.groupsService.getById(gc.profileId, gc.jid);
          if (groupInfo?.name) {
            groupJidToName[gc.jid] = groupInfo.name;
            // Update DB for future lookups
            prisma.conversation.update({
              where: { id: gc.id },
              data: { name: groupInfo.name },
            }).catch(() => {}); // fire-and-forget
          }
        } catch {
          // Engine not connected or group not found — skip silently
        }
      });
      await Promise.allSettled(resolvePromises);
    }

    return {
      conversations: conversations.map((c, i) => {
        const jidPhone = c.jid?.split('@')[0] || '';
        const isGroup = c.type === 'group' || c.jid?.includes('@g.us');
        const resolvedName = c.contact?.name || phoneToName[`${c.profileId}:${jidPhone}`] || null;
        
        // For groups: try real name from engine, fall back to stored name, then 'Group Chat'
        const isJidLikeName = !c.name || /^[0-9]+(@g\.us|@s\.whatsapp\.net)?$/.test(c.name) || c.name === c.jid;
        const displayName = isGroup
          ? (groupJidToName[c.jid] || (isJidLikeName ? 'Group Chat' : c.name))
          : resolvedName;

        return {
          ...c,
          messageCount: c._count.messages,
          lastMessage: lastMessages[i] || null,
          contactName: displayName,
          contactPhone: c.contact?.phone || (c.jid?.includes('@s.whatsapp.net') ? jidPhone : null),
          _count: undefined,
          contact: undefined,
        };
      }),
      total,
    };
  }

  // Get conversation with recent messages
  async findOne(id: string, messageLimit?: number) {
    const conversation = await prisma.conversation.findUnique({
      where: { id },
      include: {
        messages: {
          take: clampMessagePage(messageLimit),
          orderBy: { timestamp: 'desc' },
        },
        contact: true,
        assignedUser: { select: { id: true, name: true } },
      },
    });

    if (!conversation) throw new NotFoundException('Conversation not found');
    
    // Reverse messages to chronological order
    conversation.messages.reverse();
    
    return conversation;
  }

  /**
   * The team inbox: sets the status (snoozed needs a snoozedUntil in the future; any other status clears it) or the
   * assignee (null unassigns). The profile's dashboards hear of it, and a new assignee gets a notification unless they
   * assigned themselves.
   */
  async update(id: string, dto: UpdateConversationDto, actorId?: string) {
    const row = await prisma.conversation.findUnique({
      where: { id },
      select: { ...TRIAGE_SELECT, name: true, jid: true, contact: { select: { name: true } } },
    });
    if (!row) throw new NotFoundException('Conversation not found');

    const data: { status?: string; snoozedUntil?: Date | null; assignedUserId?: string | null } = {};
    if (dto.snoozedUntil !== undefined && dto.status !== 'snoozed') {
      throw new BadRequestException('snoozedUntil goes with status snoozed');
    }
    if (dto.status === 'snoozed') {
      const until = dto.snoozedUntil ? new Date(dto.snoozedUntil) : null;
      if (!until || !(until.getTime() > Date.now())) throw new BadRequestException('status snoozed needs a snoozedUntil in the future');
      data.status = 'snoozed';
      data.snoozedUntil = until;
    } else if (dto.status !== undefined) {
      if (dto.status !== row.status) data.status = dto.status;
      if (row.snoozedUntil) data.snoozedUntil = null;
    }
    if (dto.assignedUserId !== undefined) {
      const assignee = dto.assignedUserId || null;
      if (assignee !== row.assignedUserId) data.assignedUserId = assignee ? await assignableUser(row.profileId, assignee) : null;
    }

    const { name, jid, contact, ...unchanged } = row;
    if (Object.keys(data).length === 0) return unchanged; // nothing differs: no write, no event
    const updated = await prisma.conversation.update({ where: { id }, data, select: TRIAGE_SELECT });
    this.realtime.emitConversationUpdate(updated.profileId, updated);

    if (data.assignedUserId && data.assignedUserId !== actorId) {
      const chat = name || contact?.name || jid.split('@')[0];
      this.notifications
        .create({
          userId: data.assignedUserId,
          type: NotificationType.ASSIGNMENT,
          title: 'A chat was assigned to you',
          body: chat,
          metadata: { profileId: updated.profileId, conversationId: id },
        })
        .catch((err: Error) => this.logger.warn(`Assignment notification failed: ${err.message.replace(/[\r\n]/g, '')}`));
    }
    return updated;
  }

  // The cron library calls the job with its onComplete as the first argument, so the clock is taken here.
  @Cron(CronExpression.EVERY_MINUTE)
  async wakeSnoozed(): Promise<void> {
    try {
      await this.openDueSnoozed(new Date());
    } catch (e) {
      this.logger.error(`Opening the snoozed chats failed: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }

  /** Opens the snoozed conversations whose snoozedUntil has come, 500 a minute, and tells their profiles' dashboards. */
  async openDueSnoozed(now: Date): Promise<number> {
    const due = await prisma.conversation.findMany({
      where: { status: 'snoozed', snoozedUntil: { lte: now } },
      select: { id: true },
      take: 500,
    });
    if (!due.length) return 0;
    const ids = due.map((c) => c.id);
    // Still snoozed and due: a change an agent made in between wins.
    await prisma.conversation.updateMany({
      where: { id: { in: ids }, status: 'snoozed', snoozedUntil: { lte: now } },
      data: { status: 'open', snoozedUntil: null },
    });
    const opened = await prisma.conversation.findMany({ where: { id: { in: ids }, status: 'open' }, select: TRIAGE_SELECT });
    for (const c of opened) this.realtime.emitConversationUpdate(c.profileId, c);
    return opened.length;
  }

  // Mark conversation as read
  async markAsRead(id: string) {
    await prisma.conversation.update({
      where: { id },
      data: { unreadCount: 0 },
    });

    // The messages the customer wrote. One sent to them keeps what its receipts said: a failed send stays failed, and a
    // broadcast counts its delivered and read messages from that column.
    await prisma.message.updateMany({
      where: { conversationId: id, direction: 'incoming', status: { not: 'read' } },
      data: { status: 'read' },
    });

    return { success: true };
  }

  // Archive conversation
  async archive(id: string) {
    await this.mergeMetadata(id, { archived: true });
    return { success: true };
  }

  // Unarchive conversation
  async unarchive(id: string) {
    await this.mergeMetadata(id, { archived: false });
    return { success: true };
  }

  /** Sets keys of the chat's metadata and keeps the rest: its @lid number, which the send gate reads, pin and mute. */
  private async mergeMetadata(id: string, patch: Record<string, boolean>) {
    const conversation = await prisma.conversation.findUnique({ where: { id }, select: { metadata: true } });
    if (!conversation) throw new NotFoundException('Conversation not found');
    await prisma.conversation.update({
      where: { id },
      data: { metadata: { ...((conversation.metadata as Record<string, any>) || {}), ...patch } },
    });
  }

  // Toggle mute conversation
  async toggleMute(id: string) {
    const conversation = await prisma.conversation.findUnique({ where: { id } });
    if (!conversation) throw new NotFoundException('Conversation not found');
    const meta = (conversation.metadata as any) || {};
    const isMuted = !meta.isMuted;
    await prisma.conversation.update({
      where: { id },
      data: { metadata: { ...meta, isMuted } },
    });
    return { success: true, isMuted };
  }

  // Toggle pin conversation
  async togglePin(id: string) {
    const conversation = await prisma.conversation.findUnique({ where: { id } });
    if (!conversation) throw new NotFoundException('Conversation not found');
    const meta = (conversation.metadata as any) || {};
    const isPinned = !meta.isPinned;
    await prisma.conversation.update({
      where: { id },
      data: { metadata: { ...meta, isPinned } },
    });
    return { success: true, isPinned };
  }

  // Clear all messages in conversation (without deleting the conversation)
  async clearMessages(id: string) {
    const conversation = await prisma.conversation.findUnique({ where: { id } });
    if (!conversation) throw new NotFoundException('Conversation not found');
    const media = await storedMedia(id);
    await prisma.message.deleteMany({ where: { conversationId: id } });
    await removeInboundMedia(media);
    await prisma.conversation.update({
      where: { id },
      data: { unreadCount: 0, lastMessageAt: null },
    });
    return { success: true };
  }

  // Delete a conversation: its messages go with it (ON DELETE CASCADE), in the same statement, then the media they kept.
  async delete(id: string) {
    const media = await storedMedia(id);
    await prisma.conversation.delete({ where: { id } });
    await removeInboundMedia(media);
    return { success: true };
  }

  // Get messages with pagination
  async getMessages(id: string, options: { limit?: number; before?: string }) {
    const where: any = { conversationId: id };
    
    if (options.before) {
      // A cursor that is not one of this chat's messages answered the newest page, as if there were none.
      const beforeMsg = await prisma.message.findFirst({
        where: { id: options.before, conversationId: id },
        select: { timestamp: true },
      });
      if (!beforeMsg) throw new BadRequestException('before must be the id of a message of this conversation');
      where.timestamp = { lt: beforeMsg.timestamp };
    }

    const messages = await prisma.message.findMany({
      where,
      take: clampMessagePage(options.limit),
      orderBy: { timestamp: 'desc' },
    });

    // Reverse to chronological
    messages.reverse();

    return { messages, hasMore: messages.length === clampMessagePage(options.limit) };
  }
}
