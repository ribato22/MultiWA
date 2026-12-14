// AutoreplyService: keyword autoreplies are automation rules named "Autoreply: …", quick replies are rows of their own,
// and the profile's bot (reply webhook, AI hook) is kept in its settings JSON. Before, the last three lived in the API
// process's memory: a restart lost them, and nothing ran the bot. What the bot does with them is in bot-reply.spec.ts;
// how the engine matches a keyword is in rule-engine.spec.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

vi.mock('@multiwa/database', () => ({
  prisma: {
    quickReply: { create: vi.fn(), findMany: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
    automation: { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), delete: vi.fn() },
    profile: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../profiles/profile-settings', () => ({ mergeProfileSettings: vi.fn() }));

import { prisma } from '@multiwa/database';
import { mergeProfileSettings } from '../profiles/profile-settings';
import { AutoreplyService } from './autoreply.service';
import { AiHookConfigDto, CreateAutoreplyDto, QuickReplyDto, UpdateAutoreplyDto, UpdateQuickReplyDto, WebhookReplyConfigDto } from './dto';

const service = new AutoreplyService();
const QR = { profileId: 'p1', shortcut: '/hours', title: 'Opening hours', message: 'We are open 8 to 9.' };

beforeEach(() => {
  for (const fn of Object.values(prisma.quickReply)) vi.mocked(fn).mockReset();
  for (const fn of Object.values(prisma.automation)) vi.mocked(fn).mockReset();
  vi.mocked(prisma.profile.findUnique).mockReset();
  vi.mocked(mergeProfileSettings).mockReset().mockResolvedValue({});
});

describe('keyword autoreplies', () => {
  const RULE = {
    id: 'a1',
    name: 'Autoreply: price...',
    isActive: true,
    triggerType: 'keyword',
    triggerConfig: { keywords: ['price'], matchMode: 'exact', caseSensitive: false },
  };
  const AUTOREPLY = { triggerType: 'keyword', name: { startsWith: 'Autoreply:' } };
  const updated = () => vi.mocked(prisma.automation.update).mock.lastCall?.[0];

  it('are automation rules: a keyword trigger, a text reply, a cooldown of 60 s unless told otherwise', async () => {
    await service.create({ profileId: 'p1', keywords: ['price', 'harga', 'cost', 'fee'], response: 'From $10.' });

    expect(prisma.automation.create).toHaveBeenCalledWith({
      data: {
        profileId: 'p1',
        name: 'Autoreply: price, harga, cost...',
        isActive: true,
        priority: 0,
        triggerType: 'keyword',
        triggerConfig: { keywords: ['price', 'harga', 'cost', 'fee'], matchMode: 'contains', caseSensitive: false },
        conditions: [],
        actions: [{ type: 'reply', message: 'From $10.', messageType: 'text' }],
        cooldownSecs: 60,
        stats: { triggerCount: 0, lastTriggered: null, todayCount: 0 },
      },
    });
  });

  it('keep a cooldown of 0, a match mode, private chats only, and a rule created off', async () => {
    await service.create({
      profileId: 'p1', keywords: ['price'], response: 'From $10.', cooldownSecs: 0, matchMode: 'exact', privateOnly: true, isActive: false,
    });

    expect(prisma.automation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        cooldownSecs: 0,
        isActive: false,
        triggerConfig: expect.objectContaining({ matchMode: 'exact' }),
        conditions: [{ type: 'not_group' }],
      }),
    });
  });

  it("are listed per profile, newest first, without the profile's other rules", async () => {
    await service.findAll('p1');

    expect(prisma.automation.findMany).toHaveBeenCalledWith({ where: { profileId: 'p1', ...AUTOREPLY }, orderBy: { createdAt: 'desc' } });
  });

  it('an id of another rule, or of none: 404, and nothing changes', async () => {
    vi.mocked(prisma.automation.findFirst).mockResolvedValue(null);

    await expect(service.findOne('flow1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.update('flow1', { response: 'Hi' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.toggle('flow1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.delete('flow1')).rejects.toBeInstanceOf(NotFoundException);

    expect(prisma.automation.findFirst).toHaveBeenCalledWith({ where: { id: 'flow1', ...AUTOREPLY } });
    expect(prisma.automation.update).not.toHaveBeenCalled();
    expect(prisma.automation.delete).not.toHaveBeenCalled();
  });

  it('change the match mode alone, or the keywords alone, and keep the rest of the trigger', async () => {
    vi.mocked(prisma.automation.findFirst).mockResolvedValue(RULE as any);

    await service.update('a1', { matchMode: 'startsWith' });
    expect(updated()).toEqual({
      where: { id: 'a1' },
      data: { triggerConfig: { keywords: ['price'], matchMode: 'startsWith', caseSensitive: false } },
    });

    await service.update('a1', { keywords: ['harga'] });
    expect(updated()).toEqual({
      where: { id: 'a1' },
      data: { triggerConfig: { keywords: ['harga'], matchMode: 'exact', caseSensitive: false }, name: 'Autoreply: harga...' },
    });
  });

  it('change the reply, the cooldown down to 0, the chats it answers, and whether it is on', async () => {
    vi.mocked(prisma.automation.findFirst).mockResolvedValue(RULE as any);

    await service.update('a1', { response: 'From $12.', cooldownSecs: 0, privateOnly: false, isActive: false });

    expect(updated()).toEqual({
      where: { id: 'a1' },
      data: {
        actions: [{ type: 'reply', message: 'From $12.', messageType: 'text' }],
        cooldownSecs: 0,
        conditions: [],
        isActive: false,
      },
    });
    await service.update('a1', { privateOnly: true });
    expect(updated()?.data).toEqual({ conditions: [{ type: 'not_group' }] });
  });

  it('are switched on and off, and deleted', async () => {
    vi.mocked(prisma.automation.findFirst).mockResolvedValue(RULE as any);

    await service.toggle('a1');
    expect(updated()).toEqual({ where: { id: 'a1' }, data: { isActive: false } });
    vi.mocked(prisma.automation.findFirst).mockResolvedValue({ ...RULE, isActive: false } as any);
    await service.toggle('a1');
    expect(updated()).toEqual({ where: { id: 'a1' }, data: { isActive: true } });

    expect(await service.delete('a1')).toEqual({ success: true });
    expect(prisma.automation.delete).toHaveBeenCalledWith({ where: { id: 'a1' } });
  });

  it.each([
    ['no keywords', { keywords: [] }, 'keywords'],
    ['a blank keyword: it would match every message', { keywords: ['price', ' '] }, 'keywords'],
    ['an empty reply', { response: '' }, 'response'],
    ['a cooldown below 0', { cooldownSecs: -1 }, 'cooldownSecs'],
  ])('refuse %s', async (_label, bad, property) => {
    const create = await validate(plainToInstance(CreateAutoreplyDto, { profileId: 'p1', keywords: ['price'], response: 'From $10.', ...bad }));
    const update = await validate(plainToInstance(UpdateAutoreplyDto, bad));

    expect(create.map((e) => e.property)).toEqual([property]);
    expect(update.map((e) => e.property)).toEqual([property]);
  });
});

describe('quick replies', () => {
  it('are stored, listed by shortcut and deleted in the database', async () => {
    vi.mocked(prisma.quickReply.create).mockResolvedValue({ id: 'q1', ...QR } as any);
    vi.mocked(prisma.quickReply.deleteMany).mockResolvedValue({ count: 1 });

    expect(await service.createQuickReply(QR)).toMatchObject({ id: 'q1' });
    await service.listQuickReplies('p1');
    expect(await service.deleteQuickReply('q1')).toEqual({ success: true });

    expect(prisma.quickReply.create).toHaveBeenCalledWith({ data: QR });
    expect(prisma.quickReply.findMany).toHaveBeenCalledWith({ where: { profileId: 'p1' }, orderBy: { shortcut: 'asc' } });
    expect(prisma.quickReply.deleteMany).toHaveBeenCalledWith({ where: { id: 'q1' } });
  });

  it("a profile's shortcut is taken once: 409", async () => {
    vi.mocked(prisma.quickReply.create).mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));

    await expect(service.createQuickReply(QR)).rejects.toBeInstanceOf(ConflictException);
  });

  it('one that is not there: 404', async () => {
    vi.mocked(prisma.quickReply.deleteMany).mockResolvedValue({ count: 0 });

    await expect(service.deleteQuickReply('gone')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('need a shortcut, a title and a message', async () => {
    const errors = await validate(plainToInstance(QuickReplyDto, { profileId: 'p1', shortcut: '', title: 'x'.repeat(101) }));

    expect(errors.map((e) => e.property).sort()).toEqual(['message', 'shortcut', 'title']);
  });

  it('change only the fields sent', async () => {
    vi.mocked(prisma.quickReply.update).mockResolvedValue({ id: 'q1', ...QR, title: 'Hours' } as any);

    expect(await service.updateQuickReply('q1', { title: 'Hours' })).toMatchObject({ id: 'q1', title: 'Hours' });
    expect(prisma.quickReply.update).toHaveBeenCalledWith({ where: { id: 'q1' }, data: { title: 'Hours' } });
  });

  it.each([
    ['a shortcut the profile already has: 409', 'P2002', ConflictException],
    ['one deleted meanwhile: 404', 'P2025', NotFoundException],
  ])('a change to %s', async (_label, code, error) => {
    vi.mocked(prisma.quickReply.update).mockRejectedValue(Object.assign(new Error(code), { code }));

    await expect(service.updateQuickReply('q1', { shortcut: '/hours' })).rejects.toBeInstanceOf(error);
  });

  // The dashboard's composer looks a shortcut up as it is typed after a `/`, and a space ends it. A leading `/` is the
  // documented style, so it is kept as it is.
  it('take a shortcut of one word, with or without a leading slash, in a change too', async () => {
    for (const shortcut of ['/hours', 'hours']) {
      expect(await validate(plainToInstance(QuickReplyDto, { ...QR, shortcut }))).toEqual([]);
      expect(await validate(plainToInstance(UpdateQuickReplyDto, { shortcut }))).toEqual([]);
    }
    for (const shortcut of ['/opening hours', 'hours\n', '\thours']) {
      const create = await validate(plainToInstance(QuickReplyDto, { ...QR, shortcut }));
      const update = await validate(plainToInstance(UpdateQuickReplyDto, { shortcut }));
      expect(create.map((e) => e.property)).toEqual(['shortcut']);
      expect(update.map((e) => e.property)).toEqual(['shortcut']);
    }
  });

  it('a change may leave fields out, but keeps the limits of the ones sent', async () => {
    expect(await validate(plainToInstance(UpdateQuickReplyDto, {}))).toEqual([]);

    const errors = await validate(plainToInstance(UpdateQuickReplyDto, { shortcut: 'x'.repeat(51), title: '', message: 'x'.repeat(4097) }));
    expect(errors.map((e) => e.property).sort()).toEqual(['message', 'shortcut', 'title']);
  });
});

describe("the profile's bot settings", () => {
  it("the reply webhook is kept in the profile's settings, never in its event webhook fields", async () => {
    expect(await service.configureWebhookReply('p1', 'https://example.com/reply', true)).toEqual({
      profileId: 'p1',
      webhookUrl: 'https://example.com/reply',
      enabled: true,
    });
    expect(mergeProfileSettings).toHaveBeenCalledWith('p1', { replyWebhook: { url: 'https://example.com/reply', enabled: true } });
    expect(prisma.profile.update).not.toHaveBeenCalled();

    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ settings: { replyWebhook: { url: 'https://example.com/reply', enabled: true } } } as any);
    expect(await service.getWebhookReply('p1')).toEqual({ profileId: 'p1', webhookUrl: 'https://example.com/reply', enabled: true });
    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ settings: {} } as any);
    expect(await service.getWebhookReply('p1')).toEqual({ profileId: 'p1', webhookUrl: null, enabled: false });
  });

  it('the AI hook keeps a prompt and a model; one left out is the server default', async () => {
    const dto = { profileId: 'p1', enabled: true, prompt: 'Answer for Example Store.', model: 'gpt-4o' };
    expect(await service.configureAiHook(dto)).toEqual({ provider: 'openai', ...dto });
    expect(mergeProfileSettings).toHaveBeenCalledWith('p1', { aiHook: { enabled: true, prompt: 'Answer for Example Store.', model: 'gpt-4o' } });

    expect(await service.configureAiHook({ profileId: 'p1', enabled: false })).toEqual({
      profileId: 'p1', provider: 'openai', enabled: false, prompt: null, model: null,
    });
    expect(mergeProfileSettings).toHaveBeenLastCalledWith('p1', { aiHook: { enabled: false } });

    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ settings: { aiHook: { enabled: true, model: 'gpt-4o' } } } as any);
    expect(await service.getAiHook('p1')).toEqual({ profileId: 'p1', provider: 'openai', enabled: true, prompt: null, model: 'gpt-4o' });
  });

  it('a profile that is not there: 404', async () => {
    vi.mocked(mergeProfileSettings).mockResolvedValue(null);
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(null);

    await expect(service.configureWebhookReply('gone', 'https://example.com/reply', true)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.configureAiHook({ profileId: 'gone', enabled: true })).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getWebhookReply('gone')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getAiHook('gone')).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['another provider: the hook uses the server key', { provider: 'dialogflow' }, 'provider'],
    ['a model name with spaces', { model: 'gpt 4; drop' }, 'model'],
  ])('the AI hook refuses %s', async (_label, extra, property) => {
    const errors = await validate(plainToInstance(AiHookConfigDto, { profileId: 'p1', enabled: true, ...extra }));

    expect(errors.map((e) => e.property)).toEqual([property]);
  });

  it('the reply webhook needs an http(s) URL', async () => {
    for (const webhookUrl of ['ftp://example.com/reply', 'example.com/reply']) {
      const errors = await validate(plainToInstance(WebhookReplyConfigDto, { profileId: 'p1', webhookUrl, enabled: true }));
      expect(errors.map((e) => e.property)).toEqual(['webhookUrl']);
    }
  });
});
