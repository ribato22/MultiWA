// Characterization suite for EngineManagerService.handleInboundMessage (the API,
// prod-active inbound path). This LOCKS the current behaviour before it is
// extracted into a shared @multiwa/engine-runtime helper: the same suite must
// stay green after the extraction (PR-B) proving the move changed nothing.
//
// Strategy: mock prisma + the engine; construct the service with stub collaborators;
// spy the private helpers it delegates to (resolveGroupName / emitEvent /
// notifyOrgUsers) so the assertions focus on handleInboundMessage's own
// orchestration (what it persists, emits, and skips).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@multiwa/database', () => ({
  prisma: {
    conversation: { findFirst: vi.fn(), findFirstOrThrow: vi.fn(), create: vi.fn(), update: vi.fn() },
    message: { create: vi.fn(), findFirst: vi.fn() },
    contact: { findFirst: vi.fn(), create: vi.fn() },
    profile: { findUnique: vi.fn() },
  },
}));

// EngineManagerService imports MessagesService (the send-gated reply of an auto-rejected call); nothing here sends.
vi.mock('../messages/messages.service', () => ({ MessagesService: class {} }));

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { prisma } from '@multiwa/database';
import { OWN_MESSAGE_WAIT_MS, apiBaseUrl, resetInboundMediaStore, saveInboundMessage, type InboundJob } from '@multiwa/engine-runtime';
import { EngineManagerService } from './engine-manager.service';

const PROFILE = '1eb28399-5fe1-40ed-bd0a-39a4b8ad4858';

function makeService() {
  const realtime = { emitMessage: vi.fn(), emitOutgoingMessage: vi.fn(), emitConnectionStatus: vi.fn(), emitMessageAck: vi.fn(), emitQR: vi.fn() };
  const ruleEngine = { processMessage: vi.fn().mockResolvedValue([]) };
  const notifications = { createForOrg: vi.fn() };
  const eventEmitter = { emit: vi.fn() };
  const service = new EngineManagerService(realtime as any, notifications as any, eventEmitter as any);
  service.useAutomation(ruleEngine.processMessage);

  const engine = { resolveIdentity: vi.fn(), markAsRead: vi.fn(), getGroupInfo: vi.fn() };
  (service as any).engines = new Map([[PROFILE, { engine, profileId: PROFILE, status: 'connected' }]]);

  // Isolate handleInboundMessage from the helpers it delegates to.
  const resolveGroupName = vi.spyOn(service as any, 'resolveGroupName').mockResolvedValue('Group Subject');
  const emitEvent = vi.spyOn(service as any, 'emitEvent').mockImplementation(() => {});
  const notifyOrgUsers = vi.spyOn(service as any, 'notifyOrgUsers').mockResolvedValue(undefined);

  return { service, realtime, ruleEngine, engine, resolveGroupName, emitEvent, notifyOrgUsers };
}

function dm(overrides: Record<string, any> = {}): any {
  return { fromMe: false, type: 'chat', from: '628123456789@c.us', body: 'hello', timestamp: 1700000000, _data: {}, ...overrides };
}

const call = (svc: any, message: any) => (svc as any).handleInboundMessage(message, PROFILE);
const created = (m: any) => (m.mock.calls[0]?.[0] as any)?.data;

