// ConversationsService Unit Tests — the pure listing/filtering/pagination and
// mapping/normalization logic, plus not-found handling. Prisma is mocked (no DB)
// and GroupsService is stubbed so the WhatsApp engine chain never loads on Node.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    workspace: { findMany: vi.fn() },
    profile: { findMany: vi.fn(), findUnique: vi.fn() },
    user: { findFirst: vi.fn() },
    conversation: {
      groupBy: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
    contact: { findMany: vi.fn() },
    message: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  },
}));

// GroupsService drags in the engine adapters (puppeteer/native) through its
// EngineManager dependency; replace the module with a light class stub so the
// service file loads in isolation.
vi.mock('../groups/groups.service', () => ({ GroupsService: class {} }));

import { LocalInboundMediaStore } from '@multiwa/engine-runtime';
import { prisma } from '@multiwa/database';
import { ConversationsService } from './conversations.service';
import { MAX_MESSAGE_PAGE } from '../../common/page-size';

function makeService(
  groupsStub: any = { getById: vi.fn() },
  realtime: any = { emitConversationUpdate: vi.fn() },
  notifications: any = { create: vi.fn().mockResolvedValue({}) },
): ConversationsService {
  return new ConversationsService(groupsStub, realtime, notifications);
}

describe('ConversationsService', () => {
  beforeEach(() => {
    vi.mocked(prisma.workspace.findMany).mockReset();
    vi.mocked(prisma.profile.findMany).mockReset();
    vi.mocked(prisma.conversation.groupBy).mockReset();
    vi.mocked(prisma.conversation.findMany).mockReset();
    vi.mocked(prisma.conversation.count).mockReset();
    vi.mocked(prisma.conversation.findUnique).mockReset();
    vi.mocked(prisma.conversation.update).mockReset().mockResolvedValue({} as any);
    vi.mocked(prisma.contact.findMany).mockReset();
    vi.mocked(prisma.message.findUnique).mockReset();
    vi.mocked(prisma.message.findMany).mockReset();
    vi.mocked(prisma.message.findFirst).mockReset();
  });

  describe('getOrgUnreadCount (tenant scoping)', () => {
    it("adds up the unread messages of ONLY the org's profiles, in all and per profile", async () => {
      vi.mocked(prisma.conversation.groupBy).mockResolvedValueOnce([
        { profileId: 'p1', _sum: { unreadCount: 40 } },
        { profileId: 'p2', _sum: { unreadCount: 2 } },
      ] as any);

      const unread = await makeService().getOrgUnreadCount('org-1');

      expect(unread).toEqual({ count: 42, byProfile: { p1: 40, p2: 2 } });
      expect(prisma.conversation.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ by: ['profileId'], where: { profile: { workspace: { organizationId: 'org-1' } }, unreadCount: { gt: 0 } } }),
      );
    });

    it('is 0 with no unread message', async () => {
      vi.mocked(prisma.conversation.groupBy).mockResolvedValueOnce([] as any);

      expect(await makeService().getOrgUnreadCount('org-1')).toEqual({ count: 0, byProfile: {} });
    });
  });

  describe('findAll (filtering / pagination)', () => {
    it('applies default pagination (take 50 / skip 0) and filters only by profileId', async () => {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(0 as any);

      const res = await makeService().findAll('prof-1', {});

      expect(prisma.conversation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { profileId: 'prof-1' },
          take: 50,
          skip: 0,
          orderBy: { lastMessageAt: 'desc' },
        }),
      );
      expect(prisma.conversation.count).toHaveBeenCalledWith({ where: { profileId: 'prof-1' } });
      expect(res.total).toBe(0);
    });

    it('merges the type filter and honors custom limit/offset on both queries', async () => {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(0 as any);

      await makeService().findAll('prof-1', { type: 'group', limit: 10, offset: 20 });

      expect(prisma.conversation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { profileId: 'prof-1', type: 'group' },
          take: 10,
          skip: 20,
        }),
      );
      expect(prisma.conversation.count).toHaveBeenCalledWith({
        where: { profileId: 'prof-1', type: 'group' },
      });
    });

    it('clamps an oversized limit so one call cannot load an unbounded page', async () => {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(0 as any);

      await makeService().findAll('prof-1', { limit: 500 });

      expect(prisma.conversation.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));
    });

    // Prisma truncates a fractional `take`, so 0.5 would load an empty page.
    it('falls back to the default page for a limit below 1', async () => {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(0 as any);

      await makeService().findAll('prof-1', { limit: 0.5 });

      expect(prisma.conversation.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));
    });

    // A list stops at 100 chats: a search finds an older one by its name, its contact or its number.
    it("searches the chat's name, its contact's names and the number, for the text typed", async () => {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(0 as any);

      await makeService().findAll('prof-1', { search: ' 50%_Bu\\ ' });

      const text = '50\\%\\_Bu\\\\';
      const where = {
        profileId: 'prof-1',
        OR: [
          { name: { contains: text, mode: 'insensitive' } },
          { jid: { contains: text } },
          { contact: { name: { contains: text, mode: 'insensitive' } } },
          { contact: { whatsappName: { contains: text, mode: 'insensitive' } } },
          { contact: { phone: { contains: text } } },
        ],
      };
      expect(prisma.conversation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(prisma.conversation.count).toHaveBeenCalledWith({ where });
    });

    it('lists every chat for a search of spaces', async () => {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(0 as any);

      await makeService().findAll('prof-1', { search: '   ' });

      expect(prisma.conversation.count).toHaveBeenCalledWith({ where: { profileId: 'prof-1' } });
    });
  });

  describe('findAll (last message loading)', () => {
    // Prisma 7 (JS query compiler + pg adapter) serves a nested `take` on a
    // findMany relation by selecting EVERY child row of every listed parent and
    // trimming in memory. Messages carry inline base64 media, so the list query
    // must not include `messages`; each conversation's latest message is read with
    // a single-row query instead (LIMIT reaches SQL for findFirst).
    it('reads each last message with its own single-row query, never a nested relation page', async () => {
      const base = { profileId: 'prof-1', type: 'user', name: 'x', unreadCount: 0, contact: null };
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([
        { ...base, id: 'c1', jid: 'a@lid', _count: { messages: 7 } },
        { ...base, id: 'c2', jid: 'b@lid', _count: { messages: 2 } },
      ] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(2 as any);
      vi.mocked(prisma.message.findFirst).mockImplementation((async (args: any) =>
        ({ c1: { id: 'm-c1' }, c2: { id: 'm-c2' } } as any)[args.where.conversationId]) as any);

      const { conversations } = await makeService().findAll('prof-1', {});

      const listArgs = vi.mocked(prisma.conversation.findMany).mock.calls[0][0] as any;
      expect(listArgs.include).not.toHaveProperty('messages');
      expect(prisma.message.findFirst).toHaveBeenCalledWith({
        where: { conversationId: 'c1' },
        orderBy: { timestamp: 'desc' },
      });
      expect(conversations.map((c: any) => [c.id, c.lastMessage?.id])).toEqual([
        ['c1', 'm-c1'],
        ['c2', 'm-c2'],
      ]);
    });
  });

  describe('findAll (mapping / normalization)', () => {
    it('flattens counts + last message, resolves the contact name, and strips internal fields', async () => {
      const conv = {
        id: 'c1',
        profileId: 'prof-1',
        jid: '628999@s.whatsapp.net',
        type: 'user',
        name: '628999',
        unreadCount: 3,
        _count: { messages: 5 },
        contact: { name: 'Bob', phone: '628999' },
      };
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(1 as any);
      vi.mocked(prisma.message.findFirst).mockResolvedValueOnce({ id: 'm-last', body: 'hi' } as any);

      const { conversations } = await makeService().findAll('prof-1', {});
      const row = conversations[0] as any;

      expect(row.id).toBe('c1'); // spread preserved
      expect(row.messageCount).toBe(5);
      expect(row.lastMessage).toEqual({ id: 'm-last', body: 'hi' });
      expect(row.contactName).toBe('Bob');
      expect(row.contactPhone).toBe('628999');
      // linked contact means no phone-book fallback lookup happens
      expect(prisma.contact.findMany).not.toHaveBeenCalled();
      // internal join fields must not leak to the API response
      expect(row.messages).toBeUndefined();
      expect(row._count).toBeUndefined();
      expect(row.contact).toBeUndefined();
    });

    it('resolves an unlinked @s.whatsapp.net conversation name from the contact phone book', async () => {
      const conv = {
        id: 'c2',
        profileId: 'prof-1',
        jid: '628111@s.whatsapp.net',
        type: 'user',
        name: '628111',
        unreadCount: 0,
        _count: { messages: 0 },
        contact: null,
      };
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(1 as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([{ profileId: 'prof-1', phone: '628111', name: 'Alice' }] as any);

      const { conversations } = await makeService().findAll('prof-1', {});
      const row = conversations[0] as any;

      expect(prisma.contact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { profileId: { in: ['prof-1'] }, phone: { in: ['628111'] } } }),
      );
      expect(row.contactName).toBe('Alice');
      expect(row.contactPhone).toBe('628111');
      expect(row.lastMessage).toBeNull();
    });

    it("falls back to 'Group Chat' when the engine cannot resolve a JID-like group name", async () => {
      const gid = '120363-abc@g.us';
      const conv = {
        id: 'c3',
        profileId: 'prof-1',
        jid: gid,
        type: 'group',
        name: gid, // name === jid => treated as JID-like placeholder
        unreadCount: 0,
        _count: { messages: 1 },
        contact: null,
      };
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(1 as any);
      const getById = vi.fn().mockRejectedValue(new Error('engine offline'));

      const { conversations } = await makeService({ getById }).findAll('prof-1', {});
      const row = conversations[0] as any;

      expect(getById).toHaveBeenCalledWith('prof-1', gid);
      expect(row.contactName).toBe('Group Chat');
    });
  });

  describe('findAll (every profile of the organization)', () => {
    it("lists only the organization's profiles' chats, with the same filters, each naming its profile", async () => {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(0 as any);

      await makeService().findAll(undefined, { organizationId: 'org-1', status: 'open', assignee: 'unassigned', offset: 50 });

      const where = { profile: { workspace: { organizationId: 'org-1' } }, status: 'open', assignedUserId: null };
      expect(prisma.conversation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where, skip: 50, orderBy: { lastMessageAt: 'desc' } }),
      );
      expect(prisma.conversation.count).toHaveBeenCalledWith({ where });
      const listArgs = vi.mocked(prisma.conversation.findMany).mock.calls[0][0] as any;
      expect(listArgs.include.profile).toEqual({ select: { id: true, displayName: true, phoneNumber: true } });
    });

    it('a list of one profile names no profile: the caller chose it', async () => {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(0 as any);

      await makeService().findAll('prof-1', { organizationId: 'org-1' });

      const listArgs = vi.mocked(prisma.conversation.findMany).mock.calls[0][0] as any;
      expect(listArgs.where).toEqual({ profileId: 'prof-1' });
      expect(listArgs.include).not.toHaveProperty('profile');
    });

    // Prisma reads `undefined` as no filter at all: that would be every organization's chats.
    it('refuses a list with neither a profile nor an organization, and reads nothing', async () => {
      await expect(makeService().findAll(undefined, {})).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.conversation.findMany).not.toHaveBeenCalled();
    });

    it("names an unlinked chat from its own profile's contacts, not another number's", async () => {
      const conv = (id: string, profileId: string) => ({
        id, profileId, jid: '628111@s.whatsapp.net', type: 'user', name: null, unreadCount: 0, _count: { messages: 0 }, contact: null,
      });
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv('c1', 'p1'), conv('c2', 'p2')] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(2 as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([
        { profileId: 'p1', phone: '628111', name: 'Alice' },
        { profileId: 'p2', phone: '628111', name: 'Ibu Alice' },
      ] as any);

      const { conversations } = await makeService().findAll(undefined, { organizationId: 'org-1' });

      expect(prisma.contact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { profileId: { in: ['p1', 'p2'] }, phone: { in: ['628111', '628111'] } } }),
      );
      expect(conversations.map((c: any) => [c.id, c.contactName])).toEqual([['c1', 'Alice'], ['c2', 'Ibu Alice']]);
    });

    it("asks a group's name of the group chat's own profile", async () => {
      const gid = '120363-abc@g.us';
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([
        { id: 'c3', profileId: 'p2', jid: gid, type: 'group', name: gid, unreadCount: 0, _count: { messages: 1 }, contact: null },
      ] as any);
      vi.mocked(prisma.conversation.count).mockResolvedValueOnce(1 as any);
      const getById = vi.fn().mockResolvedValue({ name: 'Team' });

      const { conversations } = await makeService({ getById }).findAll(undefined, { organizationId: 'org-1' });

      expect(getById).toHaveBeenCalledWith('p2', gid);
      expect((conversations[0] as any).contactName).toBe('Team');
    });
  });

  describe('archive and unarchive', () => {
    it("keep the rest of the chat's metadata: its @lid number, which the send gate reads, pin and mute", async () => {
      const metadata = { lidJid: '123456789@lid', lidResolved: true, isPinned: true, isMuted: true };
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ metadata } as any);
      const service = makeService();

      await service.archive('c1');
      expect(prisma.conversation.update).toHaveBeenLastCalledWith({ where: { id: 'c1' }, data: { metadata: { ...metadata, archived: true } } });
      await service.unarchive('c1');
      expect(prisma.conversation.update).toHaveBeenLastCalledWith({ where: { id: 'c1' }, data: { metadata: { ...metadata, archived: false } } });
    });

    it('a chat that is not there: 404', async () => {
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null);

      await expect(makeService().archive('gone')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('findOne (not-found + ordering)', () => {
    it('throws NotFoundException when the conversation is missing', async () => {
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(null as any);
      await expect(makeService().findOne('nope')).rejects.toThrow(NotFoundException);
    });

    it('returns messages reversed into chronological order', async () => {
      // DB returns newest-first; the service reverses to oldest-first.
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({
        id: 'c1',
        contact: null,
        messages: [{ id: 'm3' }, { id: 'm2' }, { id: 'm1' }],
      } as any);

      const conv = await makeService().findOne('c1');

      expect(conv.messages.map((m: any) => m.id)).toEqual(['m1', 'm2', 'm3']);
    });
  });

  describe('getMessages (cursor pagination)', () => {
    it('turns a `before` id into a timestamp `lt` filter and flags hasMore on a full page', async () => {
      const ts = new Date('2026-07-20T00:00:00.000Z');
      vi.mocked(prisma.message.findFirst).mockResolvedValueOnce({ timestamp: ts } as any);
      vi.mocked(prisma.message.findMany).mockResolvedValueOnce([{ id: 'b' }, { id: 'a' }] as any);

      const res = await makeService().getMessages('c1', { before: 'cursor-msg', limit: 2 });

      expect(prisma.message.findFirst).toHaveBeenCalledWith({
        where: { id: 'cursor-msg', conversationId: 'c1' },
        select: { timestamp: true },
      });
      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { conversationId: 'c1', timestamp: { lt: ts } },
          take: 2,
        }),
      );
      expect(res.messages.map((m: any) => m.id)).toEqual(['a', 'b']); // reversed to chronological
      expect(res.hasMore).toBe(true); // returned count === requested limit
    });

    // It answered the newest page, as if there were no cursor: a client paging back got the latest messages again.
    it("a cursor that is not one of the chat's messages is a 400, and nothing is listed", async () => {
      vi.mocked(prisma.message.findFirst).mockResolvedValueOnce(null);
      await expect(makeService().getMessages('c1', { before: 'message-of-another-chat' })).rejects.toThrow(
        new BadRequestException('before must be the id of a message of this conversation'),
      );
      expect(prisma.message.findMany).not.toHaveBeenCalled();
    });
  });

  describe('read, mute, pin, clear and delete', () => {
    beforeEach(() => {
      vi.mocked(prisma.message.updateMany).mockReset();
      vi.mocked(prisma.message.deleteMany).mockReset();
      vi.mocked(prisma.conversation.delete).mockReset();
      vi.mocked(prisma.message.findMany).mockResolvedValue([]); // no stored media
    });
    const metadataWritten = () => {
      const { calls } = vi.mocked(prisma.conversation.update).mock;
      return (calls[calls.length - 1][0] as any).data.metadata;
    };

    it('reads a chat: no unread left, and each incoming message not read yet is read', async () => {
      expect(await makeService().markAsRead('c1')).toEqual({ success: true });
      expect(prisma.conversation.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { unreadCount: 0 } });
      expect(prisma.message.updateMany).toHaveBeenCalledWith({
        where: { conversationId: 'c1', direction: 'incoming', status: { not: 'read' } },
        data: { status: 'read' },
      });
    });

    it("mutes and pins a chat, and back, keeping the rest of its metadata", async () => {
      const service = makeService();
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ id: 'c1', metadata: { lid: '123@lid', isPinned: true } } as any);
      expect(await service.toggleMute('c1')).toEqual({ success: true, isMuted: true });
      expect(metadataWritten()).toEqual({ lid: '123@lid', isPinned: true, isMuted: true });
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ id: 'c1', metadata: { lid: '123@lid', isPinned: true } } as any);
      expect(await service.togglePin('c1')).toEqual({ success: true, isPinned: false });
      expect(metadataWritten()).toEqual({ lid: '123@lid', isPinned: false });
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ id: 'c1', metadata: null } as any);
      expect(await service.togglePin('c1')).toEqual({ success: true, isPinned: true });
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ id: 'c1', metadata: { isMuted: true } } as any);
      expect(await service.toggleMute('c1')).toEqual({ success: true, isMuted: false });
    });

    it("clears a chat's messages, with no unread and no last message left", async () => {
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ id: 'c1' } as any);
      expect(await makeService().clearMessages('c1')).toEqual({ success: true });
      expect(prisma.message.deleteMany).toHaveBeenCalledWith({ where: { conversationId: 'c1' } });
      expect(prisma.conversation.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { unreadCount: 0, lastMessageAt: null } });
    });

    it('a chat that is not there: 404, and nothing is changed', async () => {
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null);
      for (const call of [makeService().toggleMute('gone'), makeService().togglePin('gone'), makeService().clearMessages('gone')]) {
        await expect(call).rejects.toThrow(new NotFoundException('Conversation not found'));
      }
      expect(prisma.conversation.update).not.toHaveBeenCalled();
      expect(prisma.message.deleteMany).not.toHaveBeenCalled();
    });

    it('deleting or clearing a chat deletes the media its messages kept, after the messages', async () => {
      const remove = vi.spyOn(LocalInboundMediaStore.prototype, 'remove').mockResolvedValue();
      vi.mocked(prisma.message.findMany).mockResolvedValue([{ content: { mediaKey: 'inbound/p1/a.jpg' } }, { content: { mediaKey: 'inbound/p1/b.ogg' } }] as any);
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ id: 'c1' } as any);

      await makeService().delete('c1');
      await makeService().clearMessages('c1');

      expect(vi.mocked(prisma.message.findMany).mock.calls).toEqual([
        [{ where: { conversationId: 'c1', content: { path: ['mediaKey'], string_starts_with: 'inbound/' } }, select: { content: true } }],
        [{ where: { conversationId: 'c1', content: { path: ['mediaKey'], string_starts_with: 'inbound/' } }, select: { content: true } }],
      ]);
      expect(remove.mock.calls).toEqual([[['inbound/p1/a.jpg', 'inbound/p1/b.ogg']], [['inbound/p1/a.jpg', 'inbound/p1/b.ogg']]]);
      expect(remove.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(prisma.conversation.delete).mock.invocationCallOrder[0]);
      expect(remove.mock.invocationCallOrder[1]).toBeGreaterThan(vi.mocked(prisma.message.deleteMany).mock.invocationCallOrder[0]);
      remove.mockRestore();
    });

    // The messages go with the chat in the database (ON DELETE CASCADE): one statement, not two.
    it('deletes a chat in one statement', async () => {
      expect(await makeService().delete('c1')).toEqual({ success: true });
      expect(prisma.conversation.delete).toHaveBeenCalledWith({ where: { id: 'c1' } });
      expect(prisma.message.deleteMany).not.toHaveBeenCalled();
    });
  });

  // Message rows carry inline base64 media — one stored row has been seen at
  // 39 MB — so an unbounded page is a heap-exhaustion vector, not a slow query.
  // Fixing the conversation LIST left these two single-conversation endpoints
  // open: `?messageLimit=100000` reopened the same hole.
  // clampMessagePage itself is pinned in common/page-size.spec.ts.
  describe('message page clamping', () => {
    it('findOne caps the included messages', async () => {
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue({
        id: 'c1',
        messages: [],
        contact: null,
      } as any);

      await makeService().findOne('c1', 100000 as any);

      expect(prisma.conversation.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            messages: expect.objectContaining({ take: MAX_MESSAGE_PAGE }),
          }),
        }),
      );
    });

    it('getMessages caps its page', async () => {
      vi.mocked(prisma.message.findMany).mockResolvedValue([] as any);

      await makeService().getMessages('c1', { limit: 100000 });

      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: MAX_MESSAGE_PAGE }),
      );
    });

    // A capped page that came back full still has more, so hasMore compares with the page loaded, not with `limit`.
    it('getMessages says a full capped page has more', async () => {
      vi.mocked(prisma.message.findMany).mockResolvedValue(
        Array.from({ length: MAX_MESSAGE_PAGE }, (_, i) => ({ id: `m${i}` })) as any,
      );

      const res = await makeService().getMessages('c1', { limit: 100000 });

      expect(res.hasMore).toBe(true);
    });
  });
});

