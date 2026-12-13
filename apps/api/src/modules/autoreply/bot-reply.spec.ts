// The profile's bot (engine-runtime's botReply): its reply webhook, then its AI hook, on a message no automation rule
// answered. The first reply sent ends it; neither answers in a group or in a chat with an assignee. The reply webhook's
// URL passes the real SSRF guard before any fetch (literal IPs: no DNS); fetch itself is stubbed.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// safeFetch's check on the address dialed has its own spec (safe-fetch.spec.ts); here the URL check runs, and the
// stubbed global fetch answers.
vi.mock('../../../../../packages/engine-runtime/src/webhook-safety', async (importOriginal) => {
  const real = await importOriginal<typeof import('@multiwa/engine-runtime')>();
  return { ...real, safeFetch: async (url: string, init?: RequestInit, opts?: { allowPrivate?: boolean }) => fetch(await real.assertWebhookUrlSafe(url, opts), init) };
});
vi.mock('@multiwa/database', () => ({
  prisma: {
    profile: { findUnique: vi.fn() },
    conversation: { findUnique: vi.fn() },
  },
}));

import { prisma } from '@multiwa/database';
import { botReply, answered, type BotMessage } from '@multiwa/engine-runtime';

const HOOK = 'https://8.8.8.8/reply';
const MESSAGE: BotMessage = {
  profileId: 'p1',
  conversationId: 'c1',
  senderJid: '628123456789@s.whatsapp.net',
  senderName: 'Ana',
  messageType: 'text',
  content: { text: 'Is the store open?' },
  timestamp: new Date('2026-12-12T03:00:00Z'),
  isGroup: false,
  isNewContact: false,
};
const AI_SENT = [{ action: 'ai_reply', success: true, data: { reply: 'Yes, until 9.' } }];

const fetchMock = vi.fn();
const sendText = vi.fn();
const aiReply = vi.fn();

function settings(s: Record<string, unknown>, assignedUserId: string | null = null) {
  vi.mocked(prisma.profile.findUnique).mockResolvedValue({ settings: s } as any);
  vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ assignedUserId } as any);
}
const both = { replyWebhook: { url: HOOK, enabled: true }, aiHook: { enabled: true, prompt: 'Be brief.', model: 'gpt-4o' } };
const run = (message: BotMessage = MESSAGE) => botReply(message, { sendText, aiReply });
/** The webhook's answer: an object as JSON, a string as it is. */
const answer = (body: unknown, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

beforeEach(() => {
  delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
  vi.mocked(prisma.profile.findUnique).mockReset();
  vi.mocked(prisma.conversation.findUnique).mockReset();
  fetchMock.mockReset().mockImplementation(async () => answer({ reply: 'Open until 9.' }));
  vi.stubGlobal('fetch', fetchMock);
  sendText.mockReset().mockResolvedValue({ success: true, status: 'sent' });
  aiReply.mockReset().mockResolvedValue(AI_SENT);
});
afterEach(() => vi.unstubAllGlobals());

describe("the profile's bot", () => {
  it("sends the webhook's reply, and does not ask the AI hook", async () => {
    settings(both);

    const results = await run();

    expect(results).toEqual([{ action: 'webhook_reply', success: true, data: { message: 'Open until 9.' } }]);
    expect(sendText).toHaveBeenCalledWith('Open until 9.');
    expect(aiReply).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(HOOK);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(init.body)).toEqual({ event: 'message.received', profileId: 'p1', message: JSON.parse(JSON.stringify(MESSAGE)) });
    expect(answered(results)).toBe(true);
  });

  it.each([
    ['an empty reply', { reply: '  ' }],
    ['an answer that is not JSON', 'Thanks!'],
  ])('leaves a message the webhook had %s for to the AI hook, with its prompt and model', async (_label, body) => {
    settings(both);
    fetchMock.mockImplementation(async () => answer(body));

    expect(await run()).toEqual(AI_SENT);
    expect(sendText).not.toHaveBeenCalled();
    expect(aiReply).toHaveBeenCalledWith({ enabled: true, prompt: 'Be brief.', model: 'gpt-4o' });
  });

  it.each([
    ['answers 500', () => fetchMock.mockImplementation(async () => answer({ reply: 'x' }, 500)), 'The reply webhook answered 500'],
    ['times out', () => fetchMock.mockRejectedValue(new Error('The operation was aborted due to timeout')), 'The operation was aborted due to timeout'],
    ['reply is not sent', () => sendText.mockResolvedValue({ success: false, error: 'Client not ready' }), 'Client not ready'],
    ['reply send throws', () => sendText.mockRejectedValue(new Error('Profile is not connected')), 'Profile is not connected'],
  ])('a webhook that %s leaves the message to the AI hook', async (_label, arrange, error) => {
    settings(both);
    arrange();

    expect(await run()).toEqual([{ action: 'webhook_reply', success: false, error }, ...AI_SENT]);
  });

  it('stops reading an answer past 1 MB, and leaves the message to the AI hook', async () => {
    settings(both);
    const encode = (text: string) => new TextEncoder().encode(text);
    const chunk = encode('x'.repeat(64 * 1024));
    let pulled = 0; // 64 KB chunks the webhook was asked for: 32 make 2 MB
    const body = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(encode('{"reply":"')),
      pull: (c) => {
        if (++pulled <= 32) return c.enqueue(chunk);
        c.enqueue(encode('"}'));
        c.close();
      },
    });
    fetchMock.mockImplementation(async () => new Response(body, { status: 200 }));

    expect(await run()).toEqual([{ action: 'webhook_reply', success: false, error: 'The reply webhook answered more than 1 MB' }, ...AI_SENT]);
    expect(sendText).not.toHaveBeenCalled();
    expect(pulled).toBeLessThanOrEqual(18);
  });

  it('never fetches a webhook on a blocked address', async () => {
    settings({ replyWebhook: { url: 'http://169.254.169.254/latest/meta-data/', enabled: true } });

    expect(await run()).toEqual([{ action: 'webhook_reply', success: false, error: expect.any(String) }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['in a group', { ...MESSAGE, isGroup: true }, null],
    ['in a chat with an assignee', MESSAGE, 'u-agent'],
  ])('stays silent %s', async (_label, message, assignee) => {
    settings(both, assignee);

    expect(await run(message)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(aiReply).not.toHaveBeenCalled();
  });

  it('the AI hook answers text only', async () => {
    settings({ aiHook: { enabled: true } });

    expect(await run({ ...MESSAGE, messageType: 'image', content: { caption: 'this one?' } })).toEqual([]);
    expect(aiReply).not.toHaveBeenCalled();
  });

  it('does nothing while both are off', async () => {
    settings({ replyWebhook: { url: HOOK, enabled: false }, aiHook: { enabled: false, prompt: 'Be brief.' } });

    expect(await run()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(aiReply).not.toHaveBeenCalled();
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });
});
