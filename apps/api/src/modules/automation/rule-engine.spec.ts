// The automation rules (packages/engine-runtime/src/rule-engine.ts), through the API's binding; the worker binds the
// same class. No rule runs in a group, nor in a chat that has an assignee. A rule's cooldown is per contact; a condition the engine cannot check keeps the rule from running; the
// conditions the Flow Builder saves hold; the webhook action names its rule; the API refuses a type the engine does
// not run, and keeps the fields it reads.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

// safeFetch's check on the address dialed has its own spec (safe-fetch.spec.ts); here the URL check runs, and the
// stubbed global fetch answers.
vi.mock('../../../../../packages/engine-runtime/src/webhook-safety', async (importOriginal) => {
  const real = await importOriginal<typeof import('@multiwa/engine-runtime')>();
  return { ...real, safeFetch: async (url: string, init?: RequestInit, opts?: { allowPrivate?: boolean }) => fetch(await real.assertWebhookUrlSafe(url, opts), init) };
});
vi.mock('@multiwa/database', () => ({
  prisma: {
    automation: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    contact: { findFirst: vi.fn(), update: vi.fn() },
    message: { findMany: vi.fn() },
    knowledgeChunk: { findMany: vi.fn() },
    profile: { findUnique: vi.fn() },
    conversation: { findUnique: vi.fn(), update: vi.fn() },
    user: { findFirst: vi.fn() },
  },
}));

// Keep @multiwa/engines -> baileys -> libsignal (an optional native dep) out of the import graph.
vi.mock('../profiles/engine-manager.service', () => ({ EngineManagerService: class {} }));

import { prisma } from '@multiwa/database';
import { RuleEngineService } from './rule-engine.service';
import { CreateAutomationDto } from './dto';

const ANA = '628111@s.whatsapp.net';
const BUDI = '628222@s.whatsapp.net';

const message = (over: Partial<Record<string, unknown>> = {}) => ({
  profileId: 'p1',
  conversationId: 'c1',
  senderJid: ANA,
  senderName: 'Ana',
  messageType: 'text',
  content: { text: 'hello there' },
  timestamp: new Date(),
  isGroup: false,
  isNewContact: false,
  ...over,
}) as any;

const sendText = vi.fn();
const fetchMock = vi.fn();
const sends = Object.fromEntries(
  ['sendImage', 'sendDocument', 'sendPoll', 'sendAudio', 'sendVideo', 'sendLocation', 'sendContact'].map((name) => [name, vi.fn()]),
);
const ai = { isConfigured: vi.fn(), generateAutoReply: vi.fn() };
const sendPresenceUpdate = vi.fn();

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'a1', triggerType: 'all', triggerConfig: {}, conditions: [], actions: [{ type: 'reply', message: 'Hi {{name}}' }],
  cooldownSecs: null, maxTriggersPerDay: null, stats: {}, ...over,
});

function engine(over: Record<string, unknown>, ...more: Record<string, unknown>[]) {
  vi.mocked(prisma.automation.findMany).mockResolvedValue([rule(over), ...more.map(rule)] as any);
  return new RuleEngineService({ sendText, ...sends } as any, ai as any, { getEngine: () => ({ sendPresenceUpdate }) } as any);
}

