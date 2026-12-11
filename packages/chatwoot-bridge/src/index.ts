/**
 * MultiWA ↔ Chatwoot Bridge
 *
 * Bridges WhatsApp messages between MultiWA Gateway and Chatwoot.
 * - Receives webhooks from MultiWA → creates/updates Chatwoot conversations
 * - Receives webhooks from Chatwoot → sends messages via MultiWA
 *
 * Both webhooks must carry their sender's signature. The Chatwoot one makes the bridge send a WhatsApp message from the
 * business number to the number in its body, so an unsigned one would let anyone who reaches the bridge send as you.
 */

import express from 'express';
import axios, { AxiosInstance } from 'axios';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Server } from 'node:http';

// Drop CR/LF entirely, then collapse any remaining Unicode control chars to a
// space, before interpolating untrusted values into logs. The empty-string
// replacement on /[\r\n]/ is the exact form CodeQL recognises as a
// log-injection barrier (StringReplaceCall.replaces(s, "") with s matching \n).
const cleanLog = (v: unknown) =>
  String(v ?? '').replace(/[\r\n]/g, '').replace(/\p{Cc}/gu, ' ');

/** A webhook signed longer ago than this, or this far ahead of the clock, is refused: a captured one cannot be replayed later. */
const MAX_SKEW_MS = 5 * 60_000;

