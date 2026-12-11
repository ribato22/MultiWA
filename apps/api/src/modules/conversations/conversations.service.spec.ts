// ConversationsService Unit Tests — the pure listing/filtering/pagination and
// mapping/normalization logic, plus not-found handling. Prisma is mocked (no DB)
// and GroupsService is stubbed so the WhatsApp engine chain never loads on Node.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    workspace: { findMany: vi.fn() },
    profile: { findMany: vi.fn() },
    conversation: {
      aggregate: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    contact: { findMany: vi.fn() },
    message: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
  },
}));

// GroupsService drags in the engine adapters (puppeteer/native) through its
// EngineManager dependency; replace the module with a light class stub so the
// service file loads in isolation.
vi.mock('../groups/groups.service', () => ({ GroupsService: class {} }));

import { prisma } from '@multiwa/database';
import { ConversationsService } from './conversations.service';
import { MAX_MESSAGE_PAGE } from '../../common/page-size';

function makeService(groupsStub: any = { getById: vi.fn() }): ConversationsService {
  return new ConversationsService(groupsStub);
}

describe('ConversationsService', () => {
  beforeEach(() => {
    vi.mocked(prisma.workspace.findMany).mockReset();
    vi.mocked(prisma.profile.findMany).mockReset();
    vi.mocked(prisma.conversation.aggregate).mockReset();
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
    it('returns 0 and never aggregates when the org has no workspaces', async () => {
      vi.mocked(prisma.workspace.findMany).mockResolvedValueOnce([] as any);

      const total = await makeService().getOrgUnreadCount('org-1');

      expect(total).toBe(0);
      expect(prisma.profile.findMany).not.toHaveBeenCalled();
      expect(prisma.conversation.aggregate).not.toHaveBeenCalled();
    });

    it('sums unreadCount over ONLY the org profiles (scoped `in` filter)', async () => {
      vi.mocked(prisma.workspace.findMany).mockResolvedValueOnce([{ id: 'w1' }, { id: 'w2' }] as any);
      vi.mocked(prisma.profile.findMany).mockResolvedValueOnce([{ id: 'p1' }, { id: 'p2' }] as any);
      vi.mocked(prisma.conversation.aggregate).mockResolvedValueOnce({ _sum: { unreadCount: 42 } } as any);

      const total = await makeService().getOrgUnreadCount('org-1');

      expect(total).toBe(42);
      expect(prisma.profile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { workspaceId: { in: ['w1', 'w2'] } } }),
      );
      expect(prisma.conversation.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({ where: { profileId: { in: ['p1', 'p2'] } } }),
      );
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
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([{ phone: '628111', name: 'Alice' }] as any);

      const { conversations } = await makeService().findAll('prof-1', {});
      const row = conversations[0] as any;

      expect(prisma.contact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { profileId: 'prof-1', phone: { in: ['628111'] } } }),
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
      vi.mocked(prisma.message.findUnique).mockResolvedValueOnce({ timestamp: ts } as any);
      vi.mocked(prisma.message.findMany).mockResolvedValueOnce([{ id: 'b' }, { id: 'a' }] as any);

      const res = await makeService().getMessages('c1', { before: 'cursor-msg', limit: 2 });

      expect(prisma.message.findUnique).toHaveBeenCalledWith({
        where: { id: 'cursor-msg' },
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