beforeEach(() => {
  sendText.mockReset().mockResolvedValue({ success: true, status: 'sent' });
  for (const send of Object.values(sends)) send.mockReset().mockResolvedValue({ success: true, status: 'sent' });
  ai.isConfigured.mockReset().mockReturnValue(false);
  ai.generateAutoReply.mockReset();
  sendPresenceUpdate.mockReset().mockResolvedValue(undefined);
  vi.mocked(prisma.contact.update).mockReset().mockResolvedValue({} as any);
  vi.mocked(prisma.conversation.update).mockReset().mockResolvedValue({} as any);
  vi.mocked(prisma.user.findFirst).mockReset().mockResolvedValue({ name: 'Rina' } as any);
  vi.mocked(prisma.message.findMany).mockReset().mockResolvedValue([]);
  vi.mocked(prisma.knowledgeChunk.findMany).mockReset().mockResolvedValue([]);
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, body: null });
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(prisma.automation.findUnique).mockReset().mockResolvedValue({ id: 'a1', stats: {} } as any);
  vi.mocked(prisma.automation.update).mockReset().mockResolvedValue({} as any);
  vi.mocked(prisma.contact.findFirst).mockReset().mockResolvedValue(null);
  // No reply webhook and no AI hook: only the rules answer.
  vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue(null);
  vi.mocked(prisma.conversation.findUnique).mockReset().mockResolvedValue({ assignedUserId: null } as any);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('where no rule runs', () => {
  it('in a group: the rules are not even read', async () => {
    const rules = engine({});
    vi.mocked(prisma.automation.findMany).mockClear();
    expect(await rules.processMessage(message({ isGroup: true }))).toEqual([]);
    expect(prisma.automation.findMany).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('in a chat that has an assignee: a person answers there', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ assignedUserId: 'u1' } as any);
    expect(await engine({}).processMessage(message())).toEqual([]);
    expect(prisma.conversation.findUnique).toHaveBeenCalledWith({
      where: { id: 'c1' },
      select: { assignedUserId: true, profile: { select: { workspace: { select: { organization: { select: { timezone: true } } } } } } },
    });
    expect(sendText).not.toHaveBeenCalled();
    expect(prisma.automation.update).not.toHaveBeenCalled(); // no run counted
  });

  it('a profile with no rule and no bot costs no read of the chat', async () => {
    vi.mocked(prisma.automation.findMany).mockResolvedValue([]);
    const rules = new RuleEngineService({ sendText, ...sends } as any, ai as any, { getEngine: () => ({ sendPresenceUpdate }) } as any);
    expect(await rules.processMessage(message())).toEqual([]);
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });
});

describe("a rule's cooldown", () => {
  it('holds the rule back for the contact it answered, not for the others', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-12T03:00:00Z'));
    const rules = engine({ cooldownSecs: 60 });

    await rules.processMessage(message());
    await rules.processMessage(message({ senderJid: BUDI }));
    await rules.processMessage(message());
    expect(sendText.mock.calls.map(([dto]) => dto.to)).toEqual([ANA, BUDI]);

    vi.setSystemTime(new Date('2026-12-12T03:01:00Z'));
    await rules.processMessage(message());
    expect(sendText.mock.calls.map(([dto]) => dto.to)).toEqual([ANA, BUDI, ANA]);
  });

  it('runs the rule once for two messages at once from one contact', async () => {
    const rules = engine({ cooldownSecs: 60 });
    await Promise.all([rules.processMessage(message()), rules.processMessage(message())]);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it('counts each run in the rule stats', async () => {
    await engine({}).processMessage(message());
    expect(prisma.automation.update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { stats: expect.objectContaining({ triggerCount: 1, todayCount: 1 }) },
    });
  });
});

