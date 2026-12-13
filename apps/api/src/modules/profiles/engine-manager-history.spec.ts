// The history sync a profile runs after it connects (HISTORY_SYNC_ON_CONNECT): it stores the recent chats and the
// messages the live stream did not see, in the conversation of the number they belong to, and with
// WEBHOOK_BACKFILL_ON_RECONNECT replays the incoming ones to the webhooks. Nothing else runs for them.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@multiwa/database', () => ({
  prisma: {
    profile: { findUnique: vi.fn() },
    conversation: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    message: { findFirst: vi.fn(), create: vi.fn() },
  },
}));

import { prisma } from '@multiwa/database';
import { EngineManagerService } from './engine-manager.service';

const P = '1eb28399-5fe1-40ed-bd0a-39a4b8ad4858';
const db = prisma as any;
const HOUR = 3_600_000;
const sec = (ms: number) => Math.floor(ms / 1000); // whatsapp-web.js timestamps are in seconds

function withChats(chats: unknown[], extra: Record<string, unknown> = {}) {
  const bus = { emit: vi.fn() };
  const svc = new EngineManagerService({} as any, {} as any, bus as any);
  vi.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
  const warn = vi.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
  const engine = { getRecentChats: vi.fn().mockResolvedValue(chats), ...extra };
  (svc as any).engines = new Map([[P, { engine, profileId: P, status: 'connected' }]]);
  return { svc, bus, engine, warn, sync: () => (svc as any).syncRecentHistory(P) as Promise<void> };
}

const created = () => db.message.create.mock.calls.map(([{ data }]: any) => data);

