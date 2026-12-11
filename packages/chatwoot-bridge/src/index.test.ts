// The bridge acts only on a webhook its sender signed, and recently: the Chatwoot one sends WhatsApp messages from the
// business number. MultiWA and Chatwoot are one fake HTTP server here. Run: pnpm --filter @multiwa/chatwoot-bridge test
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { ChatwootBridge, type ChatwootBridgeConfig } from './index';

const MULTIWA_SECRET = 'multiwa-webhook-secret';
const CHATWOOT_SECRET = 'chatwoot-webhook-secret';
const INBOX = 7;

let config: ChatwootBridgeConfig;
let fake: Server;
let bridge: Server;
let base: string;
/** What the bridge asked MultiWA and Chatwoot: `METHOD path body`. */
let calls: string[] = [];

const sign = (secret: string, message: string) => `sha256=${createHmac('sha256', secret).update(message).digest('hex')}`;

before(async () => {
  fake = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      calls.push(`${req.method} ${req.url} ${body}`.trim());
      res.setHeader('content-type', 'application/json');
      // Chatwoot knows the contact, and has an open conversation with them in the inbox.
      if (req.url?.includes('/contacts/search')) return res.end(JSON.stringify({ payload: [{ id: 11 }] }));
      if (req.url?.endsWith('/contacts/11/conversations')) return res.end(JSON.stringify({ payload: [{ id: 22, status: 'open', inbox_id: INBOX }] }));
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  config = {
    multiwaUrl: `${fakeUrl}/multiwa/api/v1`,
    multiwaApiKey: 'key',
    multiwaProfileId: 'p1',
    multiwaWebhookSecret: MULTIWA_SECRET,
    chatwootUrl: `${fakeUrl}/chatwoot`,
    chatwootAccessToken: 'token',
    chatwootAccountId: 1,
    chatwootInboxId: INBOX,
    chatwootWebhookSecret: CHATWOOT_SECRET,
    port: 0,
  };
  bridge = new ChatwootBridge(config).start();
  await new Promise((resolve) => bridge.once('listening', resolve));
  base = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
});

after(() => {
  bridge.close();
  fake.close();
});

beforeEach(() => {
  calls = [];
});

/** Posts a Chatwoot webhook, signed as Chatwoot signs it: `<timestamp>.<raw body>`. */
const fromChatwoot = (payload: object, { secret = CHATWOOT_SECRET, at = Math.floor(Date.now() / 1000) } = {}) => {
  const body = JSON.stringify(payload);
  return fetch(`${base}/webhook/chatwoot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-chatwoot-timestamp': String(at), 'x-chatwoot-signature': sign(secret, `${at}.${body}`) },
    body,
  });
};

/** An agent's reply in the WhatsApp inbox, as Chatwoot's message_created webhook sends it. */
const reply = (changes: object = {}) => ({
  event: 'message_created',
  message_type: 'outgoing',
  private: false,
  content: 'Your meter is fixed',
  conversation: { id: 22, inbox_id: INBOX, meta: { sender: { phone_number: '+628111000201' } } },
  ...changes,
});

/** Posts a MultiWA webhook, signed as MultiWA signs it: the raw body, which says when it was sent. */
const fromMultiwa = (sentAt: Date, secret = MULTIWA_SECRET) => {
  const body = JSON.stringify({
    event: 'message.received',
    timestamp: sentAt.toISOString(),
    profileId: 'p1',
    data: { from: '628111000201@c.us', body: 'Hello', type: 'text' },
  });
  return fetch(`${base}/webhook/multiwa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-multiwa-signature': sign(secret, body) },
    body,
  });
};

test('an agent reply signed by Chatwoot goes to the customer over WhatsApp', async () => {
  assert.equal((await fromChatwoot(reply())).status, 200);
  const sent = { profileId: 'p1', to: '628111000201@s.whatsapp.net', text: 'Your meter is fixed' };
  assert.deepEqual(calls, [`POST /multiwa/api/v1/messages/text ${JSON.stringify(sent)}`]);
});

test('a Chatwoot webhook that is unsigned, signed with another secret, or signed over 5 minutes ago sends nothing', async () => {
  const unsigned = await fetch(`${base}/webhook/chatwoot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(reply()),
  });
  assert.equal(unsigned.status, 401);
  assert.equal((await fromChatwoot(reply(), { secret: 'a-guess' })).status, 401);
  assert.equal((await fromChatwoot(reply(), { at: Math.floor(Date.now() / 1000) - 6 * 60 })).status, 401);
  assert.deepEqual(calls, []);
});

test('a private note, or a reply in another inbox, never goes to WhatsApp', async () => {
  assert.equal((await fromChatwoot(reply({ private: true }))).status, 200);
  const otherInbox = { id: 23, inbox_id: INBOX + 1, meta: { sender: { phone_number: '+628111000201' } } };
  assert.equal((await fromChatwoot(reply({ conversation: otherInbox }))).status, 200);
  assert.deepEqual(calls, []);
});

test('a message signed by MultiWA reaches the Chatwoot conversation', async () => {
  assert.equal((await fromMultiwa(new Date())).status, 200);
  const message = { content: 'Hello', message_type: 'incoming', private: false };
  assert.equal(calls.at(-1), `POST /chatwoot/api/v1/accounts/1/conversations/22/messages ${JSON.stringify(message)}`);
});

test('a MultiWA webhook signed with another secret, or sent over 5 minutes ago, reaches nothing', async () => {
  assert.equal((await fromMultiwa(new Date(), 'a-guess')).status, 401);
  assert.equal((await fromMultiwa(new Date(Date.now() - 6 * 60_000))).status, 401);
  assert.deepEqual(calls, []);
});

test('the bridge does not start without both webhook secrets', () => {
  assert.throws(() => new ChatwootBridge({ ...config, multiwaWebhookSecret: '' }), /MULTIWA_WEBHOOK_SECRET/);
  assert.throws(() => new ChatwootBridge({ ...config, chatwootWebhookSecret: '' }), /CHATWOOT_WEBHOOK_SECRET/);
});