/** Whether `signature` is `sha256=` and the hex HMAC-SHA256 of `message` under `secret`, compared in constant time. */
export function signatureMatches(secret: string, message: Buffer, signature: unknown): boolean {
  if (!secret || typeof signature !== 'string') return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(message).digest('hex')}`);
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

const isRecent = (ms: number) => Number.isFinite(ms) && Math.abs(Date.now() - ms) <= MAX_SKEW_MS;

/** A request with the bytes it came with, which the signatures are computed over. */
type RawRequest = express.Request & { rawBody?: Buffer };

// ─── Configuration ────────────────────────────────────────────────────────

export interface ChatwootBridgeConfig {
  /** MultiWA API base URL, with its /api/v1 */
  multiwaUrl: string;
  /** MultiWA API key (messages:write) */
  multiwaApiKey: string;
  /** MultiWA Profile ID */
  multiwaProfileId: string;
  /** The `secret` of the MultiWA webhook that posts to /webhook/multiwa, which signs X-MultiWA-Signature */
  multiwaWebhookSecret: string;
  /** Chatwoot API base URL */
  chatwootUrl: string;
  /** Chatwoot API access token (user or agent bot) */
  chatwootAccessToken: string;
  /** Chatwoot Account ID */
  chatwootAccountId: number;
  /** Chatwoot Inbox ID for WhatsApp */
  chatwootInboxId: number;
  /** The secret of the Chatwoot webhook that posts to /webhook/chatwoot, which signs X-Chatwoot-Signature */
  chatwootWebhookSecret: string;
  /** Port to listen on (0: any free port) */
  port?: number;
}

// ─── Chatwoot Bridge Class ────────────────────────────────────────────────

export class ChatwootBridge {
  private config: ChatwootBridgeConfig;
  private multiwaClient: AxiosInstance;
  private chatwootClient: AxiosInstance;
  private app: express.Application;

  constructor(config: ChatwootBridgeConfig) {
    if (!config.multiwaWebhookSecret || !config.chatwootWebhookSecret) {
      throw new Error(
        'Set MULTIWA_WEBHOOK_SECRET and CHATWOOT_WEBHOOK_SECRET: without them, anyone who reaches the bridge could send WhatsApp messages from your number',
      );
    }
    this.config = config;

    this.multiwaClient = axios.create({
      baseURL: config.multiwaUrl,
      headers: { 'x-api-key': config.multiwaApiKey },
    });

    this.chatwootClient = axios.create({
      baseURL: `${config.chatwootUrl}/api/v1/accounts/${config.chatwootAccountId}`,
      headers: { api_access_token: config.chatwootAccessToken },
    });

    this.app = express();
    this.app.use(express.json({ verify: (req, _res, buf) => { (req as RawRequest).rawBody = buf; } }));
    this.setupRoutes();
  }

  private setupRoutes() {
    // Webhook from MultiWA: incoming WhatsApp messages. MultiWA signs the raw body, which says when it was sent.
    this.app.post('/webhook/multiwa', async (req, res) => {
      const raw = (req as RawRequest).rawBody;
      if (!raw || !signatureMatches(this.config.multiwaWebhookSecret, raw, req.get('x-multiwa-signature')) || !isRecent(Date.parse(req.body?.timestamp))) {
        res.status(401).json({ error: 'Invalid or expired signature' });
        return;
      }
      try {
        await this.handleMultiwaWebhook(req.body);
        res.json({ success: true });
      } catch (error) {
        console.error('[Bridge] Error handling MultiWA webhook:', error);
        res.status(500).json({ error: 'Internal error' });
      }
    });

    // Webhook from Chatwoot: agent replies. Chatwoot signs "<X-Chatwoot-Timestamp>.<raw body>".
    this.app.post('/webhook/chatwoot', async (req, res) => {
      const raw = (req as RawRequest).rawBody;
      const timestamp = req.get('x-chatwoot-timestamp') ?? '';
      const signed =
        !!raw &&
        /^\d+$/.test(timestamp) &&
        signatureMatches(this.config.chatwootWebhookSecret, Buffer.concat([Buffer.from(`${timestamp}.`), raw]), req.get('x-chatwoot-signature'));
      if (!signed || !isRecent(Number(timestamp) * 1000)) {
        res.status(401).json({ error: 'Invalid or expired signature' });
        return;
      }
      try {
        await this.handleChatwootWebhook(req.body);
        res.json({ success: true });
      } catch (error) {
        console.error('[Bridge] Error handling Chatwoot webhook:', error);
        res.status(500).json({ error: 'Internal error' });
      }
    });

    // Health check
    this.app.get('/health', (_req, res) => {
      res.json({ status: 'ok', bridge: 'multiwa-chatwoot' });
    });
  }

  /**
   * Handle incoming MultiWA webhook (WhatsApp message received).
   * Creates or finds a Chatwoot conversation and adds the message.
   */
  private async handleMultiwaWebhook(payload: any) {
    const { event, data } = payload;
    if (event !== 'message.received' || typeof data?.from !== 'string') return;

    const { from, body, type } = data;
    const phoneNumber = from.replace('@c.us', '').replace('@s.whatsapp.net', '');

    // 1. Find or create contact in Chatwoot
    const contact = await this.findOrCreateChatwootContact(phoneNumber, data.pushName);

    // 2. Find or create conversation
    const conversation = await this.findOrCreateConversation(contact.id);

    // 3. Create message in conversation
    const content = type === 'text' ? body : `[${type}] ${body || 'Media message'}`;
    await this.chatwootClient.post(
      `/conversations/${conversation.id}/messages`,
      {
        content,
        message_type: 'incoming',
        private: false,
      }
    );

    console.log(`[Bridge] MultiWA → Chatwoot: ${cleanLog(phoneNumber)} → Conv #${cleanLog(conversation.id)}`);
  }

  /**
   * Handle Chatwoot webhook (agent sends reply).
   * Forwards the message to WhatsApp via MultiWA.
   */
  private async handleChatwootWebhook(payload: any) {
    const { event, message_type, content, conversation } = payload;

    // Only an agent's reply in the WhatsApp inbox: never a private note, which is for the agents' eyes only, nor a
    // reply in another of the account's inboxes.
    if (event !== 'message_created' || message_type !== 'outgoing' || payload.private) return;
    if (!content || !conversation || conversation.inbox_id !== this.config.chatwootInboxId) return;

    // Get contact phone from conversation
    const phone = conversation.meta?.sender?.phone_number;
    if (!phone) {
      console.warn('[Bridge] No phone number in Chatwoot conversation');
      return;
    }

    // Send via MultiWA
    const jid = phone.replace('+', '') + '@s.whatsapp.net';
    await this.multiwaClient.post('/messages/text', {
      profileId: this.config.multiwaProfileId,
      to: jid,
      text: content,
    });

    console.log(`[Bridge] Chatwoot → MultiWA: Conv #${cleanLog(conversation.id)} → ${cleanLog(phone)}`);
  }

  private async findOrCreateChatwootContact(phone: string, name?: string) {
    // Search existing contacts
    const { data: searchResult } = await this.chatwootClient.get(
      `/contacts/search?q=${phone}&include_contacts=true`
    );
    if (searchResult?.payload?.length > 0) {
      return searchResult.payload[0];
    }

    // Create new contact
    const { data: newContact } = await this.chatwootClient.post('/contacts', {
      name: name || phone,
      phone_number: `+${phone}`,
      inbox_id: this.config.chatwootInboxId,
    });
    return newContact.payload?.contact || newContact;
  }

  private async findOrCreateConversation(contactId: number) {
    // List conversations for contact
    const { data: convResponse } = await this.chatwootClient.get(
      `/contacts/${contactId}/conversations`
    );
    const openConv = convResponse?.payload?.find(
      (c: any) => c.status === 'open' && c.inbox_id === this.config.chatwootInboxId
    );
    if (openConv) return openConv;

    // Create new conversation
    const { data: newConv } = await this.chatwootClient.post('/conversations', {
      contact_id: contactId,
      inbox_id: this.config.chatwootInboxId,
      status: 'open',
    });
    return newConv;
  }

  /** Start the bridge server */
  start(): Server {
    const port = this.config.port ?? 3100;
    return this.app.listen(port, () => {
      console.log(`[MultiWA ↔ Chatwoot Bridge] Running on port ${port}`);
      console.log(`  MultiWA webhook: POST http://localhost:${port}/webhook/multiwa`);
      console.log(`  Chatwoot webhook: POST http://localhost:${port}/webhook/chatwoot`);
    });
  }
}

// ─── CLI Entry Point ──────────────────────────────────────────────────────

if (require.main === module) {
  const config: ChatwootBridgeConfig = {
    multiwaUrl: process.env.MULTIWA_URL || 'http://localhost:3333/api/v1',
    multiwaApiKey: process.env.MULTIWA_API_KEY || '',
    multiwaProfileId: process.env.MULTIWA_PROFILE_ID || '',
    multiwaWebhookSecret: process.env.MULTIWA_WEBHOOK_SECRET || '',
    chatwootUrl: process.env.CHATWOOT_URL || 'http://localhost:3000',
    chatwootAccessToken: process.env.CHATWOOT_ACCESS_TOKEN || '',
    chatwootAccountId: parseInt(process.env.CHATWOOT_ACCOUNT_ID || '1'),
    chatwootInboxId: parseInt(process.env.CHATWOOT_INBOX_ID || '1'),
    chatwootWebhookSecret: process.env.CHATWOOT_WEBHOOK_SECRET || '',
    port: parseInt(process.env.BRIDGE_PORT || '3100'),
  };

  const bridge = new ChatwootBridge(config);
  bridge.start();
}