beforeEach(() => {
  vi.clearAllMocks();
  db.profile.findUnique.mockResolvedValue({ phoneNumber: '+62 811-0000-000' });
  db.conversation.findFirst.mockResolvedValue(null);
  db.conversation.create.mockImplementation(async ({ data }: any) => ({ id: `conv-${data.jid}`, ...data }));
  db.conversation.update.mockResolvedValue({});
  db.message.findFirst.mockResolvedValue(null);
  let n = 0;
  db.message.create.mockImplementation(async ({ data }: any) => ({ id: `db-${++n}`, ...data }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('syncRecentHistory', () => {
  it('stores the messages it has not seen in a new chat, without the system ones or those already stored', async () => {
    const t = Date.UTC(2026, 11, 10, 3, 0, 0);
    const { sync } = withChats([
      {
        jid: '6281234567890@c.us',
        name: 'Ani',
        messages: [
          { id: 'false_6281234567890@c.us_A', body: 'hi', type: 'chat', timestamp: sec(t) },
          { id: 'false_6281234567890@c.us_B', type: 'e2e_notification', timestamp: sec(t) },
          { id: 'false_6281234567890@c.us_C', body: 'again', type: 'chat', timestamp: sec(t + 60_000) },
          { id: '', body: 'no id', type: 'chat', timestamp: sec(t) },
        ],
      },
    ]);
    db.message.findFirst.mockImplementation(async ({ where }: any) => (where.messageId.endsWith('_C') ? { id: 'stored' } : null));

    await sync();

    expect(db.conversation.create).toHaveBeenCalledWith({
      data: { profileId: P, jid: '6281234567890@s.whatsapp.net', name: 'Ani', type: 'user' },
    });
    expect(created()).toEqual([
      {
        profileId: P,
        conversationId: 'conv-6281234567890@s.whatsapp.net',
        messageId: 'false_6281234567890@c.us_A',
        direction: 'incoming',
        senderJid: '6281234567890@s.whatsapp.net',
        type: 'text',
        content: { text: 'hi' },
        status: 'received',
        timestamp: new Date(t),
      },
    ]);
    expect(db.conversation.update).toHaveBeenCalledWith({
      where: { id: 'conv-6281234567890@s.whatsapp.net' },
      data: { lastMessageAt: new Date(t) },
    });
  });

  it('a message sent from the phone is outgoing, from the profile number; a group message is its author', async () => {
    const { sync } = withChats([
      {
        jid: '120363000000000000@g.us',
        name: 'Team',
        isGroup: true,
        messages: [
          { id: 'g1', fromMe: false, author: '6282222222222@c.us', body: 'from a member', type: 'chat', timestamp: sec(Date.now()) },
          { id: 'g2', fromMe: true, body: 'from the phone', type: 'chat', timestamp: sec(Date.now()) },
          { id: 'g3', fromMe: false, author: '6282222222222@c.us', type: 'image', hasMedia: true, timestamp: sec(Date.now()) },
        ],
      },
    ]);
    await sync();
    expect(db.conversation.create.mock.calls[0][0].data).toMatchObject({ jid: '120363000000000000@g.us', type: 'group' });
    expect(created().map((m: any) => [m.messageId, m.direction, m.senderJid, m.status, m.type, m.content])).toEqual([
      ['g1', 'incoming', '6282222222222@c.us', 'received', 'text', { text: 'from a member' }],
      ['g2', 'outgoing', '628110000000@s.whatsapp.net', 'sent', 'text', { text: 'from the phone' }],
      ['g3', 'incoming', '6282222222222@c.us', 'received', 'image', { hasMedia: true }],
    ]);
  });

  it('stores a chat that comes under a hidden @lid in the conversation of the number it resolves to', async () => {
    const resolveIdentity = vi.fn().mockResolvedValue({ phoneJid: '6283333333333@s.whatsapp.net' });
    const { sync } = withChats([{ jid: '99887766@lid', name: 'Budi', messages: [{ id: 'm1', body: 'x', type: 'chat', timestamp: sec(Date.now()) }] }], { resolveIdentity });
    db.conversation.findFirst.mockResolvedValue({ id: 'conv-budi' });
    await sync();
    expect(resolveIdentity).toHaveBeenCalledWith('99887766@lid');
    expect(db.conversation.findFirst).toHaveBeenCalledWith({ where: { profileId: P, jid: '6283333333333@s.whatsapp.net' } });
    expect(db.conversation.create).not.toHaveBeenCalled();
    expect(created()[0]).toMatchObject({ conversationId: 'conv-budi', senderJid: '6283333333333@s.whatsapp.net' });
  });

  it('skips a chat it cannot store and goes on with the next', async () => {
    const { sync, warn } = withChats([
      { jid: '6281111111111@c.us', messages: [{ id: 'a', body: 'x', type: 'chat', timestamp: sec(Date.now()) }] },
      { jid: '6282222222222@c.us', messages: [{ id: 'b', body: 'y', type: 'chat', timestamp: sec(Date.now()) }] },
    ]);
    db.conversation.findFirst.mockRejectedValueOnce(new Error('deadlock detected'));
    await sync();
    expect(created().map((m: any) => m.messageId)).toEqual(['b']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('deadlock detected'));
  });

  it('leaves a message saved meanwhile by its message event, and goes on with the rest of the chat', async () => {
    vi.stubEnv('WEBHOOK_BACKFILL_ON_RECONNECT', 'true');
    const now = Date.now();
    const { sync, bus, warn } = withChats([
      {
        jid: '6281234567890@c.us',
        messages: [
          { id: 'raced', body: 'first', type: 'chat', timestamp: sec(now - HOUR) },
          { id: 'next', body: 'second', type: 'chat', timestamp: sec(now - HOUR) },
        ],
      },
    ]);
    // A message is stored once per profile: the database refuses the copy of one saved after the lookup.
    db.message.create.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    await sync();
    expect(created().map((m: any) => m.messageId)).toEqual(['raced', 'next']);
    expect(warn).not.toHaveBeenCalled();
    // The raced one reached the webhooks with its message event; only the other is replayed.
    const replayed = bus.emit.mock.calls.filter(([event]) => event === 'message.received').map(([, payload]) => (payload as any).body);
    expect(replayed).toEqual(['second']);
  });

  it('with WEBHOOK_BACKFILL_ON_RECONNECT, replays the incoming messages it stored within the window to the webhooks, oldest first', async () => {
    vi.stubEnv('WEBHOOK_BACKFILL_ON_RECONNECT', 'true');
    vi.stubEnv('WEBHOOK_BACKFILL_WINDOW_HOURS', '24');
    const now = Date.now();
    const { sync, bus } = withChats([
      {
        jid: '6281234567890@c.us',
        messages: [
          { id: 'newer', body: 'second', type: 'chat', timestamp: sec(now - 1 * HOUR) },
          { id: 'older', body: 'first', type: 'chat', timestamp: sec(now - 2 * HOUR) },
          { id: 'mine', fromMe: true, body: 'reply', type: 'chat', timestamp: sec(now - 1 * HOUR) },
          { id: 'stale', body: 'too old', type: 'chat', timestamp: sec(now - 30 * HOUR) },
        ],
      },
    ]);
    await sync();
    const replayed = bus.emit.mock.calls.filter(([event]) => event === 'message.received').map(([, payload]) => payload);
    expect(replayed.map((p: any) => [p.body, p.backfilled, p.from])).toEqual([
      ['first', true, '6281234567890@s.whatsapp.net'],
      ['second', true, '6281234567890@s.whatsapp.net'],
    ]);
    expect(replayed[0]).toMatchObject({ profileId: P, type: 'text', hasMedia: false, conversationId: 'conv-6281234567890@s.whatsapp.net' });
  });

  it('replays nothing without WEBHOOK_BACKFILL_ON_RECONNECT', async () => {
    const { sync, bus } = withChats([{ jid: '6281234567890@c.us', messages: [{ id: 'a', body: 'x', type: 'chat', timestamp: sec(Date.now()) }] }]);
    await sync();
    expect(created()).toHaveLength(1);
    expect(bus.emit).not.toHaveBeenCalled();
  });

  it('runs once at a time for a profile, and not for an engine that cannot list its chats', async () => {
    let release!: (chats: unknown[]) => void;
    const { svc, engine, sync } = withChats([]);
    engine.getRecentChats.mockReturnValue(new Promise((r) => { release = r; }));
    const first = sync();
    await vi.waitFor(() => expect(engine.getRecentChats).toHaveBeenCalledTimes(1));
    await sync(); // while the first runs
    release([]);
    await first;
    expect(engine.getRecentChats).toHaveBeenCalledTimes(1);

    (svc as any).engines = new Map([[P, { engine: {}, profileId: P, status: 'connected' }]]);
    await expect(sync()).resolves.toBeUndefined();
  });
});
