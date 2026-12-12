// RuleEngineService and the profile's bot: one answer per message. A message an automation rule answered never reaches
// the bot; one no rule answered goes to the reply webhook, then to the AI hook with the profile's prompt and model. The
// worker's copy of the rule engine has the same specs (apps/worker/src/engine/rule-engine.service.spec.ts).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// safeFetch's check on the address dialed has its own spec (safe-fetch.spec.ts); here the URL check runs, and the
// stubbed global fetch answers.
vi.mock('../../../../../packages/engine-runtime/src/webhook-safety', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../../packages/engine-runtime/src/webhook-safety')>();
  return { ...real, safeFetch: async (url: string, init?: RequestInit, opts?: { allowPrivate?: boolean }) => fetch(await real.assertWebhookUrlSafe(url, opts), init) };
});
vi.mock('@multiwa/database', () => ({
  prisma: {
    automation: { findMany: vi.fn() },
    contact: { findFirst: vi.fn() },
    message: { findMany: vi.fn() },
    profile: { findUnique: vi.fn() },
    conversation: { findUnique: vi.fn() },
  },
}));

// Keep @multiwa/engines -> baileys -> libsignal (an optional native dep) out of the import graph.
vi.mock('../profiles/engine-manager.service', () => ({ EngineManagerService: class {} }));

import { prisma } from '@multiwa/database';
import { RuleEngineService } from './rule-engine.service';

const MESSAGE = {
  profileId: 'p1',
  conversationId: 'c1',
  senderJid: '628123456789@s.whatsapp.net',
  senderName: 'Ana',
  messageType: 'text',
  content: { text: 'Is the store open?' },
  timestamp: new Date(),
  isGroup: false,
  isNewContact: false,
};

const fetchMock = vi.fn();
const sendText = vi.fn();
const generateAutoReply = vi.fn();

function engine(rules: object[]) {
  vi.mocked(prisma.automation.findMany).mockResolvedValue(
    rules.map((action, i) => ({ id: `a${i}`, triggerType: 'all', triggerConfig: {}, conditions: [], actions: [action] })) as any,
  );
  const automationService = {
    checkCooldown: vi.fn().mockResolvedValue(true),
    checkDailyLimit: vi.fn().mockResolvedValue(true),
    incrementTrigger: vi.fn().mockResolvedValue(undefined),
  };
  const aiService = { isConfigured: () => true, generateAutoReply };
  return new RuleEngineService(automationService as any, { sendText } as any, aiService as any, {} as any);
}

beforeEach(() => {
  delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
  vi.mocked(prisma.contact.findFirst).mockReset().mockResolvedValue(null);
  vi.mocked(prisma.message.findMany).mockReset().mockResolvedValue([]);
  vi.mocked(prisma.conversation.findUnique).mockReset().mockResolvedValue({ assignedUserId: null } as any);
  vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue({
    settings: { replyWebhook: { url: 'https://8.8.8.8/reply', enabled: true }, aiHook: { enabled: true, prompt: 'Be brief.', model: 'gpt-4o' } },
  } as any);
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  vi.stubGlobal('fetch', fetchMock);
  sendText.mockReset().mockResolvedValue({ success: true, status: 'sent' });
  generateAutoReply.mockReset().mockResolvedValue({ success: true, content: 'Open until 9.' });
});
afterEach(() => vi.unstubAllGlobals());

describe('RuleEngineService: one answer per message', () => {
  it('a message a rule answered never reaches the bot', async () => {
    const results = await engine([{ type: 'reply', message: 'Hello!' }]).processMessage(MESSAGE);

    expect(results).toEqual([{ action: 'reply', success: true, data: { message: 'Hello!' } }]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(generateAutoReply).not.toHaveBeenCalled();
  });

  it("one no rule answered goes to the webhook, then to the AI hook with the profile's prompt and model", async () => {
    const results = await engine([{ type: 'add_tag', tags: ['asked'] }]).processMessage(MESSAGE);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(generateAutoReply).toHaveBeenCalledWith('Is the store open?', expect.objectContaining({ customPrompt: 'Be brief.', model: 'gpt-4o' }));
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'p1', to: MESSAGE.senderJid, text: 'Open until 9.' }));
    expect(results.map((r) => [r.action, r.success])).toEqual([['add_tag', true], ['ai_reply', true]]);
  });
});
