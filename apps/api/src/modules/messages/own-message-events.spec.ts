// The messages this number sends from the phone or another linked device reach the runtime, as both engines give them:
// fromMe, from the number, to the chat. The runtime stores them as outgoing (handle-inbound-message.spec.ts). The client
// and the socket are bare emitters, as in webjs-call-events.spec.ts and baileys-call-events.spec.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { BaileysAdapter, WhatsAppWebJsAdapter } from '@multiwa/engines';

const OWN = '628111000111@c.us';
const CHAT = '628222000222@c.us';

describe('WhatsAppWebJsAdapter: own messages', () => {
  const wire = () => {
    const adapter = new WhatsAppWebJsAdapter() as any;
    const client: any = new EventEmitter();
    const config = { profileId: 'p1', onCall: vi.fn(), onCallLog: vi.fn(), onMessage: vi.fn() };
    adapter.client = client;
    adapter.config = config;
    adapter.setupEventHandlers();
    return { client, onMessage: config.onMessage };
  };
  const msg = (extra: Record<string, unknown> = {}) => ({
    id: { _serialized: `true_${CHAT}_3EB0AA` },
    fromMe: true,
    from: OWN,
    to: CHAT,
    body: 'typed on the phone',
    type: 'chat',
    timestamp: 1_700_000_000,
    hasMedia: false,
    _data: {},
    ...extra,
  });

  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  it('forwards one this number sent (message_create), which the message event never carries', () => {
    const { client, onMessage } = wire();
    client.emit('message_create', msg());
    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage.mock.calls[0][0]).toMatchObject({ _serialized: `true_${CHAT}_3EB0AA`, fromMe: true, from: OWN, to: CHAT, isGroup: false });
  });

  it("tells a group by the chat it went to, not by this number", () => {
    const { client, onMessage } = wire();
    client.emit('message_create', msg({ to: '120363@g.us' }));
    expect(onMessage.mock.calls[0][0].isGroup).toBe(true);
  });

  it("hands on a photo's download, and one with no id without an id (the runtime leaves it)", async () => {
    const { client, onMessage } = wire();
    const downloadMedia = vi.fn().mockResolvedValue({ mimetype: 'image/jpeg', data: 'eA==' });
    client.emit('message_create', msg({ type: 'image', hasMedia: true, downloadMedia }));
    client.emit('message_create', msg({ id: {} }));
    expect(await onMessage.mock.calls[0][0].downloadMedia()).toEqual({ mimetype: 'image/jpeg', data: 'eA==' });
    expect(onMessage.mock.calls[1][0]._serialized).toBeUndefined();
  });

  it('leaves a received one to the message event, and an own call log to the call handling', () => {
    const { client, onMessage } = wire();
    client.emit('message_create', msg({ fromMe: false, from: CHAT, to: OWN }));
    client.emit('message_create', msg({ type: 'call_log' }));
    expect(onMessage).not.toHaveBeenCalled();

    client.emit('message', msg({ fromMe: false, from: CHAT, to: OWN }));
    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage.mock.calls[0][0]).toMatchObject({ fromMe: false, from: CHAT, isGroup: false });
  });
});

describe('BaileysAdapter: own messages', () => {
  const SELF = '628111000111:12@s.whatsapp.net';
  const PEER = '628222000222@s.whatsapp.net';
  const wire = () => {
    const adapter = new BaileysAdapter() as any;
    const ev = new EventEmitter();
    adapter.socket = { ev, user: { id: SELF } };
    adapter.authState = { saveCreds: vi.fn() };
    adapter.config = { profileId: 'p1', onMessage: vi.fn() };
    adapter.setupEventHandlers();
    return { ev, onMessage: adapter.config.onMessage };
  };
  const upsert = (fromMe: boolean, message: Record<string, unknown>) => ({
    key: { id: 'ABC', remoteJid: PEER, fromMe },
    message,
    messageTimestamp: 1_700_000_000,
  });

  it("forwards one typed on another device ('notify'): from this number, to the chat", () => {
    const { ev, onMessage } = wire();
    ev.emit('messages.upsert', { type: 'notify', messages: [upsert(true, { conversation: 'typed on the phone' })] });
    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage.mock.calls[0][0]).toMatchObject({ fromMe: true, from: SELF, to: PEER, body: 'typed on the phone', type: 'text' });
  });

  it('forwards each kind of own message with its type: none is taken for a protocol frame', () => {
    const { ev, onMessage } = wire();
    const kinds: Array<[Record<string, unknown>, string]> = [
      [{ extendedTextMessage: { text: 'a reply, or a link' } }, 'text'],
      [{ imageMessage: {} }, 'image'],
      [{ videoMessage: {} }, 'video'],
      [{ audioMessage: {} }, 'audio'],
      [{ documentMessage: {} }, 'document'],
      [{ locationMessage: {} }, 'location'],
      [{ contactMessage: {} }, 'contact'],
      [{ stickerMessage: {} }, 'sticker'],
    ];
    ev.emit('messages.upsert', { type: 'notify', messages: kinds.map(([message]) => upsert(true, message)) });
    expect(onMessage.mock.calls.map((c: any[]) => c[0].type)).toEqual(kinds.map(([, type]) => type));
    expect(onMessage.mock.calls[0][0].body).toBe('a reply, or a link');
    expect(onMessage.mock.calls.map((c: any[]) => c[0].hasMedia)).toEqual([false, true, true, true, true, false, false, false]);
  });

  it("drops own protocol frames, and MultiWA's own sends ('append')", () => {
    const { ev, onMessage } = wire();
    ev.emit('messages.upsert', { type: 'notify', messages: [upsert(true, { protocolMessage: { type: 3 } })] });
    ev.emit('messages.upsert', { type: 'append', messages: [upsert(true, { conversation: 'sent by MultiWA' })] });
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('forwards a received one as before: from the chat', () => {
    const { ev, onMessage } = wire();
    ev.emit('messages.upsert', { type: 'notify', messages: [upsert(false, { conversation: 'hello' })] });
    expect(onMessage.mock.calls[0][0]).toMatchObject({ fromMe: false, from: PEER, to: SELF });
  });
});