describe('EngineManagerService.handleInboundMessage (characterization)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.conversation.findFirst as any).mockResolvedValue(null);
    (prisma.conversation.create as any).mockImplementation(async ({ data }: any) => ({ id: 'conv-1', ...data }));
    (prisma.conversation.update as any).mockResolvedValue({});
    (prisma.message.create as any).mockImplementation(async ({ data }: any) => ({ id: 'msg-1', ...data }));
    (prisma.contact.findFirst as any).mockResolvedValue(null);
    (prisma.contact.create as any).mockResolvedValue({});
    (prisma.profile.findUnique as any).mockResolvedValue({ id: PROFILE, dailyMessageLimit: null, dailyMessageCount: 0, dailyResetAt: null });
  });
  afterEach(() => vi.unstubAllEnvs());

  // A message this number sent, from the phone or another linked device, shows in its chat as outgoing. It waits
  // OWN_MESSAGE_WAIT_MS first: MultiWA's own send has stored its WhatsApp id by then, and its echo is skipped.
  describe('1) own (fromMe) messages', () => {
    const ID = 'true_628123456789@c.us_3EB0AA';
    const own = (overrides: Record<string, any> = {}) =>
      dm({ fromMe: true, id: ID, from: '628111@c.us', to: '628123456789@c.us', ...overrides });
    const afterWait = async (svc: any, message: any) => {
      vi.useFakeTimers();
      try {
        const done = call(svc, message);
        await vi.advanceTimersByTimeAsync(OWN_MESSAGE_WAIT_MS);
        await done;
      } finally {
        vi.useRealTimers();
      }
    };

    it('one typed on the phone is stored once as outgoing and sent, in its chat, and nothing runs after it', async () => {
      const { service, realtime, emitEvent, notifyOrgUsers, ruleEngine } = makeService();
      await afterWait(service, own());
      expect(prisma.message.findFirst).toHaveBeenCalledWith({ where: { profileId: PROFILE, messageId: ID }, select: { id: true } });
      expect(created(prisma.conversation.create)).toMatchObject({ jid: '628123456789@s.whatsapp.net', name: '628123456789', type: 'user' });
      expect(created(prisma.message.create)).toMatchObject({
        messageId: ID,
        direction: 'outgoing',
        status: 'sent',
        senderJid: '628111@s.whatsapp.net',
        content: { text: 'hello' },
      });
      // The chat moves up; its unread count and status stay.
      expect((prisma.conversation.update as any).mock.calls[0][0].data).toEqual({ lastMessageAt: expect.any(Date) });
      expect(realtime.emitOutgoingMessage).toHaveBeenCalledWith(PROFILE, expect.objectContaining({ id: 'msg-1', direction: 'outgoing' }));
      expect(realtime.emitMessage).not.toHaveBeenCalled();
      expect(emitEvent).not.toHaveBeenCalled();
      expect(notifyOrgUsers).not.toHaveBeenCalled();
      expect(prisma.contact.create).not.toHaveBeenCalled();
      expect(ruleEngine.processMessage).not.toHaveBeenCalled();
    });

    it("MultiWA's own send, whose id the send stored during the wait, is not stored again", async () => {
      const { service, realtime } = makeService();
      (prisma.message.findFirst as any).mockResolvedValueOnce({ id: 'the-send' });
      await afterWait(service, own());
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(realtime.emitOutgoingMessage).not.toHaveBeenCalled();
    });

    it('a status post, a broadcast list, a channel post, or one with no id to tell it from a send, is not stored', async () => {
      const { service } = makeService();
      await afterWait(service, own({ to: 'status@broadcast' }));
      await afterWait(service, own({ to: '1234@broadcast' }));
      await afterWait(service, own({ to: '120363999@newsletter' }));
      await afterWait(service, own({ id: undefined }));
      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('one in a group is from this number, without the device a Baileys id carries', async () => {
      const { service } = makeService();
      await afterWait(service, own({ from: '628111:12@s.whatsapp.net', to: '120363@g.us' }));
      expect(created(prisma.conversation.create)).toMatchObject({ jid: '120363@g.us', type: 'group', name: 'Group Subject' });
      expect(created(prisma.message.create)).toMatchObject({ direction: 'outgoing', senderJid: '628111@s.whatsapp.net' });
    });
  });

  it('2) skips WhatsApp system/protocol messages', async () => {
    const { service } = makeService();
    for (const t of ['e2e_notification', 'protocol', 'gp2', 'ciphertext', 'call_log', 'revoked']) {
      vi.clearAllMocks();
      await call(service, dm({ type: t }));
      expect(prisma.message.create).not.toHaveBeenCalled();
    }
  });

  it('3) DM from a new sender: creates a user conversation, persists the message, bumps unread, emits + notifies + creates the contact', async () => {
    const { service, realtime, emitEvent, notifyOrgUsers } = makeService();
    await call(service, dm());
    expect(created(prisma.conversation.create)).toMatchObject({ profileId: PROFILE, jid: '628123456789@s.whatsapp.net', type: 'user' });
    const msg = created(prisma.message.create);
    expect(msg).toMatchObject({ direction: 'incoming', type: 'text', status: 'received', conversationId: 'conv-1' });
    expect(msg.content).toEqual({ text: 'hello' });
    expect(msg.messageId).toBeTypeOf('string');
    const convUpd = (prisma.conversation.update as any).mock.calls[0][0].data;
    expect(convUpd.unreadCount).toEqual({ increment: 1 });
    // The team inbox: a message from the customer opens the chat again, whatever its status was.
    expect(convUpd).toMatchObject({ status: 'open', snoozedUntil: null });
    expect(realtime.emitMessage).toHaveBeenCalledOnce();
    expect(emitEvent).toHaveBeenCalledWith('message.received', expect.objectContaining({ profileId: PROFILE }));
    expect(notifyOrgUsers).toHaveBeenCalledOnce();
    expect(prisma.contact.create).toHaveBeenCalledOnce();
  });

  it('4) DM @lid resolves to the real phone JID (dedups onto the phone conversation/contact)', async () => {
    const { service, engine } = makeService();
    engine.resolveIdentity.mockResolvedValue({ phoneJid: '628999@s.whatsapp.net', name: 'Real Name' });
    await call(service, dm({ from: '11223344@lid' }));
    expect(engine.resolveIdentity).toHaveBeenCalledWith('11223344@lid');
    // conversation looked up + created under the resolved phone JID, not the @lid
    expect((prisma.conversation.findFirst as any).mock.calls[0][0].where.jid).toBe('628999@s.whatsapp.net');
    expect(created(prisma.message.create).senderJid).toBe('628999@s.whatsapp.net');
    expect(created(prisma.conversation.create).name).toBe('Real Name');
  });

  it('5) group message uses the resolved group subject and does NOT create a contact', async () => {
    const { service, resolveGroupName } = makeService();
    await call(service, dm({ from: '120363@g.us', author: '628123456789@c.us' }));
    expect(resolveGroupName).toHaveBeenCalled();
    expect(created(prisma.conversation.create)).toMatchObject({ type: 'group', name: 'Group Subject' });
    expect(prisma.contact.create).not.toHaveBeenCalled();
  });

  it('6) group with an existing conversation backfills the authoritative subject', async () => {
    const { service } = makeService();
    (prisma.conversation.findFirst as any).mockResolvedValue({ id: 'conv-9', name: 'Old pushName', jid: '120363@g.us' });
    await call(service, dm({ from: '120363@g.us', author: '628123456789@c.us' }));
    expect(prisma.conversation.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'conv-9' }, data: { name: 'Group Subject' } }));
  });

  it('7) media message keeps the media in the inbound media store, and the body as caption', async () => {
    // The uploads storage of the settings (STORAGE_PATH): here a directory of the test's own.
    const dir = mkdtempSync(join(tmpdir(), 'inbound-'));
    vi.stubEnv('STORAGE_PATH', dir);
    resetInboundMediaStore();
    try {
      const { service } = makeService();
      const message = dm({ type: 'image', hasMedia: true, body: 'nice pic', downloadMedia: vi.fn().mockResolvedValue({ data: 'aGVsbG8=', mimetype: 'image/jpeg' }) });
      await call(service, message);
      expect(message.downloadMedia).toHaveBeenCalledOnce();
      const content = created(prisma.message.create).content;
      expect(content.caption).toBe('nice pic');
      expect(content.mimetype).toBe('image/jpeg');
      expect(content.mediaKey).toMatch(new RegExp(`^inbound/${PROFILE}/[0-9a-f-]{36}\\.jpg$`));
      expect(content.url).toBe(`${apiBaseUrl()}/messages/media/${PROFILE}/${content.mediaKey.split('/').pop()}`);
      expect(readFileSync(join(dir, content.mediaKey)).toString()).toBe('hello');
    } finally {
      vi.unstubAllEnvs();
      resetInboundMediaStore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('8) location message extracts latitude/longitude into content', async () => {
    const { service } = makeService();
    await call(service, dm({ type: 'location', location: { latitude: -6.2, longitude: 106.8, description: 'Jakarta' } }));
    const content = created(prisma.message.create).content;
    expect(content.latitude).toBe(-6.2);
    expect(content.longitude).toBe(106.8);
  });

  it('9) AUTO_READ_ON_RECEIVE=true zeroes unread and marks the chat read on WhatsApp', async () => {
    vi.stubEnv('AUTO_READ_ON_RECEIVE', 'true');
    const { service, engine } = makeService();
    await call(service, dm());
    expect((prisma.conversation.update as any).mock.calls[0][0].data.unreadCount).toBe(0);
    expect(engine.markAsRead).toHaveBeenCalledWith('628123456789@s.whatsapp.net');
  });

  it('10) AUTO_READ off (default): increments unread, never marks read', async () => {
    const { service, engine } = makeService();
    await call(service, dm());
    expect((prisma.conversation.update as any).mock.calls[0][0].data.unreadCount).toEqual({ increment: 1 });
    expect(engine.markAsRead).not.toHaveBeenCalled();
  });

  it('11) normalizes the WhatsApp timestamp (seconds → ms, ms kept, invalid → now)', async () => {
    const { service } = makeService();
    await call(service, dm({ timestamp: 1700000000 }));
    expect(created(prisma.message.create).timestamp.getTime()).toBe(1700000000 * 1000);

    vi.clearAllMocks();
    (prisma.message.create as any).mockImplementation(async ({ data }: any) => ({ id: 'm', ...data }));
    await call(service, dm({ timestamp: 1700000000000 }));
    expect(created(prisma.message.create).timestamp.getTime()).toBe(1700000000000);

    vi.clearAllMocks();
    (prisma.message.create as any).mockImplementation(async ({ data }: any) => ({ id: 'm', ...data }));
    const before = Date.now();
    await call(service, dm({ timestamp: 0 }));
    expect(created(prisma.message.create).timestamp.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('12) existing contact: does not re-create the contact', async () => {
    const { service } = makeService();
    (prisma.contact.findFirst as any).mockResolvedValue({ id: 'contact-1' });
    await call(service, dm());
    expect(prisma.contact.create).not.toHaveBeenCalled();
  });

  it('13) daily-cap reached (not yet reset): skips automation', async () => {
    const { service, ruleEngine } = makeService();
    (prisma.profile.findUnique as any).mockResolvedValue({ id: PROFILE, dailyMessageLimit: 10, dailyMessageCount: 10, dailyResetAt: new Date(Date.now() + 3600_000) });
    await call(service, dm());
    expect(ruleEngine.processMessage).not.toHaveBeenCalled();
  });

  it('14) under cap: runs automation with the built IncomingMessage', async () => {
    const { service, ruleEngine } = makeService();
    await call(service, dm());
    expect(ruleEngine.processMessage).toHaveBeenCalledOnce();
    expect(ruleEngine.processMessage.mock.calls[0][0]).toMatchObject({
      profileId: PROFILE, conversationId: 'conv-1', senderJid: '628123456789@s.whatsapp.net', isGroup: false, isNewContact: true, messageType: 'text',
    });
  });

  // As Baileys names them, so that a rule on audio or contact messages sees them from either engine.
  it.each([['ptt', 'audio'], ['vcard', 'contact'], ['multi_vcard', 'contact'], ['image', 'image']])(
    '14b) a whatsapp-web.js %s message reaches automation as %s',
    async (type, expected) => {
      const { service, ruleEngine } = makeService();
      await call(service, dm({ type, body: '', vCards: ['BEGIN:VCARD\nFN:Ana\nTEL:+62811\nEND:VCARD'] }));
      expect(ruleEngine.processMessage.mock.calls[0][0].messageType).toBe(expected);
    },
  );

  it('15) a persistence failure is caught and never throws out of the handler', async () => {
    const { service } = makeService();
    (prisma.message.create as any).mockRejectedValue(new Error('db down'));
    await expect(call(service, dm())).resolves.toBeUndefined();
  });

  // A lost incoming message is lost for good: WhatsApp does not deliver it again.
  describe('an incoming message is not lost to', () => {
    const received = (emitEvent: any) => emitEvent.mock.calls.filter(([name]: any) => name === 'message.received');

    it('a new chat whose first two messages arrive together', async () => {
      const { service, emitEvent } = makeService();
      // Both find no conversation; the database lets one create it and refuses the other on (profileId, jid).
      (prisma.conversation.create as any)
        .mockImplementationOnce(async ({ data }: any) => ({ id: 'conv-1', ...data }))
        .mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
      (prisma.conversation.findFirstOrThrow as any).mockResolvedValue({ id: 'conv-1', jid: '628123456789@s.whatsapp.net' });
      await Promise.all([call(service, dm({ body: 'Halo' })), call(service, dm({ body: 'Saya mau tanya' }))]);
      expect((prisma.message.create as any).mock.calls.map(([q]: any) => [q.data.content.text, q.data.conversationId])).toEqual([
        ['Halo', 'conv-1'],
        ['Saya mau tanya', 'conv-1'],
      ]);
      expect(received(emitEvent)).toHaveLength(2);
    });

    it('a deadlock while it is saved', async () => {
      const { service, emitEvent } = makeService();
      (prisma.message.create as any).mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: 'P2034' }));
      await call(service, dm());
      expect(prisma.message.create).toHaveBeenCalledTimes(2);
      expect(received(emitEvent)).toHaveLength(1);
    });

    it('a conversation that cannot be updated: the webhook, the dashboard and automation still get it', async () => {
      const { service, realtime, emitEvent, ruleEngine } = makeService();
      (prisma.conversation.update as any).mockRejectedValue(new Error('Connection terminated'));
      await call(service, dm());
      expect(realtime.emitMessage).toHaveBeenCalledOnce();
      expect(received(emitEvent)).toHaveLength(1);
      expect(ruleEngine.processMessage).toHaveBeenCalledOnce();
    });

    it("a group subject that cannot be saved", async () => {
      const { service, emitEvent } = makeService();
      (prisma.conversation.findFirst as any).mockResolvedValue({ id: 'conv-9', name: 'Old pushName', jid: '120363@g.us' });
      (prisma.conversation.update as any).mockRejectedValue(new Error('Connection terminated'));
      await call(service, dm({ from: '120363@g.us', author: '628123456789@c.us' }));
      expect(created(prisma.message.create)).toMatchObject({ conversationId: 'conv-9' });
      expect(received(emitEvent)).toHaveLength(1);
    });
  });
});

// A message is stored once per profile (unique profileId + messageId), and with the inbound queue a copy of it waits
// there until it is saved.
describe('EngineManagerService.handleInboundMessage, once per profile and with the inbound queue', () => {
  const duplicate = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
  const received = (emitEvent: any) => emitEvent.mock.calls.filter(([name]: any) => name === 'message.received');

  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.conversation.findFirst as any).mockResolvedValue(null);
    (prisma.conversation.create as any).mockImplementation(async ({ data }: any) => ({ id: 'conv-1', ...data }));
    (prisma.conversation.update as any).mockResolvedValue({});
    (prisma.message.create as any).mockImplementation(async ({ data }: any) => ({ id: 'msg-1', ...data }));
    (prisma.contact.findFirst as any).mockResolvedValue(null);
    (prisma.contact.create as any).mockResolvedValue({});
    (prisma.profile.findUnique as any).mockResolvedValue({ id: PROFILE, dailyMessageLimit: null, dailyMessageCount: 0, dailyResetAt: null });
  });

  it('leaves a message saved before as it is: WhatsApp sent it twice, so nothing runs for it twice', async () => {
    const { service, realtime, emitEvent, ruleEngine, notifyOrgUsers } = makeService();
    (prisma.message.create as any).mockRejectedValue(duplicate());
    await call(service, dm());
    expect(realtime.emitMessage).not.toHaveBeenCalled();
    expect(received(emitEvent)).toHaveLength(0);
    expect(notifyOrgUsers).not.toHaveBeenCalled();
    expect(ruleEngine.processMessage).not.toHaveBeenCalled();
    expect(prisma.conversation.update).not.toHaveBeenCalled();
  });

  it("deletes the media a second copy kept, and never the saved row's own", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbound-'));
    vi.stubEnv('STORAGE_PATH', dir);
    resetInboundMediaStore();
    try {
      const { service } = makeService();
      const photo = () => dm({ type: 'image', hasMedia: true, downloadMedia: vi.fn().mockResolvedValue({ data: 'aGVsbG8=', mimetype: 'image/jpeg' }) });
      const keyOf = (n: number) => (prisma.message.create as any).mock.calls[n][0].data.content.mediaKey as string;
      (prisma.message.create as any).mockRejectedValue(duplicate());

      // The saved row kept other media: this copy's goes.
      (prisma.message.findFirst as any).mockResolvedValueOnce({ content: { mediaKey: `inbound/${PROFILE}/other.jpg` } });
      await call(service, photo());
      expect(existsSync(join(dir, keyOf(0)))).toBe(false);

      // The saved row is this copy (the queue ran a copy whose message was saved): its media stays.
      (prisma.message.findFirst as any).mockImplementationOnce(async () => ({ content: { mediaKey: keyOf(1) } }));
      await call(service, photo());
      expect(existsSync(join(dir, keyOf(1)))).toBe(true);
      expect((prisma.message.findFirst as any).mock.calls[1][0]).toMatchObject({ where: { profileId: PROFILE, messageId: expect.any(String) } });
    } finally {
      vi.unstubAllEnvs();
      resetInboundMediaStore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('holds a plain-JSON copy in the queue before the save, and takes it out once saved', async () => {
    const { service } = makeService();
    const order: string[] = [];
    const queue = { hold: vi.fn(() => { order.push('hold'); return () => { order.push('taken out'); }; }) };
    (service as any).inboundQueue = queue;
    (prisma.message.create as any).mockImplementation(async ({ data }: any) => { order.push('saved'); return { id: 'msg-1', ...data }; });

    await call(service, dm({ id: { _serialized: 'false_628123456789@c.us_ABC' }, _data: { notifyName: 'Ani' } }));

    expect(order).toEqual(['hold', 'saved', 'taken out']);
    const job: InboundJob = (queue.hold.mock.calls as any)[0][0];
    expect(JSON.parse(JSON.stringify(job))).toEqual(job);
    expect(job).toEqual({
      profileId: PROFILE,
      messageId: 'false_628123456789@c.us_ABC',
      from: '628123456789@c.us',
      type: 'chat',
      pushName: 'Ani',
      content: { text: 'hello' },
      timestamp: 1_700_000_000_000,
    });
    expect(created(prisma.message.create)).toMatchObject({ messageId: 'false_628123456789@c.us_ABC', timestamp: new Date(1_700_000_000_000) });
  });

  it('leaves the copy in the queue when the save fails, and says so', async () => {
    const { service } = makeService();
    const takeOut = vi.fn();
    (service as any).inboundQueue = { hold: vi.fn(() => takeOut) };
    const error = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    (prisma.message.create as any).mockRejectedValue(new Error('Connection terminated'));
    await call(service, dm());
    expect(takeOut).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('(the inbound queue tries again)'), expect.any(Error));
  });

  it('holds nothing for own or system messages', async () => {
    const { service } = makeService();
    const queue = { hold: vi.fn() };
    (service as any).inboundQueue = queue;
    await call(service, dm({ fromMe: true }));
    await call(service, dm({ type: 'e2e_notification' }));
    expect(queue.hold).not.toHaveBeenCalled();
  });

  describe('saveInboundMessage, which the queue runs on a copy', () => {
    const job: InboundJob = { profileId: PROFILE, messageId: 'false_628123456789@c.us_Q', from: '628123456789@c.us', type: 'chat', content: { text: 'hi' }, timestamp: 1_700_000_000_000 };

    it('throws when the message is not saved, so that the queue tries again', async () => {
      const { service } = makeService();
      (prisma.message.create as any).mockRejectedValue(new Error('Connection terminated'));
      await expect(saveInboundMessage(job, (service as any).inboundDeps(PROFILE))).rejects.toThrow('Connection terminated');
    });

    it('does not throw past the save: a retry would find the message saved', async () => {
      const { service, realtime } = makeService();
      const error = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      (prisma.contact.findFirst as any).mockRejectedValue(new Error('Connection terminated'));
      await expect(saveInboundMessage(job, (service as any).inboundDeps(PROFILE))).resolves.toBeUndefined();
      expect(created(prisma.message.create)).toMatchObject({ messageId: job.messageId, senderJid: '628123456789@s.whatsapp.net', type: 'text' });
      expect(realtime.emitMessage).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith('Error after saving incoming message false_628123456789@c.us_Q:', expect.any(Error));
    });
  });
});

describe("EngineManagerService's bindings to the API", () => {
  it("sends an organization's notifications through NotificationsService", async () => {
    const notifications = { createForOrg: vi.fn().mockResolvedValue(undefined) };
    const service = new EngineManagerService({} as any, notifications as any, { emit: vi.fn() } as any);
    await (service as any).notifyOrg('o1', 'disconnection', 'Line 1 disconnected', 'Scan the QR again', { profileId: PROFILE });
    expect(notifications.createForOrg).toHaveBeenCalledWith('o1', 'disconnection', 'Line 1 disconnected', 'Scan the QR again', { profileId: PROFILE });
  });

  // AutomationModule and MessagesModule hand these in; without them the manager fails by name, not with a TypeError.
  it('names the missing hook when nothing handed in the automations or the send-gated path', async () => {
    const service = new EngineManagerService({} as any, {} as any, { emit: vi.fn() } as any);
    await expect((service as any).processAutomation({})).rejects.toThrow('No automation to run: useAutomation was not called');
    await expect((service as any).sendGatedText({ profileId: PROFILE, to: '6281', text: 'hi' })).rejects.toThrow(
      'No send-gated path: useGatedText was not called',
    );
  });
});
