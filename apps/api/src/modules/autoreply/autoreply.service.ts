// MultiWA Gateway - Autoreply Service
// apps/api/src/modules/autoreply/autoreply.service.ts
//
// Keyword auto-replies are automation rules named "Autoreply: …". Quick replies are rows of their own. The reply
// webhook and the AI hook are the profile's bot, kept in its settings JSON; engine-runtime's botReply runs them on a
// message no rule answered.

import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { aiHookOf, replyWebhookOf, type AiHook } from '@multiwa/engine-runtime';
import { mergeProfileSettings } from '../profiles/profile-settings';
import { AiHookConfigDto, CreateAutoreplyDto, UpdateAutoreplyDto, QuickReplyDto, UpdateQuickReplyDto } from './dto';

/** The automation rules that are keyword autoreplies. The :id routes refuse any other rule, as the list leaves them out. */
const AUTOREPLY = { triggerType: 'keyword', name: { startsWith: 'Autoreply:' } };
const nameOf = (keywords: string[]) => `Autoreply: ${keywords.slice(0, 3).join(', ')}...`;

@Injectable()
export class AutoreplyService {
  // ============================================
  // Quick Replies (preset responses)
  // ============================================

  async createQuickReply(dto: QuickReplyDto) {
    return quickReplyWrite(
      prisma.quickReply.create({
        data: { profileId: dto.profileId, shortcut: dto.shortcut, title: dto.title, message: dto.message },
      }),
    );
  }

  async listQuickReplies(profileId: string) {
    return prisma.quickReply.findMany({ where: { profileId }, orderBy: { shortcut: 'asc' } });
  }

  /** Changes the fields given; the others stay as they are. */
  async updateQuickReply(id: string, dto: UpdateQuickReplyDto) {
    return quickReplyWrite(
      prisma.quickReply.update({ where: { id }, data: { shortcut: dto.shortcut, title: dto.title, message: dto.message } }),
    );
  }

  async deleteQuickReply(id: string) {
    const { count } = await prisma.quickReply.deleteMany({ where: { id } });
    if (!count) throw new NotFoundException('Quick reply not found');
    return { success: true };
  }

  // ============================================
  // Keyword Autoreplies (uses Automation table)
  // ============================================

  async create(dto: CreateAutoreplyDto) {
    return prisma.automation.create({
      data: {
        profileId: dto.profileId,
        name: nameOf(dto.keywords),
        isActive: dto.isActive ?? true,
        priority: 0,
        triggerType: 'keyword',
        triggerConfig: {
          keywords: dto.keywords,
          matchMode: dto.matchMode || 'contains',
          caseSensitive: false,
        },
        conditions: dto.privateOnly ? [{ type: 'not_group' }] : [],
        actions: [
          {
            type: 'reply',
            message: dto.response,
            messageType: 'text',
          },
        ],
        cooldownSecs: dto.cooldownSecs ?? 60,
        stats: { triggerCount: 0, lastTriggered: null, todayCount: 0 },
      },
    });
  }

  async findAll(profileId: string) {
    return prisma.automation.findMany({
      where: { profileId, ...AUTOREPLY },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string) {
    const autoreply = await prisma.automation.findFirst({ where: { id, ...AUTOREPLY } });
    if (!autoreply) throw new NotFoundException('Autoreply not found');
    return autoreply;
  }

  async update(id: string, dto: UpdateAutoreplyDto) {
    const autoreply = await this.findOne(id);
    
    const updates: any = {};
    
    if (dto.keywords || dto.matchMode) {
      updates.triggerConfig = {
        ...(autoreply.triggerConfig as any),
        ...(dto.keywords ? { keywords: dto.keywords } : {}),
        ...(dto.matchMode ? { matchMode: dto.matchMode } : {}),
      };
    }
    if (dto.keywords) updates.name = nameOf(dto.keywords);
    
    if (dto.response) {
      updates.actions = [
        {
          type: 'reply',
          message: dto.response,
          messageType: 'text',
        },
      ];
    }
    
    if (dto.isActive !== undefined) {
      updates.isActive = dto.isActive;
    }
    
    if (dto.cooldownSecs !== undefined) {
      updates.cooldownSecs = dto.cooldownSecs;
    }
    
    if (dto.privateOnly !== undefined) {
      updates.conditions = dto.privateOnly ? [{ type: 'not_group' }] : [];
    }

    return prisma.automation.update({
      where: { id },
      data: updates,
    });
  }

  async delete(id: string) {
    await this.findOne(id);
    await prisma.automation.delete({ where: { id } });
    return { success: true };
  }

  async toggle(id: string) {
    const autoreply = await this.findOne(id);
    return prisma.automation.update({
      where: { id },
      data: { isActive: !autoreply.isActive },
    });
  }

  // ============================================
  // The bot: reply webhook and AI hook
  // ============================================

  async configureWebhookReply(profileId: string, webhookUrl: string, enabled: boolean) {
    const settings = await mergeProfileSettings(profileId, { replyWebhook: { url: webhookUrl, enabled } });
    if (!settings) throw new NotFoundException('Profile not found');
    return { profileId, webhookUrl, enabled };
  }

  async getWebhookReply(profileId: string) {
    const webhook = replyWebhookOf(await this.settingsOf(profileId));
    return { profileId, webhookUrl: webhook?.url ?? null, enabled: webhook?.enabled ?? false };
  }

  /** Sets the whole hook: a prompt or model left out goes back to the server's default. */
  async configureAiHook(dto: AiHookConfigDto) {
    const hook: AiHook = { enabled: dto.enabled, ...(dto.prompt ? { prompt: dto.prompt } : {}), ...(dto.model ? { model: dto.model } : {}) };
    const settings = await mergeProfileSettings(dto.profileId, { aiHook: hook });
    if (!settings) throw new NotFoundException('Profile not found');
    return aiHookView(dto.profileId, hook);
  }

  async getAiHook(profileId: string) {
    return aiHookView(profileId, aiHookOf(await this.settingsOf(profileId)));
  }

  private async settingsOf(profileId: string): Promise<unknown> {
    const profile = await prisma.profile.findUnique({ where: { id: profileId }, select: { settings: true } });
    if (!profile) throw new NotFoundException('Profile not found');
    return profile.settings;
  }
}

/** A write to a quick reply: a shortcut its profile already has answers 409, a row deleted meanwhile 404. */
async function quickReplyWrite<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'P2002') throw new ConflictException('The profile already has a quick reply with this shortcut');
    if (code === 'P2025') throw new NotFoundException('Quick reply not found');
    throw e;
  }
}

/** The AI hook as the API shows it. A null prompt or model is the server's default. */
const aiHookView = (profileId: string, hook: AiHook | null) => ({
  profileId,
  provider: 'openai',
  enabled: hook?.enabled ?? false,
  prompt: hook?.prompt ?? null,
  model: hook?.model ?? null,
});