describe("a rule's conditions", () => {
  const runs = async (conditions: object[], over?: Partial<Record<string, unknown>>) => {
    sendText.mockClear();
    await engine({ conditions }).processMessage(message(over));
    return sendText.mock.calls.length === 1;
  };

  it('a condition the engine cannot check keeps the rule from running', async () => {
    expect(await runs([{ type: 'sender_name', value: 'Ana' }])).toBe(false);
  });

  it("message_type takes the types from value, as the Flow Builder saves them, or from types", async () => {
    expect(await runs([{ type: 'message_type', value: 'image' }], { messageType: 'image' })).toBe(true);
    expect(await runs([{ type: 'message_type', value: 'image' }])).toBe(false);
    expect(await runs([{ type: 'message_type', types: ['text', 'image'] }])).toBe(true);
  });

  it("is_group with the Flow Builder's value 'group' never holds, as no rule runs in a group; value false is a private chat", async () => {
    expect(await runs([{ type: 'is_group', value: 'group' }], { isGroup: true })).toBe(false);
    expect(await runs([{ type: 'is_group', value: 'group' }])).toBe(false);
    expect(await runs([{ type: 'is_group', value: false }])).toBe(true);
  });

  it('message_matches tests its regex on the text', async () => {
    expect(await runs([{ type: 'message_matches', value: '^hello\\b' }])).toBe(true);
    expect(await runs([{ type: 'message_matches', value: '^order #\\d+' }])).toBe(false);
  });

  // The Flow Builder's condition fields.
  it("match_text and message_matches test the sender's name or number when their field says so", async () => {
    expect(await runs([{ type: 'match_text', field: 'sender.name', operator: 'equals', value: 'ana' }])).toBe(true);
    expect(await runs([{ type: 'match_text', field: 'sender.name', operator: 'contains', value: 'hello' }])).toBe(false);
    expect(await runs([{ type: 'match_text', field: 'sender.phone', operator: 'startsWith', value: '62811' }])).toBe(true);
    expect(await runs([{ type: 'message_matches', field: 'sender.phone', value: '^628\\d+1$' }])).toBe(true);
    expect(await runs([{ type: 'message_matches', field: 'sender.phone', value: '^hello' }])).toBe(false);
    expect(await runs([{ type: 'match_text', field: 'message.text', value: 'hello' }])).toBe(true);
  });

  // The Flow Builder's No branch.
  it('a negated condition holds when the condition does not, and one the engine cannot check fails either way', async () => {
    expect(await runs([{ type: 'is_group', negate: true }])).toBe(true);
    expect(await runs([{ type: 'is_group', negate: true }], { isGroup: true })).toBe(false);
    expect(await runs([{ type: 'match_text', operator: 'startsWith', value: 'hello', negate: true }])).toBe(false);
    expect(await runs([{ type: 'message_type', types: ['image'], negate: true }])).toBe(true);
    expect(await runs([{ type: 'sender_name', value: 'Ana', negate: true }])).toBe(false);
  });
});

describe('the webhook action', () => {
  it('names the rule that ran it', async () => {
    await engine({ actions: [{ type: 'webhook', url: 'https://8.8.8.8/hook' }] }).processMessage(message());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).automation).toEqual({ id: 'a1' });
  });
});

describe('CreateAutomationDto', () => {
  const errorsFor = async (body: Record<string, unknown>) =>
    validate(plainToInstance(CreateAutomationDto, { profileId: 'p1', name: 'r', triggerType: 'all', triggerConfig: {}, actions: [{ type: 'reply', message: 'hi' }], ...body }), { whitelist: true });

  it('refuses a condition or an action of a type the engine does not run', async () => {
    expect(await errorsFor({ conditions: [{ type: 'sender_name' }] })).not.toEqual([]);
    expect(await errorsFor({ actions: [{ type: 'send_text', message: 'hi' }] })).not.toEqual([]);
    expect(await errorsFor({ conditions: [{ type: 'message_matches', value: '^hi' }] })).toEqual([]);
  });

  it("keeps the fields the engine reads: ai_reply's model, typing, and message_type's types", async () => {
    const dto = plainToInstance(CreateAutomationDto, {
      profileId: 'p1', name: 'r', triggerType: 'all', triggerConfig: {},
      conditions: [{ type: 'message_type', types: ['image'] }],
      actions: [{ type: 'ai_reply', model: 'gpt-4o-mini', simulateTyping: true, typingDuration: 2 }],
    });
    expect(await validate(dto, { whitelist: true })).toEqual([]);
    expect(dto.actions[0]).toMatchObject({ model: 'gpt-4o-mini', simulateTyping: true, typingDuration: 2 });
    expect(dto.conditions?.[0]).toMatchObject({ types: ['image'] });
  });

  it("keeps a condition's negate, which the Flow Builder's No branch saves", async () => {
    const dto = plainToInstance(CreateAutomationDto, {
      profileId: 'p1', name: 'r', triggerType: 'all', triggerConfig: {},
      conditions: [{ type: 'is_group', negate: true }], actions: [{ type: 'reply', message: 'hi' }],
    });
    expect(await validate(dto, { whitelist: true })).toEqual([]);
    expect(dto.conditions?.[0]).toMatchObject({ negate: true });
    expect(await errorsFor({ conditions: [{ type: 'is_group', negate: 'yes' }] })).not.toEqual([]);
  });
});

