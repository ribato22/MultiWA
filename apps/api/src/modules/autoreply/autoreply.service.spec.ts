// AutoreplyService: quick replies are rows of their own, and the profile's bot (reply webhook, AI hook) is kept in its
// settings JSON. Before, all three lived in the API process's memory: a restart lost them, and nothing ran the bot.
// What the bot does with them is in bot-reply.spec.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

vi.mock('@multiwa/database', () => ({
  prisma: {
    quickReply: { create: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    profile: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../profiles/profile-settings', () => ({ mergeProfileSettings: vi.fn() }));

import { prisma } from '@multiwa/database';
import { mergeProfileSettings } from '../profiles/profile-settings';
import { AutoreplyService } from './autoreply.service';
import { AiHookConfigDto, QuickReplyDto, WebhookReplyConfigDto } from './dto';

const service = new AutoreplyService();
const QR = { profileId: 'p1', shortcut: '/hours', title: 'Opening hours', message: 'We are open 8 to 9.' };

beforeEach(() => {
  vi.mocked(prisma.quickReply.create).mockReset();
  vi.mocked(prisma.quickReply.findMany).mockReset();
  vi.mocked(prisma.quickReply.deleteMany).mockReset();
  vi.mocked(prisma.profile.findUnique).mockReset();
  vi.mocked(mergeProfileSettings).mockReset().mockResolvedValue({});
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
