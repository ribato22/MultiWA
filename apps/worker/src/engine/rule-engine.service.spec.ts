// WorkerRuleEngineService: an automation reply that was not sent is not reported as sent.
//
// WorkerMessagesService.sendText answers a failed send with { success: false,
// status: 'failed', error } instead of throwing. The `reply` and `ai_reply` actions
// ignored that answer and returned success: true, so the inbound handler logged
// "Action reply succeeded" for a reply that never went out. The media actions
// already check it. Mirrors the API rule engine (send-soft-failure.spec.ts).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// safeFetch's check on the address dialed has its own spec (safe-fetch.spec.ts); here the URL check runs, and the
// stubbed global fetch answers.
vi.mock('../../../../packages/engine-runtime/src/webhook-safety', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../packages/engine-runtime/src/webhook-safety')>();
  return { ...real, safeFetch: async (url: string, init?: RequestInit, opts?: { allowPrivate?: boolean }) => fetch(await real.assertWebhookUrlSafe(url, opts), init) };
});
vi.mock('@multiwa/database', () => {
  const prisma = {
    automation: { findMany: vi.fn() },
    contact: { findFirst: vi.fn() },
    message: { findMany: vi.fn() },
    profile: { findUnique: vi.fn() },
    conversation: { findUnique: vi.fn() },
  };
  return { prisma, createPrismaClient: () => prisma };
});

// Keep @multiwa/engines -> baileys -> libsignal (an optional native dep) out of the import graph.
vi.mock('./engine-manager.service', () => ({ EngineManagerService: class {} }));

import { prisma } from '@multiwa/database';
import { WorkerRuleEngineService } from './rule-engine.service';

const INCOMING = {
  profileId: 'p1',
  conversationId: 'c1',
  senderJid: '628123456789@s.whatsapp.net',
  messageType: 'text',
  content: { text: 'hi' },
  timestamp: new Date(),
  isGroup: false,
  isNewContact: false,
};

const NOT_SENT = { success: false, messageId: 'm1', conversationId: 'c1', status: 'failed', error: 'Client not ready' };

function makeEngine(sendText: unknown) {
  const automationService = {
    checkCooldown: vi.fn().mockResolvedValue(true),
    checkDailyLimit: vi.fn().mockResolvedValue(true),
    incrementTrigger: vi.fn().mockResolvedValue(undefined),
  };
  const messagesService = { sendText };
  const aiService = {
    isConfigured: vi.fn().mockReturnValue(true),
    generateAutoReply: vi.fn().mockResolvedValue({ success: true, content: 'ai text' }),
  };
  return new WorkerRuleEngineService(automationService as any, messagesService as any, aiService as any, {} as any);
}

function runWithAction(action: object) {
  vi.mocked(prisma.automation.findMany).mockResolvedValue([
    { id: 'a1', triggerType: 'all', triggerConfig: {}, conditions: [], actions: [action] },
  ] as any);
}

beforeEach(() => {
  vi.mocked(prisma.automation.findMany).mockReset();
  vi.mocked(prisma.contact.findFirst).mockReset().mockResolvedValue(null);
  vi.mocked(prisma.message.findMany).mockReset().mockResolvedValue([]);
  vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue(null);
  vi.mocked(prisma.conversation.findUnique).mockReset().mockResolvedValue(null);
});

describe('WorkerRuleEngineService: a text reply that was not sent', () => {
  it('reply reports the failure, not success', async () => {
    runWithAction({ type: 'reply', message: 'hello' });
    const engine = makeEngine(vi.fn().mockResolvedValue(NOT_SENT));

    const results = await engine.processMessage(INCOMING);

    expect(results).toEqual([{ action: 'reply', success: false, error: 'Client not ready' }]);
  });

  it('ai_reply reports the failure, not success', async () => {
    runWithAction({ type: 'ai_reply' });
    const engine = makeEngine(vi.fn().mockResolvedValue(NOT_SENT));

    const results = await engine.processMessage(INCOMING);

    expect(results).toEqual([{ action: 'ai_reply', success: false, error: 'Client not ready' }]);
  });
});

// The webhook action's URL is the tenant's to choose, so the worker fetches it only past the SSRF guard, as the api does.
describe('WorkerRuleEngineService: an automation webhook', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
    fetchMock.mockReset().mockResolvedValue({ status: 200, ok: true });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['a service on the host', 'http://127.0.0.1:6379/'],
  ])('never fetches %s', async (_label, url) => {
    runWithAction({ type: 'webhook', url });

    const results = await makeEngine(vi.fn()).processMessage(INCOMING);

    expect(results).toEqual([expect.objectContaining({ action: 'webhook', success: false })]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches a public target, without following redirects', async () => {
    runWithAction({ type: 'webhook', url: 'https://8.8.8.8/hook' });

    const results = await makeEngine(vi.fn()).processMessage(INCOMING);

    expect(results).toEqual([{ action: 'webhook', success: true, data: { status: 200, ok: true } }]);
    expect(fetchMock).toHaveBeenCalledWith('https://8.8.8.8/hook', expect.objectContaining({ redirect: 'error' }));
  });
});

// One answer per message, as in the API's copy (apps/api/src/modules/automation/rule-engine-bot.spec.ts).
describe("WorkerRuleEngineService: the profile's bot", () => {
  beforeEach(() => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ assignedUserId: null } as any);
    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ settings: { aiHook: { enabled: true, prompt: 'Be brief.', model: 'gpt-4o' } } } as any);
  });

  it('never answers a message a rule answered', async () => {
    runWithAction({ type: 'reply', message: 'Hello!' });
    const sendText = vi.fn().mockResolvedValue({ success: true });

    const results = await makeEngine(sendText).processMessage(INCOMING);

    expect(results).toEqual([{ action: 'reply', success: true, data: { message: 'Hello!' } }]);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("answers one no rule answered with the AI hook's prompt and model", async () => {
    vi.mocked(prisma.automation.findMany).mockResolvedValue([]);
    const sendText = vi.fn().mockResolvedValue({ success: true });
    const engine = makeEngine(sendText);

    const results = await engine.processMessage(INCOMING);

    expect(results).toEqual([expect.objectContaining({ action: 'ai_reply', success: true })]);
    expect((engine as any).aiService.generateAutoReply).toHaveBeenCalledWith('hi', expect.objectContaining({ customPrompt: 'Be brief.', model: 'gpt-4o' }));
    expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ text: 'ai text' }));
  });
});