describe('the triggers', () => {
  const fires = async (triggerType: string, triggerConfig: object, over?: Partial<Record<string, unknown>>) => {
    sendText.mockClear();
    await engine({ triggerType, triggerConfig }).processMessage(message(over));
    return sendText.mock.calls.length === 1;
  };

  it.each([
    ['exact', 'hello there', true], ['exact', 'hello', false],
    ['startsWith', 'hello', true], ['endsWith', 'there', true], ['endsWith', 'hello', false],
    ['word', 'there', true], ['word', 'her', false], ['contains', 'lo th', true], [undefined, 'lo th', true],
  ])('keyword %s %j: %s', async (matchMode, keyword, expected) => {
    expect(await fires('keyword', { keywords: [keyword], matchMode })).toBe(expected);
  });

  it('a blank keyword matches no message', async () => {
    expect(await fires('keyword', { keywords: [''] })).toBe(false);
    expect(await fires('keyword', { keywords: [' '] })).toBe(false);
    expect(await fires('keyword', { keywords: [' ', 'hello'] })).toBe(true);
  });

  it('keyword compares with case when told to', async () => {
    expect(await fires('keyword', { keywords: ['Hello'], caseSensitive: true })).toBe(false);
    expect(await fires('keyword', { keywords: ['Hello'], caseSensitive: false })).toBe(true);
    expect(await fires('keyword', { keywords: ['There'], matchMode: 'word', caseSensitive: true })).toBe(false);
  });

  it('regex, new_contact, message_type, the aliases of all, and a trigger nothing runs', async () => {
    expect(await fires('regex', { pattern: '^HELLO' })).toBe(true);
    expect(await fires('regex', { pattern: '^HELLO', flags: 's' })).toBe(false);
    expect(await fires('new_contact', {})).toBe(false);
    expect(await fires('new_contact', {}, { isNewContact: true })).toBe(true);
    expect(await fires('message_type', { types: ['image'] }, { messageType: 'image' })).toBe(true);
    expect(await fires('message_type', {})).toBe(false);
    expect(await fires('all_messages', {})).toBe(true);
    expect(await fires('message.received', {})).toBe(true);
    expect(await fires('schedule', {})).toBe(false);
  });
});

describe('more conditions', () => {
  const runs = async (conditions: object[], over?: Partial<Record<string, unknown>>) => {
    sendText.mockClear();
    await engine({ conditions }).processMessage(message(over));
    return sendText.mock.calls.length === 1;
  };

  it.each([
    ['equals', 'HELLO THERE', true], ['equals', 'hello', false], ['not_equals', 'hello', true],
    ['not_contains', 'bye', true], ['not_contains', 'hello', false], ['startsWith', 'hello', true],
    ['endsWith', 'there', true], ['contains', 'lo th', true], ['other', 'lo th', true], [undefined, 'nope', false],
  ])('match_text %s %j: %s', async (operator, value, expected) => {
    expect(await runs([{ type: 'match_text', operator, value }])).toBe(expected);
  });

  it('match_text compares with case when told to', async () => {
    expect(await runs([{ type: 'match_text', operator: 'equals', value: 'HELLO THERE', caseSensitive: true }])).toBe(false);
  });

  it('not_group and is_private hold in a private chat only', async () => {
    expect(await runs([{ type: 'not_group' }])).toBe(true);
    expect(await runs([{ type: 'is_private' }], { isGroup: true })).toBe(false);
  });

  it("time_range and day_of_week read the clock of the profile's organization's time zone", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T03:30:00Z')); // Monday 10:30 in Jakarta; Sunday 22:30 in New York
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue({
      assignedUserId: null, profile: { workspace: { organization: { timezone: 'America/New_York' } } },
    } as any);
    expect(await runs([{ type: 'time_range', startHour: 22, endHour: 23 }])).toBe(true);
    expect(await runs([{ type: 'time_range', startHour: 9, endHour: 17 }])).toBe(false);
    expect(await runs([{ type: 'day_of_week', days: [0] }])).toBe(true);
    expect(await runs([{ type: 'day_of_week', days: [1, 2] }])).toBe(false);
  });

  it('time_range and day_of_week read Asia/Jakarta for a profile outside any organization', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T03:30:00Z')); // Monday 10:30 in Jakarta
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ assignedUserId: null, profile: { workspace: null } } as any);
    expect(await runs([{ type: 'time_range', startHour: 9, endHour: 17 }])).toBe(true);
    expect(await runs([{ type: 'time_range', startHour: 11, endHour: 17 }])).toBe(false);
    expect(await runs([{ type: 'day_of_week', days: [1, 2] }])).toBe(true);
    expect(await runs([{ type: 'day_of_week', days: [0] }])).toBe(false);
  });

  it("contact_tag holds when the sender's contact has one of the tags", async () => {
    vi.mocked(prisma.contact.findFirst).mockResolvedValue({ id: 'k1', tags: ['vip'] } as any);
    expect(await runs([{ type: 'contact_tag', tags: ['vip', 'lead'] }])).toBe(true);
    expect(await runs([{ type: 'contact_tag', tags: ['lead'] }])).toBe(false);
    vi.mocked(prisma.contact.findFirst).mockResolvedValue(null);
    expect(await runs([{ type: 'contact_tag', tags: ['vip'] }])).toBe(false);
  });
});

