// MessagesService Unit Tests — the core send path's input handling: poll
// validation, reaction/reply target lookup, and per-type payload construction.
// Prisma is mocked and the private queueMessage is stubbed for the delegation
// cases, so these run without a database.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NotFoundException, BadRequestException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    message: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    profile: { findUnique: vi.fn() },
    conversation: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    scheduledMessage: { create: vi.fn(), findMany: vi.fn() },
  },
}));

import { Readable } from 'stream';
import { prisma } from '@multiwa/database';
import { LocalInboundMediaStore } from '@multiwa/engine-runtime';
import { MessagesService } from './messages.service';

function makeService(): MessagesService {
  // The constructor only stores its deps; none are touched on the paths tested
  // below, so empty stubs are sufficient.
  return new MessagesService(
    {} as any, // engineManager
    {} as any, // sendGate
    {} as any, // eventEmitter
    {} as any, // outboundQueue
    {} as any, // engineCommands
    {} as any, // realtime
  );
}

describe('MessagesService', () => {
  let service: MessagesService;

  beforeEach(() => {
    vi.mocked(prisma.message.findUnique).mockReset();
    vi.mocked(prisma.message.findFirst).mockReset();
    service = makeService();
  });

  describe('sendPoll validation', () => {
    it('rejects fewer than 2 options', async () => {
      await expect(
        service.sendPoll({ profileId: 'p', to: '628', question: 'Q', options: ['only'] } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects more than 12 options', async () => {
      const options = Array.from({ length: 13 }, (_, i) => `opt${i}`);
      await expect(
        service.sendPoll({ profileId: 'p', to: '628', question: 'Q', options } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('accepts 2..12 options and delegates a poll payload', async () => {
      const spy = vi.fn().mockResolvedValue({ status: 'queued' });
      (service as any).queueMessage = spy;
      await service.sendPoll({
        profileId: 'p',
        to: '628',
        question: 'Q',
        options: ['a', 'b'],
        allowMultipleAnswers: true,
      } as any);
      expect(spy).toHaveBeenCalledWith(
        'p',
        '628',
        'poll',
        expect.objectContaining({ question: 'Q', options: ['a', 'b'], allowMultipleAnswers: true }),
        undefined,
        undefined,
      );
    });
  });

  describe('a local number', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('goes to the number with DEFAULT_COUNTRY_CODE in place of its 0, 62 when unset', async () => {
      const engine = { sendPresenceUpdate: vi.fn() };
      const svc = new MessagesService({ getEngine: () => engine } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
      expect(await svc.sendTyping('p', '0812-3456-7890')).toMatchObject({ to: '6281234567890@s.whatsapp.net' });
      vi.stubEnv('DEFAULT_COUNTRY_CODE', '60');
      expect(await svc.sendTyping('p', '012-345 6789')).toMatchObject({ to: '60123456789@s.whatsapp.net' });
      expect(engine.sendPresenceUpdate).toHaveBeenLastCalledWith('60123456789@s.whatsapp.net', 'composing');
    });
  });

  describe('reaction / reply target lookup', () => {
    it('sendReaction throws NotFound when the target message is missing', async () => {
      vi.mocked(prisma.message.findFirst).mockResolvedValueOnce(null);
      await expect(
        service.sendReaction({ profileId: 'p', messageId: 'missing', emoji: '👍' } as any),
      ).rejects.toThrow(NotFoundException);
    });

    it('sendReply throws NotFound when the quoted message is missing', async () => {
      vi.mocked(prisma.message.findFirst).mockResolvedValueOnce(null);
      await expect(
        service.sendReply({ profileId: 'p', quotedMessageId: 'missing', text: 'hi' } as any),
      ).rejects.toThrow(NotFoundException);
    });

    // The engine finds the message to quote by its WhatsApp id: MultiWA's id quoted nothing, and the reply went out bare.
    const QUOTED = { id: 'm-1', profileId: 'p', messageId: 'false_628111000111@c.us_3EB0ABC', conversation: { jid: '628111000111@s.whatsapp.net' } };

    it("sendReply quotes the message by its WhatsApp id, in the message's chat", async () => {
      vi.mocked(prisma.message.findFirst).mockResolvedValueOnce(QUOTED as any);
      const spy = vi.fn().mockResolvedValue({ status: 'queued' });
      (service as any).queueMessage = spy;
      await service.sendReply({ profileId: 'p', quotedMessageId: 'm-1', text: 'hi' } as any);
      expect(spy).toHaveBeenCalledWith('p', '628111000111@s.whatsapp.net', 'text', { text: 'hi' }, 'false_628111000111@c.us_3EB0ABC', undefined);
    });

    it("a reaction or a reply looks for the message in the sending profile's chats only", async () => {
      (service as any).queueMessage = vi.fn().mockResolvedValue({ status: 'queued' });
      vi.mocked(prisma.message.findFirst).mockResolvedValue(QUOTED as any);
      await service.sendReaction({ profileId: 'p', messageId: 'm-1', emoji: '👍' } as any);
      await service.sendReply({ profileId: 'p', quotedMessageId: 'm-1', text: 'hi' } as any);
      for (const [args] of vi.mocked(prisma.message.findFirst).mock.calls) expect(args).toMatchObject({ where: { id: 'm-1', profileId: 'p' } });
      expect(prisma.message.findFirst).toHaveBeenCalledTimes(2);
    });
  });

  describe('send-method payload construction (delegates to queueMessage)', () => {
    let spy: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      spy = vi.fn().mockResolvedValue({ status: 'queued' });
      (service as any).queueMessage = spy;
    });

    it('sendText builds a text payload (with an undefined quote by default), and passes on how long it may wait', async () => {
      await service.sendText({ profileId: 'p', to: '628', text: 'hello' } as any);
      expect(spy).toHaveBeenCalledWith('p', '628', 'text', { text: 'hello' }, undefined, undefined);
      await service.sendText({ profileId: 'p', to: '628', text: 'hello' } as any, { maxWaitMs: 5000 });
      expect(spy).toHaveBeenLastCalledWith('p', '628', 'text', { text: 'hello' }, undefined, { maxWaitMs: 5000 });
    });

    it('sendImage defaults the mimetype to image/jpeg', async () => {
      await service.sendImage({ profileId: 'p', to: '628', url: 'http://x/y.jpg' } as any);
      expect(spy).toHaveBeenCalledWith(
        'p',
        '628',
        'image',
        expect.objectContaining({ url: 'http://x/y.jpg', mimetype: 'image/jpeg' }),
        undefined,
        undefined,
      );
    });

    it('sendAudio marks it a non-ptt audio/mpeg by default', async () => {
      await service.sendAudio({ profileId: 'p', to: '628', url: 'http://x/a.mp3' } as any);
      expect(spy).toHaveBeenCalledWith(
        'p',
        '628',
        'audio',
        expect.objectContaining({ ptt: false, mimetype: 'audio/mpeg' }),
        undefined,
        undefined,
      );
    });
  });

  // ?limit=1000000 would load a whole table into one answer, and a message row can hold its media inline: a page is at
  // most 500 rows, and a full one says there is more, whatever limit was asked for.
  describe('message lists', () => {
    it('load at most 500 rows, and a full page has more', async () => {
      const findMany = vi.mocked(prisma.message.findMany).mockReset().mockResolvedValue(Array.from({ length: 500 }, (_, i) => ({ id: `m${i}` })) as any);
      await service.findByProfile('p', { limit: 1_000_000 });
      expect(findMany.mock.calls[0][0]).toMatchObject({ take: 500 });
      expect((await service.findByConversation('c', { limit: 1_000_000 })).hasMore).toBe(true);
      expect(findMany.mock.calls[1][0]).toMatchObject({ take: 500 });
    });
  });
});

const db = vi.mocked(prisma, true);
const failure = (call: Promise<unknown>) =>
  call.then(
    () => 'no failure',
    (e: { getStatus(): number; message: string }) => [e.getStatus(), e.message],
  );

describe('MessagesService: the other sends', () => {
  let service: MessagesService;
  let queued: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    service = makeService();
    queued = vi.fn().mockResolvedValue({ status: 'queued' });
    (service as any).queueMessage = queued;
  });

  it('a video, a document and a location carry what was sent, a media type when none was', async () => {
    await service.sendVideo({ profileId: 'p', to: '628', url: 'https://example.com/v.mp4', caption: 'c' } as any);
    await service.sendDocument({ profileId: 'p', to: '628', base64: 'QUJD', filename: 'a.pdf' } as any);
    await service.sendDocument({ profileId: 'p', to: '628', url: 'https://example.com/a.pdf', mimetype: 'application/pdf' } as any);
    await service.sendLocation({ profileId: 'p', to: '628', latitude: 1.1, longitude: 104, name: 'Office', address: 'Street 1' } as any);
    expect(queued.mock.calls.map((call) => call.slice(0, 4))).toEqual([
      ['p', '628', 'video', { url: 'https://example.com/v.mp4', base64: undefined, caption: 'c', mimetype: 'video/mp4' }],
      ['p', '628', 'document', { url: undefined, base64: 'QUJD', filename: 'a.pdf', caption: undefined, mimetype: 'application/octet-stream' }],
      ['p', '628', 'document', expect.objectContaining({ mimetype: 'application/pdf' })],
      ['p', '628', 'location', { latitude: 1.1, longitude: 104, name: 'Office', address: 'Street 1' }],
    ]);
  });

  it('a contact goes as a vCard, with its number as the WhatsApp id', async () => {
    await service.sendContact({ profileId: 'p', to: '628', contacts: [{ name: 'Ana', phone: '+62 812-3456', email: 'ana@example.com' }] } as any);
    await service.sendContact({ profileId: 'p', to: '628', contacts: [{ name: 'Budi', phone: '62811' }] } as any);
    expect(queued.mock.calls[0][3]).toEqual({
      contacts: [
        {
          displayName: 'Ana',
          vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Ana\nTEL;type=CELL;type=VOICE;waid=628123456:+62 812-3456\nEMAIL:ana@example.com\nEND:VCARD',
        },
      ],
      name: 'Ana',
      phone: '+62 812-3456',
    });
    expect(queued.mock.calls[1][3].contacts[0].vcard).toBe('BEGIN:VCARD\nVERSION:3.0\nFN:Budi\nTEL;type=CELL;type=VOICE;waid=62811:62811\nEND:VCARD');
  });

  it('a voice note is sent as one when asked', async () => {
    await service.sendAudio({ profileId: 'p', to: '628', base64: 'QUJD', mimetype: 'audio/ogg', ptt: true } as any);
    expect(queued).toHaveBeenCalledWith('p', '628', 'audio', { url: undefined, base64: 'QUJD', mimetype: 'audio/ogg', ptt: true }, undefined, undefined);
  });
});

describe('MessagesService: scheduling', () => {
  const service = makeService();
  const future = () => new Date(Date.now() + 3_600_000).toISOString();
  beforeEach(() => {
    db.profile.findUnique.mockReset().mockResolvedValue({ id: 'p' } as never);
    db.scheduledMessage.create.mockReset().mockImplementation((({ data }: { data: object }) => Promise.resolve({ id: 's1', ...data })) as never);
    db.scheduledMessage.findMany.mockReset().mockResolvedValue([] as never);
  });

  // new Date('not a date') is never in the past, so it was stored, and Prisma failed the row: a 500.
  it('a scheduledAt that is not a date is a 400, and nothing is stored', async () => {
    for (const bad of ['next week', '1765700000000', '2026-12-14T25:00:00Z']) {
      expect(await failure(service.scheduleMessage('p', '628', 'text', 'hi', bad))).toEqual([
        400,
        'scheduledAt must be a date, such as 2026-12-01 or 2026-12-01T09:00:00Z',
      ]);
    }
    expect(db.scheduledMessage.create).not.toHaveBeenCalled();
  });

  it('a time that has come is a 400', async () => {
    expect(await failure(service.scheduleMessage('p', '628', 'text', 'hi', '2020-01-01T00:00:00Z'))).toEqual([400, 'scheduledAt must be in the future']);
    expect(await failure(service.scheduleMessage('p', '628', 'text', 'hi', ''))).toEqual([400, 'scheduledAt must be in the future']);
    expect(db.scheduledMessage.create).not.toHaveBeenCalled();
  });

  it('stores the message for its time', async () => {
    const at = future();
    const row = await service.scheduleMessage('p', '628', 'text', { text: 'hi' }, at);
    expect(db.scheduledMessage.create).toHaveBeenCalledWith({ data: { profileId: 'p', to: '628', type: 'text', content: { text: 'hi' }, scheduledAt: new Date(at) } });
    expect(row).toMatchObject({ id: 's1', scheduledAt: new Date(at) });
  });

  it('a profile that does not exist is a 404', async () => {
    db.profile.findUnique.mockResolvedValueOnce(null as never);
    expect(await failure(service.scheduleMessage('gone', '628', 'text', 'hi', future()))).toEqual([404, 'Profile not found']);
  });

  // It was stored as it came: a text's object went out as one, and media with nothing to send failed at its time.
  it('content the cron cannot send for its type is a 400, and nothing is stored', async () => {
    const refused: Array<[string, unknown, string]> = [
      ['text', { caption: 'hi' }, 'content must be the text, or { "text": "..." }'],
      ['text', { text: '' }, 'content must be the text, or { "text": "..." }'],
      ['text', 42, 'content must be the text, or { "text": "..." }'],
      ['image', 'https://example.com/a.jpg', 'image content needs its "url" or "base64"'],
      ['image', { url: '', base64: '' }, 'image content needs its "url" or "base64"'],
      ['document', { caption: 'The list', filename: 'list.pdf' }, 'document content needs its "url" or "base64"'],
    ];
    for (const [type, content, message] of refused) {
      expect(await failure(service.scheduleMessage('p', '628', type, content, future()))).toEqual([400, message]);
    }
    expect(db.scheduledMessage.create).not.toHaveBeenCalled();
    await service.scheduleMessage('p', '628', 'text', 'hi', future());
    await service.scheduleMessage('p', '628', 'text', { text: ' ' }, future()); // spaces are text, as in a send's own
    await service.scheduleMessage('p', '628', 'video', { url: 'https://example.com/a.mp4', caption: 'Look' }, future());
    await service.scheduleMessage('p', '628', 'audio', { base64: 'T2dnUw==', mimetype: 'audio/ogg' }, future());
    expect(db.scheduledMessage.create).toHaveBeenCalledTimes(4);
  });

  it("lists a profile's scheduled messages, soonest first, of one status when asked", async () => {
    await service.getScheduledMessages('p');
    await service.getScheduledMessages('p', 'pending');
    expect(db.scheduledMessage.findMany.mock.calls).toEqual([
      [{ where: { profileId: 'p' }, orderBy: { scheduledAt: 'asc' } }],
      [{ where: { profileId: 'p', status: 'pending' }, orderBy: { scheduledAt: 'asc' } }],
    ]);
  });
});

describe('MessagesService: reading and deleting', () => {
  const service = makeService();
  beforeEach(() => {
    db.message.findMany.mockReset().mockResolvedValue([] as never);
    db.message.findUnique.mockReset();
    db.message.delete.mockReset().mockResolvedValue({} as never);
  });

  // Prisma fails a query on a negative or fractional skip, and Nest answered a 500.
  it("lists a profile's messages, newest first, of one type and direction, from a whole offset", async () => {
    await service.findByProfile('p', { type: 'image', direction: 'incoming', offset: 20, limit: 10 });
    await service.findByProfile('p', { offset: -5 });
    await service.findByProfile('p', { offset: 2.5 });
    expect(db.message.findMany.mock.calls.map(([args]) => args)).toEqual([
      { where: { profileId: 'p', type: 'image', direction: 'incoming' }, orderBy: { timestamp: 'desc' }, take: 10, skip: 20, include: { conversation: true } },
      { where: { profileId: 'p' }, orderBy: { timestamp: 'desc' }, take: 50, skip: 0, include: { conversation: true } },
      expect.objectContaining({ skip: 2 }),
    ]);
  });

  it("lists a chat's messages oldest first, before a message when asked, and says when there are more", async () => {
    db.message.findUnique.mockResolvedValueOnce({ timestamp: new Date('2026-12-01T00:00:00Z') } as never).mockResolvedValueOnce(null as never);
    db.message.findMany.mockResolvedValueOnce([{ id: 'm2' }, { id: 'm1' }] as never);
    expect(await service.findByConversation('c', { limit: 2, before: 'm3' })).toEqual({ messages: [{ id: 'm1' }, { id: 'm2' }], hasMore: true });
    expect(db.message.findMany.mock.calls[0][0]).toEqual({ where: { conversationId: 'c', timestamp: { lt: new Date('2026-12-01T00:00:00Z') } }, orderBy: { timestamp: 'desc' }, take: 2 });
    // A `before` that names no message is no filter.
    expect(await service.findByConversation('c', { limit: 2, before: 'gone' })).toEqual({ messages: [], hasMore: false });
    expect(db.message.findMany.mock.calls[1][0]).toMatchObject({ where: { conversationId: 'c' } });
    expect(db.message.findMany.mock.calls[1][0]).not.toHaveProperty('where.timestamp');
  });

  it('a message that does not exist is a 404, to read and to delete, and nothing is deleted', async () => {
    db.message.findUnique.mockResolvedValue(null as never);
    expect(await failure(service.findOne('gone'))).toEqual([404, 'Message not found']);
    expect(await failure(service.delete('gone'))).toEqual([404, 'Message not found']);
    expect(db.message.delete).not.toHaveBeenCalled();
  });

  it('reads a message with its chat, and deletes it from the database', async () => {
    db.message.findUnique.mockResolvedValue({ id: 'm1', conversation: { id: 'c' } } as never);
    expect(await service.findOne('m1')).toEqual({ id: 'm1', conversation: { id: 'c' } });
    expect(db.message.findUnique).toHaveBeenLastCalledWith({ where: { id: 'm1' }, include: { conversation: true } });
    expect(await service.delete('m1')).toEqual({ success: true });
    expect(db.message.delete).toHaveBeenCalledWith({ where: { id: 'm1' } });
  });

  it('deleting a message deletes the media it kept, after the message', async () => {
    const remove = vi.spyOn(LocalInboundMediaStore.prototype, 'remove').mockResolvedValue();
    db.message.findUnique.mockResolvedValue({ id: 'm1', content: { mediaKey: 'inbound/p1/a.jpg' }, conversation: { id: 'c' } } as never);
    expect(await service.delete('m1')).toEqual({ success: true });
    expect(remove).toHaveBeenCalledWith(['inbound/p1/a.jpg']);
    expect(remove.mock.invocationCallOrder[0]).toBeGreaterThan(db.message.delete.mock.invocationCallOrder[0]);
    remove.mockRestore();
  });

  describe('the media a customer sent', () => {
    const FILE = '0f8fad5b-d9cb-469f-a165-70867728950e';

    it("is read from the store under the profile, with the type of its extension, or as bytes", async () => {
      const stream = Readable.from(['x']);
      const open = vi.spyOn(LocalInboundMediaStore.prototype, 'open').mockResolvedValue({ stream, size: 1 });
      expect(await service.inboundMedia('p1', `${FILE}.ogg`)).toEqual({ stream, size: 1, type: 'audio/ogg' });
      expect(open).toHaveBeenCalledWith(`inbound/p1/${FILE}.ogg`);
      expect((await service.inboundMedia('p1', `${FILE}.bin`)).type).toBe('application/octet-stream');
      open.mockRestore();
    });

    it('is a 404 when it is not there, or its name is not one the store gives, which no store is asked about', async () => {
      const open = vi.spyOn(LocalInboundMediaStore.prototype, 'open').mockResolvedValue(null);
      expect(await failure(service.inboundMedia('p1', `${FILE}.jpg`))).toEqual([404, 'Media not found']);
      for (const name of ['../x.jpg', `${FILE}.jpg.exe`, `${FILE.toUpperCase()}.jpg`, `${FILE}`, `x${FILE}.jpg`]) {
        expect(await failure(service.inboundMedia('p1', name))).toEqual([404, 'Media not found']);
      }
      expect(open).toHaveBeenCalledTimes(1);
      open.mockRestore();
    });
  });
});

describe('MessagesService: typing, read receipts and delete for everyone', () => {
  const engine = { sendPresenceUpdate: vi.fn(), markAsRead: vi.fn(), deleteForEveryone: vi.fn() };
  const commands = { presenceUpdate: vi.fn(), markRead: vi.fn(), deleteForEveryone: vi.fn() };
  let getEngine: ReturnType<typeof vi.fn>;
  let service: MessagesService;
  const CHAT = '628111000111@s.whatsapp.net';

  beforeEach(() => {
    vi.clearAllMocks();
    getEngine = vi.fn().mockReturnValue(engine);
    service = new MessagesService({ getEngine } as any, {} as any, {} as any, {} as any, commands as any, {} as any);
    db.message.findFirst.mockReset().mockResolvedValue({ id: 'm1' } as never);
    db.message.update.mockReset().mockResolvedValue({} as never);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("goes to the profile's engine in this process", async () => {
    expect(await service.sendTyping('p', '628111000111', 'recording')).toEqual({ success: true, state: 'recording', to: CHAT });
    expect(await service.markAsRead('p', '628111000111', ['w1'])).toEqual({ success: true, chatId: CHAT, messageIds: ['w1'] });
    expect(await service.deleteForEveryone('p', '628111000111', 'w1')).toEqual({ success: true, chatId: CHAT, messageId: 'w1' });
    expect(engine.sendPresenceUpdate).toHaveBeenCalledWith(CHAT, 'recording');
    expect(engine.markAsRead).toHaveBeenCalledWith(CHAT, ['w1']);
    expect(engine.deleteForEveryone).toHaveBeenCalledWith(CHAT, 'w1');
    expect(db.message.findFirst).toHaveBeenCalledWith({ where: { messageId: 'w1', profileId: 'p' } });
    expect(db.message.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { status: 'deleted' } });
    expect(getEngine).toHaveBeenCalledWith('p');
  });

  it('goes to the worker with ENGINE_HOST=worker', async () => {
    vi.stubEnv('ENGINE_HOST', 'worker');
    await service.sendTyping('p', CHAT);
    await service.markAsRead('p', CHAT);
    await service.deleteForEveryone('p', CHAT, 'w1');
    expect(commands.presenceUpdate).toHaveBeenCalledWith('p', CHAT, 'composing');
    expect(commands.markRead).toHaveBeenCalledWith('p', CHAT, undefined);
    expect(commands.deleteForEveryone).toHaveBeenCalledWith('p', CHAT, 'w1');
    expect(getEngine).not.toHaveBeenCalled();
  });

  it('a profile with no engine here is a 404, and nothing is marked deleted', async () => {
    getEngine.mockReturnValue(undefined);
    for (const call of [service.sendTyping('p', CHAT), service.markAsRead('p', CHAT), service.deleteForEveryone('p', CHAT, 'w1')]) {
      expect(await failure(call)).toEqual([404, 'Profile not connected']);
    }
    expect(db.message.update).not.toHaveBeenCalled();
  });

  it('a recipient that is not one is a 400', async () => {
    expect(await failure(service.markAsRead('p', 'not a number'))).toEqual([400, 'Invalid recipient: not a number']);
  });

  // The message is gone from WhatsApp: the answer stays a success, and the row that could not be marked is logged.
  it('answers a delete for everyone whose row cannot be marked, and logs it', async () => {
    const warn = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    db.message.update.mockRejectedValueOnce(new Error('database down'));
    expect(await service.deleteForEveryone('p', CHAT, 'w1\nforged')).toEqual({ success: true, chatId: CHAT, messageId: 'w1\nforged' });
    expect(warn).toHaveBeenCalledWith('deleteForEveryone: w1forged was deleted on WhatsApp, but its row was not marked deleted: database down');
  });

  it('a message not stored here is deleted on WhatsApp all the same', async () => {
    db.message.findFirst.mockResolvedValueOnce(null as never);
    expect(await service.deleteForEveryone('p', CHAT, 'w9')).toMatchObject({ success: true });
    expect(db.message.update).not.toHaveBeenCalled();
  });
});

describe('MessagesService.loadOlderMessages', () => {
  const CHAT = { id: 'c', profileId: 'p', jid: '628111000111@s.whatsapp.net', type: 'individual' };
  let engine: { isReady: ReturnType<typeof vi.fn>; fetchChatMessages: ReturnType<typeof vi.fn> };
  let service: MessagesService;

  beforeEach(() => {
    engine = { isReady: vi.fn().mockReturnValue(true), fetchChatMessages: vi.fn().mockResolvedValue([]) };
    service = new MessagesService({ getEngine: () => engine } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    db.conversation.findUnique.mockReset().mockResolvedValue(CHAT as never);
    db.profile.findUnique.mockReset().mockResolvedValue({ phoneNumber: '+62 811-000-999' } as never);
    db.message.findFirst.mockReset().mockResolvedValue(null as never);
    db.message.create.mockReset().mockResolvedValue({} as never);
    db.message.findMany.mockReset().mockResolvedValue([{ id: 'm1' }] as never);
  });

  it('a chat that does not exist is a 404', async () => {
    db.conversation.findUnique.mockResolvedValueOnce(null as never);
    expect(await failure(service.loadOlderMessages('gone', 100))).toEqual([404, 'Conversation not found']);
  });

  it('answers the stored page when the engine is not ready here', async () => {
    engine.isReady.mockReturnValue(false);
    expect(await service.loadOlderMessages('c', 100)).toEqual({ synced: 0, engineReady: false, messages: [{ id: 'm1' }], hasMore: false });
    expect(engine.fetchChatMessages).not.toHaveBeenCalled();
  });

  it('stores the messages WhatsApp has that are not stored yet, and answers the page', async () => {
    engine.fetchChatMessages.mockResolvedValueOnce([
      { id: 'w1', type: 'chat', body: 'hi', fromMe: false, timestamp: 1_765_000_000 },
      { id: 'w2', type: 'image', hasMedia: true, fromMe: true, timestamp: 1_765_000_000_000 },
      { id: 'w3', type: 'e2e_notification', timestamp: 1_765_000_000 },
      { type: 'chat', body: 'no id' },
      { id: 'w4', type: 'chat', body: 'stored', timestamp: 1_765_000_000 },
      { id: 'w5', body: 'no time' },
    ]);
    db.message.findFirst.mockImplementation((({ where }: { where: { messageId: string } }) => Promise.resolve(where.messageId === 'w4' ? { id: 'm4' } : null)) as never);
    const answer = await service.loadOlderMessages('c', 2_000);

    expect(engine.fetchChatMessages).toHaveBeenCalledWith(CHAT.jid, 500);
    expect(answer).toMatchObject({ synced: 3, engineReady: true, messages: [{ id: 'm1' }] });
    const rows = db.message.create.mock.calls.map(([{ data }]) => data);
    expect(rows).toEqual([
      expect.objectContaining({ messageId: 'w1', direction: 'incoming', senderJid: CHAT.jid, type: 'text', content: { text: 'hi' }, status: 'received', timestamp: new Date(1_765_000_000_000) }),
      expect.objectContaining({ messageId: 'w2', direction: 'outgoing', senderJid: '62811000999@s.whatsapp.net', type: 'image', content: { hasMedia: true }, status: 'sent', timestamp: new Date(1_765_000_000_000) }),
      expect.objectContaining({ messageId: 'w5', type: 'text', timestamp: expect.any(Date) }),
    ]);
    expect(Math.abs(new Date(rows[2].timestamp).getTime() - Date.now())).toBeLessThan(5_000); // no time: now
  });

  it('leaves a message saved meanwhile (a message is stored once per profile), and stores the rest', async () => {
    engine.fetchChatMessages.mockResolvedValueOnce([
      { id: 'w1', type: 'chat', body: 'raced', timestamp: 1_765_000_000 },
      { id: 'w2', type: 'chat', body: 'next', timestamp: 1_765_000_000 },
    ]);
    db.message.create.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }) as never);
    const answer = await service.loadOlderMessages('c', 10);
    expect(answer).toMatchObject({ synced: 1, engineReady: true });
    expect(db.message.create.mock.calls.map(([{ data }]) => data.messageId)).toEqual(['w1', 'w2']);
  });

  it('stops at an error other than a message saved meanwhile, and answers the stored page', async () => {
    const warn = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    engine.fetchChatMessages.mockResolvedValueOnce([{ id: 'w1', type: 'chat', body: 'x', timestamp: 1_765_000_000 }]);
    db.message.create.mockRejectedValueOnce(new Error('Connection terminated') as never);
    expect(await service.loadOlderMessages('c', 10)).toMatchObject({ synced: 0, messages: [{ id: 'm1' }] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Connection terminated'));
  });

  it("a group message is the author's", async () => {
    db.conversation.findUnique.mockResolvedValueOnce({ ...CHAT, jid: '1203630@g.us', type: 'group' } as never);
    engine.fetchChatMessages.mockResolvedValueOnce([{ id: 'w1', type: 'chat', body: 'hi', author: '628222@c.us', timestamp: 1_765_000_000 }]);
    await service.loadOlderMessages('c', 10);
    expect(db.message.create.mock.calls[0][0].data).toMatchObject({ senderJid: '628222@c.us' });
  });

  it('answers the stored page when WhatsApp cannot be read', async () => {
    const warn = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    engine.fetchChatMessages.mockRejectedValueOnce(new Error('page closed'));
    expect(await service.loadOlderMessages('c', 0)).toEqual({ synced: 0, engineReady: true, messages: [{ id: 'm1' }], hasMore: false });
    expect(engine.fetchChatMessages).toHaveBeenCalledWith(CHAT.jid, 100);
    expect(warn).toHaveBeenCalledWith('loadOlderMessages: fetch failed for c: page closed');
  });
});