describe('ConversationsService: the team inbox', () => {
  const ROW = { id: 'c1', profileId: 'p1', status: 'open', snoozedUntil: null, assignedUserId: null, assignedUser: null, name: 'Budi', jid: '628123@s.whatsapp.net', contact: null };
  let realtime: { emitConversationUpdate: ReturnType<typeof vi.fn> };
  let notifications: { create: ReturnType<typeof vi.fn> };
  let svc: ConversationsService;

  beforeEach(() => {
    for (const fn of [prisma.conversation.findUnique, prisma.conversation.update, prisma.conversation.updateMany, prisma.conversation.findMany,
      prisma.conversation.count, prisma.profile.findUnique, prisma.user.findFirst, prisma.message.findFirst, prisma.contact.findMany]) vi.mocked(fn as any).mockReset();
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(ROW as any);
    vi.mocked(prisma.conversation.update).mockImplementation((({ data }: any) => Promise.resolve({ ...ROW, name: undefined, jid: undefined, contact: undefined, ...data })) as any);
    realtime = { emitConversationUpdate: vi.fn() };
    notifications = { create: vi.fn().mockResolvedValue({}) };
    svc = makeService(undefined, realtime, notifications);
  });

  const written = () => vi.mocked(prisma.conversation.update).mock.calls[0][0].data;

  it('resolves a chat and tells the profile', async () => {
    const out = await svc.update('c1', { status: 'resolved' }, 'u1');
    expect(written()).toEqual({ status: 'resolved' });
    expect(out.status).toBe('resolved');
    expect(realtime.emitConversationUpdate).toHaveBeenCalledWith('p1', expect.objectContaining({ id: 'c1', status: 'resolved' }));
  });

  it('snoozes until a time in the future, and refuses one without it or in the past', async () => {
    const until = new Date(Date.now() + 3600_000).toISOString();
    await svc.update('c1', { status: 'snoozed', snoozedUntil: until });
    expect(written()).toEqual({ status: 'snoozed', snoozedUntil: new Date(until) });
    await expect(svc.update('c1', { status: 'snoozed' })).rejects.toThrow('snoozedUntil in the future');
    await expect(svc.update('c1', { status: 'snoozed', snoozedUntil: '2020-01-01T00:00:00Z' })).rejects.toThrow('snoozedUntil in the future');
    await expect(svc.update('c1', { status: 'pending', snoozedUntil: until })).rejects.toThrow('snoozedUntil goes with status snoozed');
  });

  it('clears the snooze when the chat gets any other status', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ ...ROW, status: 'snoozed', snoozedUntil: new Date(Date.now() + 60_000) } as any);
    await svc.update('c1', { status: 'open' });
    expect(written()).toEqual({ status: 'open', snoozedUntil: null });
  });

  it('assigns an agent of the organization and notifies them', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ workspace: { organizationId: 'o1' } } as any);
    vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'u2' } as any);
    await svc.update('c1', { assignedUserId: 'u2' }, 'u1');
    expect(vi.mocked(prisma.user.findFirst).mock.calls[0][0]).toMatchObject({ where: { id: 'u2', organizationId: 'o1', isActive: true, role: { in: ['owner', 'admin', 'member'] } } });
    expect(written()).toEqual({ assignedUserId: 'u2' });
    expect(notifications.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u2', type: 'assignment', body: 'Budi', metadata: { profileId: 'p1', conversationId: 'c1' } }));
  });

  it('does not notify an agent who takes the chat themselves', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ workspace: { organizationId: 'o1' } } as any);
    vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'u1' } as any);
    await svc.update('c1', { assignedUserId: 'u1' }, 'u1');
    expect(written()).toEqual({ assignedUserId: 'u1' });
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('refuses an assignee who is not an agent of the organization (a viewer, someone else\'s)', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ workspace: { organizationId: 'o1' } } as any);
    vi.mocked(prisma.user.findFirst).mockResolvedValue(null);
    await expect(svc.update('c1', { assignedUserId: 'u9' })).rejects.toThrow('assignedUserId must be an active owner, admin or member');
    expect(prisma.conversation.update).not.toHaveBeenCalled();
  });

  it('unassigns with null', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ ...ROW, assignedUserId: 'u2' } as any);
    await svc.update('c1', { assignedUserId: null });
    expect(written()).toEqual({ assignedUserId: null });
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('writes nothing and tells no one when nothing differs', async () => {
    const out = await svc.update('c1', { status: 'open', assignedUserId: null });
    expect(prisma.conversation.update).not.toHaveBeenCalled();
    expect(realtime.emitConversationUpdate).not.toHaveBeenCalled();
    expect(out).toEqual({ id: 'c1', profileId: 'p1', status: 'open', snoozedUntil: null, assignedUserId: null, assignedUser: null });
  });

  it('answers 404 for an unknown conversation', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null);
    await expect(svc.update('nope', { status: 'resolved' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lists by status and assignee', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([]);
    vi.mocked(prisma.conversation.count).mockResolvedValue(0);
    const whereOf = (i: number) => vi.mocked(prisma.conversation.findMany).mock.calls[i][0]!.where;
    await svc.findAll('p1', { status: 'pending', assignee: 'me', userId: 'u1' });
    expect(whereOf(0)).toEqual({ profileId: 'p1', status: 'pending', assignedUserId: 'u1' });
    await svc.findAll('p1', { assignee: 'unassigned' });
    expect(whereOf(1)).toEqual({ profileId: 'p1', assignedUserId: null });
    await svc.findAll('p1', { assignee: 'u7' });
    expect(whereOf(2)).toEqual({ profileId: 'p1', assignedUserId: 'u7' });
    await expect(svc.findAll('p1', { status: 'closed' })).rejects.toThrow('status must be one of');
    await expect(svc.findAll('p1', { assignee: 'me' })).rejects.toThrow('assignee=me');
  });

  it('opens the snoozed chats whose time has come, keeping a change made in between, and tells their profiles', async () => {
    const now = new Date('2026-12-12T08:00:00Z');
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([{ id: 'c1' }, { id: 'c2' }] as any)
      .mockResolvedValueOnce([{ ...ROW, status: 'open' }] as any); // c2 was snoozed again by an agent in between
    expect(await svc.openDueSnoozed(now)).toBe(1);
    expect(prisma.conversation.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['c1', 'c2'] }, status: 'snoozed', snoozedUntil: { lte: now } },
      data: { status: 'open', snoozedUntil: null },
    });
    expect(realtime.emitConversationUpdate).toHaveBeenCalledTimes(1);
    expect(realtime.emitConversationUpdate).toHaveBeenCalledWith('p1', expect.objectContaining({ id: 'c1', status: 'open' }));
  });

  it('logs a failed snooze run instead of throwing it', async () => {
    const error = vi.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
    vi.mocked(prisma.conversation.findMany).mockRejectedValue(new Error('db down'));
    await expect(svc.wakeSnoozed()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });

  it('does nothing when no snooze is due', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([]);
    expect(await svc.openDueSnoozed(new Date())).toBe(0);
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
  });
});