describe('the daily limit and the order of the rules', () => {
  it('skips a rule that ran maxTriggersPerDay times today, and runs one whose count is from another day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-12T03:00:00Z'));
    await engine({ maxTriggersPerDay: 2, stats: { lastTriggered: '2026-12-12T02:00:00Z', todayCount: 2 } }).processMessage(message());
    expect(sendText).not.toHaveBeenCalled();
    await engine({ maxTriggersPerDay: 2, stats: { lastTriggered: '2026-12-10T02:00:00Z', todayCount: 2 } }).processMessage(message());
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("counts the runs of the organization's day: one at 23:00 in New York was yesterday's by 00:30", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T05:30:00Z')); // 00:30 in New York, 12:30 in Jakarta
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue({
      assignedUserId: null, profile: { workspace: { organization: { timezone: 'America/New_York' } } },
    } as any);
    const lastNight = { lastTriggered: '2026-12-14T04:00:00Z', todayCount: 2, triggerCount: 9 }; // 23:00 in New York
    vi.mocked(prisma.automation.findUnique).mockResolvedValue({ id: 'a1', stats: lastNight } as any);
    await engine({ maxTriggersPerDay: 2, stats: lastNight }).processMessage(message());
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(prisma.automation.update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { stats: { triggerCount: 10, lastTriggered: '2026-12-14T05:30:00.000Z', todayCount: 1 } },
    });
  });

  it('stop_processing keeps the later rules from running', async () => {
    await engine({ actions: [{ type: 'stop_processing' }] }, { id: 'a2' }).processMessage(message());
    expect(sendText).not.toHaveBeenCalled();
    await engine({ actions: [{ type: 'delay', seconds: 0 }] }, { id: 'a2' }).processMessage(message());
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it('still answers when the run cannot be counted', async () => {
    vi.mocked(prisma.automation.update).mockRejectedValue(new Error('deadlock'));
    expect(await engine({}).processMessage(message())).toEqual([{ action: 'reply', success: true, data: { message: 'Hi Ana' } }]);
  });
});

describe('the actions', () => {
  const run = async (action: Record<string, unknown>) => (await engine({ actions: [action] }).processMessage(message()))[0];

  it.each([
    ['send_image', 'sendImage', { url: 'https://example.com/a.jpg', caption: 'For {{name}}' }, { caption: 'For Ana', url: 'https://example.com/a.jpg' }],
    ['send_document', 'sendDocument', { url: 'https://example.com/a.pdf' }, { filename: 'document' }],
    ['send_poll', 'sendPoll', { question: 'Size, {{name}}?', options: ['S', 'M'] }, { question: 'Size, Ana?', options: ['S', 'M'] }],
    ['send_audio', 'sendAudio', { url: 'https://example.com/a.mp3' }, { mimetype: 'audio/mpeg', ptt: false }],
    ['send_video', 'sendVideo', { url: 'https://example.com/a.mp4' }, { mimetype: 'video/mp4' }],
    ['send_location', 'sendLocation', { latitude: 1.1, longitude: 104 }, { latitude: 1.1, longitude: 104, name: '' }],
    ['send_contact', 'sendContact', { contactName: 'Shop', contactPhone: '62811' }, { contacts: [{ name: 'Shop', phone: '62811' }] }],
  ])('%s sends through %s, and reports a send that failed', async (type, method, fields, expected) => {
    expect(await run({ type, ...fields })).toMatchObject({ action: type, success: true });
    expect(sends[method]).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'p1', to: ANA, ...expected }));
    sends[method].mockResolvedValueOnce({ success: false });
    expect(await run({ type, ...fields })).toMatchObject({ action: type, success: false, error: expect.any(String) });
  });

  it('a send that throws fails its action, not the message', async () => {
    sendText.mockRejectedValueOnce(new Error('Client not ready'));
    expect(await run({ type: 'reply', message: 'hi' })).toEqual({ action: 'reply', success: false, error: 'Client not ready' });
  });

  it("fills in the contact's name, the phone, the message, and leaves a name it does not know", async () => {
    vi.mocked(prisma.contact.findFirst).mockResolvedValue({ id: 'k1', name: 'Ana Maria', tags: [] } as any);
    await run({ type: 'reply', message: '{{name}} {{phone}} "{{message}}" {{nope}}' });
    expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ text: 'Ana Maria 628111 "hello there" {{nope}}' }));
  });

  it("fills in the time and the date in the organization's time zone, not the server's", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T03:30:00Z')); // Monday 10:30 in Jakarta; Sunday 22:30 in New York
    try {
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({
        assignedUserId: null, profile: { workspace: { organization: { timezone: 'America/New_York' } } },
      } as any);
      await run({ type: 'reply', message: '{{time}} {{date}}' });
      expect(sendText).toHaveBeenLastCalledWith(expect.objectContaining({ text: '22.30.00 13/12/2026' }));
      await run({ type: 'reply', message: '{{time}} {{date}}' }); // an organization with no zone read: Asia/Jakarta
      expect(sendText).toHaveBeenLastCalledWith(expect.objectContaining({ text: '10.30.00 14/12/2026' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds and removes tags on the sender's contact, when the profile has one", async () => {
    vi.mocked(prisma.contact.findFirst).mockResolvedValue({ id: 'k1', tags: ['lead'] } as any);
    await run({ type: 'add_tag', tags: ['vip', 'lead'] });
    expect(prisma.contact.update).toHaveBeenLastCalledWith({ where: { id: 'k1' }, data: { tags: ['lead', 'vip'] } });
    await run({ type: 'remove_tag', tags: ['lead'] });
    expect(prisma.contact.update).toHaveBeenLastCalledWith({ where: { id: 'k1' }, data: { tags: [] } });
    vi.mocked(prisma.contact.findFirst).mockResolvedValue(null);
    expect(await run({ type: 'add_tag', tags: ['vip'] })).toMatchObject({ success: true });
    expect(prisma.contact.update).toHaveBeenCalledTimes(2);
  });

  it('assigns the chat to the agent named, and fails with no agent', async () => {
    expect(await run({ type: 'assign_agent', assignedUserId: 'u1' })).toEqual({
      action: 'assign_agent', success: true, data: { assignedUserId: 'u1', agentName: 'Rina' },
    });
    expect(prisma.conversation.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { assignedUserId: 'u1' } });
    expect(await run({ type: 'assign_agent' })).toMatchObject({ success: false });
  });

  it("assigns the chat only to an active owner, admin or member of the profile's organization", async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValue(null); // another organization's user, a viewer, or deactivated

    expect(await run({ type: 'assign_agent', assignedUserId: 'u-other-org' })).toEqual({
      action: 'assign_agent', success: false, error: 'assignedUserId is not an active owner, admin or member of this organization',
    });
    expect(prisma.conversation.update).not.toHaveBeenCalled();
    expect(prisma.user.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'u-other-org',
        isActive: true,
        role: { in: ['owner', 'admin', 'member'] },
        organization: { workspaces: { some: { profiles: { some: { id: 'p1' } } } } },
      },
      select: { name: true },
    });
  });

  it("ai_reply answers with the conversation so far and the contact's name, and fails without a key or an answer", async () => {
    expect(await run({ type: 'ai_reply' })).toEqual({ action: 'ai_reply', success: false, error: 'OpenAI API key not configured' });

    ai.isConfigured.mockReturnValue(true);
    vi.mocked(prisma.message.findMany).mockResolvedValue([
      { direction: 'outgoing', content: { text: 'We open at nine.' } },
      { direction: 'incoming', content: { text: 'When do you open?' } },
    ] as any);
    vi.mocked(prisma.contact.findFirst).mockResolvedValue({ name: 'Ana Maria' } as any);
    ai.generateAutoReply.mockResolvedValueOnce({ success: true, content: 'At nine.', usage: { total_tokens: 9 } });
    expect(await run({ type: 'ai_reply', systemPrompt: 'Be brief.', model: 'gpt-4o-mini' })).toEqual({
      action: 'ai_reply', success: true, data: { reply: 'At nine.', usage: { total_tokens: 9 } },
    });
    expect(ai.generateAutoReply).toHaveBeenCalledWith('hello there', expect.objectContaining({
      customerName: 'Ana Maria', customPrompt: 'Be brief.', model: 'gpt-4o-mini',
      previousMessages: ['Customer: When do you open?', 'Agent: We open at nine.'],
    }));

    ai.generateAutoReply.mockResolvedValueOnce({ success: false, error: 'rate limited' });
    expect(await run({ type: 'ai_reply' })).toEqual({ action: 'ai_reply', success: false, error: 'rate limited' });
  });

  // The profile's knowledge base: its best chunks for the message go with the prompt, the AI hook's reply too (it runs
  // this action). Unread, the reply still goes, without them.
  it("ai_reply gives the AI the profile's best knowledge-base chunks for the message, and answers without them when unread", async () => {
    ai.isConfigured.mockReturnValue(true);
    vi.mocked(prisma.contact.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.knowledgeChunk.findMany).mockResolvedValue([
      { content: 'Say hello there to our office team.', document: { name: 'Greetings' } },
      { content: 'Outages are reported by phone.', document: { name: 'Outages' } },
    ] as any);
    ai.generateAutoReply.mockResolvedValue({ success: true, content: 'Hello!' });
    expect(await run({ type: 'ai_reply' })).toMatchObject({ action: 'ai_reply', success: true });
    expect(prisma.knowledgeChunk.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { document: { profileId: 'p1' } } }));
    expect(ai.generateAutoReply).toHaveBeenLastCalledWith('hello there', expect.objectContaining({
      knowledgeContext: '[From: Greetings]\nSay hello there to our office team.',
    }));

    vi.mocked(prisma.knowledgeChunk.findMany).mockRejectedValueOnce(new Error('Connection terminated'));
    expect(await run({ type: 'ai_reply' })).toMatchObject({ action: 'ai_reply', success: true });
    expect(ai.generateAutoReply).toHaveBeenLastCalledWith('hello there', expect.objectContaining({ knowledgeContext: '' }));
  });

  it('a delay waits, simulateTyping shows typing first, and a type the rules do not run fails', async () => {
    expect(await run({ type: 'delay', seconds: 0.001 })).toEqual({ action: 'delay', success: true, data: { seconds: 0.001 } });
    expect(await run({ type: 'reply', message: 'hi', simulateTyping: true, typingDuration: 0.001 })).toMatchObject({ success: true });
    expect(sendPresenceUpdate).toHaveBeenCalledWith(ANA, 'composing');
    sendPresenceUpdate.mockRejectedValueOnce(new Error('page closed'));
    expect(await run({ type: 'reply', message: 'hi', simulateTyping: true, typingDuration: 0.001 })).toMatchObject({ success: true });
    expect(await run({ type: 'send_text', message: 'hi' })).toEqual({ action: 'send_text', success: false, error: 'Unknown action type' });
  });
});
