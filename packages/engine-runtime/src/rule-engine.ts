// packages/engine-runtime/src/rule-engine.ts
//
// The automation rules, run on each inbound message by the process that hosts the engines: the API, or the worker
// with ENGINE_HOST=worker. Each host extends RuleEngine with its own services (apps/api RuleEngineService, apps/worker
// WorkerRuleEngineService).
import { Logger } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { answered, botReply } from './bot-reply';
import { knowledgeContext } from './knowledge-search';
import { safeFetch } from './webhook-safety';
import { testTenantRegex } from './tenant-regex';
import { ORG_TIME_ZONE, timeZoneOf, zonedTime } from './time-zone';
import type { IncomingMessage, InboundAutomationResult } from './inbound-message';

type Send = (dto: any) => Promise<any>;

/** The host's sends, through its send gate (its MessagesService). */
export interface RuleEngineMessages {
  sendText: Send;
  sendImage: Send;
  sendDocument: Send;
  sendPoll: Send;
  sendAudio: Send;
  sendVideo: Send;
  sendLocation: Send;
  sendContact: Send;
}

/** The host's OpenAI client (its AIService). */
export interface RuleEngineAi {
  isConfigured(): boolean;
  generateAutoReply(
    text: string,
    context: {
      customerName?: string;
      businessName?: string;
      previousMessages?: string[];
      customPrompt?: string;
      model?: string;
      knowledgeContext?: string;
    },
  ): Promise<{ success: boolean; content?: string; error?: string; usage?: unknown }>;
}

/** The trigger types the rules run on. The API refuses any other, but for two older names of all. */
export const TRIGGER_TYPES = ['keyword', 'regex', 'new_contact', 'message_type', 'all'] as const;

/** The condition types the rules check. A rule with any other condition never runs. */
export const CONDITION_TYPES = [
  'match_text', 'message_matches', 'is_group', 'not_group', 'is_private', 'message_type', 'time_range', 'day_of_week', 'contact_tag',
] as const;

/** The action types the rules run. */
export const ACTION_TYPES = [
  'reply', 'send_image', 'send_video', 'send_audio', 'send_document', 'send_poll', 'send_location', 'send_contact',
  'add_tag', 'remove_tag', 'webhook', 'assign_agent', 'ai_reply', 'delay', 'stop_processing',
] as const;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The first keyword of a keyword trigger that the text matches, or undefined. */
export function matchedKeyword(text: string, config: any): string | undefined {
  const keywords: string[] = Array.isArray(config?.keywords) ? config.keywords : [];
  const matchMode = config?.matchMode || 'contains';
  const caseSensitive = config?.caseSensitive || false;
  const testText = caseSensitive ? text : text.toLowerCase();

  return keywords.find((keyword) => {
    // A blank keyword would match every message; the trigger for that is 'all'.
    if (typeof keyword !== 'string' || !keyword.trim()) return false;
    const testKeyword = caseSensitive ? keyword : keyword.toLowerCase();
    switch (matchMode) {
      case 'exact':
        return testText === testKeyword;
      case 'startsWith':
        return testText.startsWith(testKeyword);
      case 'endsWith':
        return testText.endsWith(testKeyword);
      case 'word':
        return new RegExp(`\\b${escapeRegex(testKeyword)}\\b`, caseSensitive ? '' : 'i').test(text);
      case 'contains':
      default:
        return testText.includes(testKeyword);
    }
  });
}

/** What a text condition tests: the message's text, or, as the Flow Builder offers, the sender's name or number. */
function subject(field: unknown, message: IncomingMessage): string {
  if (field === 'sender.name') return message.senderName || '';
  if (field === 'sender.phone') return message.senderJid.split('@')[0];
  return message.content?.text || '';
}

/** Whether a rule's trigger matches a message. POST /automation/:id/test uses it too. */
export function triggerMatches(
  triggerType: string,
  config: any,
  message: { text: string; isNewContact: boolean; messageType: string },
): boolean {
  switch (triggerType) {
    case 'keyword':
      return matchedKeyword(message.text, config) !== undefined;
    case 'regex':
      // A pattern that could backtrack for very long (ReDoS) matches nothing (tenant-regex.ts).
      return testTenantRegex(config?.pattern, config?.flags || 'i', message.text);
    case 'new_contact':
      return message.isNewContact;
    case 'message_type':
      return Array.isArray(config?.types) && config.types.includes(message.messageType);
    case 'all':
    case 'all_messages':
    case 'message.received':
      return true;
    default:
      return false;
  }
}

/** Whether a rule's stats say it last ran today, in `timeZone`. */
const ranToday = (stats: { lastTriggered?: string }, timeZone: string): boolean =>
  !!stats.lastTriggered && zonedTime(new Date(stats.lastTriggered), timeZone).day === zonedTime(new Date(), timeZone).day;

/** A list of strings, from a list or one string (the Flow Builder saves one). */
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

export class RuleEngine {
  protected readonly logger = new Logger(this.constructor.name);

  // ponytail: in memory, so a restart forgets the cooldowns, and a contact may get one more answer. The engines of a
  // profile run in one process, which sees every message a cooldown is about.
  private readonly cooldownUntil = new Map<string, number>();

  constructor(
    private readonly messages: RuleEngineMessages,
    private readonly ai: RuleEngineAi,
    private readonly engines: { getEngine(profileId: string): unknown },
  ) {}

  /**
   * Runs the profile's active rules on a message, in priority order, then its bot if no rule answered. Neither runs in a
   * group, nor in a chat that has an assignee: there a person answers.
   */
  async processMessage(message: IncomingMessage): Promise<InboundAutomationResult[]> {
    if (message.isGroup) return [];
    const automations = await prisma.automation.findMany({
      where: { profileId: message.profileId, isActive: true },
      orderBy: { priority: 'asc' },
    });
    // Read only when there is a rule to hold back. The bot reads it itself. The rules' hours and days are the
    // organization's, in its time zone, read with it.
    const chat =
      automations.length > 0
        ? await prisma.conversation.findUnique({
            where: { id: message.conversationId },
            select: { assignedUserId: true, profile: { select: ORG_TIME_ZONE } },
          })
        : null;
    if (chat?.assignedUserId) return [];
    const timeZone = timeZoneOf(chat?.profile);

    const results: InboundAutomationResult[] = [];

    for (const automation of automations) {
      const text = message.content?.text || '';
      if (!triggerMatches(automation.triggerType, automation.triggerConfig, { text, isNewContact: message.isNewContact, messageType: message.messageType })) continue;
      if (!(await this.checkConditions(automation, message, timeZone))) continue;
      if (!this.withinDailyLimit(automation, timeZone)) continue;
      // Claimed with no await after the checks, so two messages at once from one contact get one run.
      if (!this.claimCooldown(automation, message.senderJid)) continue;

      const actionResults = await this.executeActions(automation, message, timeZone);
      results.push(...actionResults);

      await this.countRun(automation.id, timeZone).catch((error) =>
        this.logger.warn(`Could not count the run of automation ${automation.id}: ${error.message}`));

      if (actionResults.some((r) => r.action === 'stop_processing' && r.success)) break;
    }

    // One answer per message: a message no rule answered goes to the profile's reply webhook, then its AI hook.
    if (!answered(results)) {
      results.push(
        ...(await botReply(message, {
          sendText: (text) => this.messages.sendText({ profileId: message.profileId, to: message.senderJid, text }),
          aiReply: (hook) => this.executeActions({ id: null, actions: [{ type: 'ai_reply', systemPrompt: hook.prompt, model: hook.model }] }, message, timeZone),
        })),
      );
    }

    return results;
  }

  /**
   * A rule's cooldown is per contact: after the rule runs for a contact, it does not run for that contact again until
   * cooldownSecs have passed. False while it runs; otherwise it starts it.
   */
  private claimCooldown(automation: { id: string; cooldownSecs: number | null }, senderJid: string, now = Date.now()): boolean {
    if (!automation.cooldownSecs || automation.cooldownSecs <= 0) return true;
    const key = `${automation.id}:${senderJid}`;
    if ((this.cooldownUntil.get(key) ?? 0) > now) return false;
    if (this.cooldownUntil.size >= 10_000) {
      for (const [k, until] of this.cooldownUntil) if (until <= now) this.cooldownUntil.delete(k);
    }
    this.cooldownUntil.set(key, now + automation.cooldownSecs * 1000);
    return true;
  }

  /** maxTriggersPerDay counts the runs of the rule as a whole, for every contact, in the organization's day. */
  private withinDailyLimit(automation: { maxTriggersPerDay: number | null; stats: unknown }, timeZone: string): boolean {
    if (!automation.maxTriggersPerDay) return true;
    const stats = (automation.stats as any) || {};
    if (!ranToday(stats, timeZone)) return true;
    return (stats.todayCount || 0) < automation.maxTriggersPerDay;
  }

  /** Counts a run in the rule's stats (GET /automation/:id/stats, and the daily limit). */
  private async countRun(id: string, timeZone: string): Promise<void> {
    const automation = await prisma.automation.findUnique({ where: { id } });
    if (!automation) return;
    const stats = (automation.stats as any) || {};
    await prisma.automation.update({
      where: { id },
      data: {
        stats: {
          triggerCount: (stats.triggerCount || 0) + 1,
          lastTriggered: new Date().toISOString(),
          todayCount: ranToday(stats, timeZone) ? (stats.todayCount || 0) + 1 : 1,
        },
      },
    });
  }

  /** Every condition must hold, or with negate (the Flow Builder's No branch) must not. */
  private async checkConditions(automation: { id: string; conditions: unknown }, message: IncomingMessage, timeZone: string): Promise<boolean> {
    const conditions = Array.isArray(automation.conditions) ? automation.conditions : [];
    for (const condition of conditions) {
      const held = await this.evaluateCondition(automation.id, condition, message, timeZone);
      // A condition of a type this engine cannot check fails, negated or not.
      if (held === undefined || held === (condition?.negate === true)) return false;
    }
    return true;
  }

  /** Whether the condition holds; undefined for a type this engine cannot check. Hours and days are of `timeZone`. */
  private async evaluateCondition(automationId: string, condition: any, message: IncomingMessage, timeZone: string): Promise<boolean | undefined> {
    switch (condition?.type) {
      case 'match_text': {
        const caseSensitive = condition.caseSensitive || false;
        const tested = subject(condition.field, message);
        const testText = caseSensitive ? tested : tested.toLowerCase();
        const value = String(condition.value ?? '');
        const testValue = caseSensitive ? value : value.toLowerCase();
        switch (condition.operator || 'contains') {
          case 'equals':
            return testText === testValue;
          case 'not_equals':
            return testText !== testValue;
          case 'not_contains':
            return !testText.includes(testValue);
          case 'startsWith':
            return testText.startsWith(testValue);
          case 'endsWith':
            return testText.endsWith(testValue);
          case 'contains':
          default:
            return testText.includes(testValue);
        }
      }

      // A regex on the text (or the field), refused when saved if it could backtrack for very long (tenant-regex.ts).
      case 'message_matches':
        return testTenantRegex(condition.value, 'i', subject(condition.field, message));

      // value false: not a group. The Flow Builder saves value 'group'.
      case 'is_group':
        return condition.value === false ? !message.isGroup : message.isGroup;

      case 'not_group':
      case 'is_private':
        return !message.isGroup;

      // The types in `types`, or in `value` as the Flow Builder saves them.
      case 'message_type':
        return list(condition.types ?? condition.value).includes(message.messageType);

      case 'time_range': {
        const { hour } = zonedTime(new Date(), timeZone);
        return hour >= condition.startHour && hour < condition.endHour;
      }

      case 'day_of_week':
        return list(condition.days).includes(zonedTime(new Date(), timeZone).weekday);

      case 'contact_tag': {
        const contact = await prisma.contact.findFirst({
          where: { profileId: message.profileId, phone: message.senderJid.split('@')[0] },
        });
        return contact?.tags?.some((t) => list(condition.tags).includes(t)) || false;
      }

      default:
        // A condition this engine cannot check never holds: the rule does not run on a guess.
        this.logger.warn(`Automation ${automationId} has a condition of unknown type "${String(condition?.type).replace(/[\r\n]/g, '')}"; it does not run`);
        return undefined;
    }
  }

  private async executeActions(automation: { id: string | null; actions: unknown }, message: IncomingMessage, timeZone: string): Promise<InboundAutomationResult[]> {
    const actions = Array.isArray(automation.actions) ? automation.actions : [];
    const results: InboundAutomationResult[] = [];

    for (const action of actions) {
      try {
        if (action.type === 'delay' && action.seconds > 0) {
          await new Promise((resolve) => setTimeout(resolve, action.seconds * 1000));
        }

        // Shows "typing…" in WhatsApp for a while before the action.
        const config = action.config || action;
        if (config.simulateTyping) {
          const typingDuration = (config.typingDuration || 3) * 1000;
          try {
            const engine = this.engines.getEngine(message.profileId) as any;
            if (engine?.sendPresenceUpdate) await engine.sendPresenceUpdate(message.senderJid, 'composing');
          } catch (e) {
            this.logger.warn(`Failed to send typing presence: ${(e as Error).message}`);
          }
          // WhatsApp clears the indicator when the message arrives.
          await new Promise((resolve) => setTimeout(resolve, typingDuration));
        }

        results.push(await this.executeAction(automation.id, action, message, timeZone));
      } catch (error: any) {
        this.logger.error(`Action ${String(action.type).replace(/[\r\n]/g, '')} failed: ${String(error.message).replace(/[\r\n]/g, '')}`);
        results.push({ action: action.type, success: false, error: error.message });
      }
    }

    return results;
  }

  /** A send that answered { success: false } failed; one that threw is caught by executeActions. */
  private sent(action: string, result: any, data: unknown, failure: string): InboundAutomationResult {
    if (result && result.success === false) return { action, success: false, error: result.error || failure };
    return { action, success: true, data };
  }

  private async executeAction(automationId: string | null, action: any, message: IncomingMessage, timeZone: string): Promise<InboundAutomationResult> {
    const to = { profileId: message.profileId, to: message.senderJid };
    const caption = async () => (action.caption ? this.interpolateVariables(action.caption, message, timeZone) : undefined);

    switch (action.type) {
      case 'reply': {
        const text = await this.interpolateVariables(action.message || '', message, timeZone);
        return this.sent('reply', await this.messages.sendText({ ...to, text }), { message: text }, 'Failed to send reply');
      }

      case 'send_image': {
        const imageCaption = await caption();
        const result = await this.messages.sendImage({ ...to, url: action.url, base64: action.base64, caption: imageCaption, mimetype: action.mimetype });
        return this.sent('send_image', result, { url: action.url, caption: imageCaption }, 'Failed to send image');
      }

      case 'send_document': {
        const result = await this.messages.sendDocument({
          ...to, url: action.url, base64: action.base64, filename: action.filename || 'document', caption: await caption(), mimetype: action.mimetype,
        });
        return this.sent('send_document', result, { url: action.url, filename: action.filename }, 'Failed to send document');
      }

      case 'send_poll': {
        const question = await this.interpolateVariables(action.question || '', message, timeZone);
        const result = await this.messages.sendPoll({ ...to, question, options: action.options || [] });
        return this.sent('send_poll', result, { question, options: action.options }, 'Failed to send poll');
      }

      case 'send_audio': {
        const result = await this.messages.sendAudio({
          ...to, url: action.url, base64: action.base64, mimetype: action.mimetype || 'audio/mpeg', ptt: action.ptt || false,
        });
        return this.sent('send_audio', result, { url: action.url, ptt: action.ptt }, 'Failed to send audio');
      }

      case 'send_video': {
        const videoCaption = await caption();
        const result = await this.messages.sendVideo({
          ...to, url: action.url, base64: action.base64, caption: videoCaption, mimetype: action.mimetype || 'video/mp4',
        });
        return this.sent('send_video', result, { url: action.url, caption: videoCaption }, 'Failed to send video');
      }

      case 'send_location': {
        const result = await this.messages.sendLocation({
          ...to, latitude: action.latitude || 0, longitude: action.longitude || 0, name: action.name || '', address: action.address || '',
        });
        return this.sent('send_location', result, { latitude: action.latitude, longitude: action.longitude }, 'Failed to send location');
      }

      case 'send_contact': {
        const result = await this.messages.sendContact({
          ...to, contacts: [{ name: action.contactName || 'Contact', phone: action.contactPhone || '' }],
        });
        return this.sent('send_contact', result, { contactName: action.contactName, contactPhone: action.contactPhone }, 'Failed to send contact');
      }

      case 'add_tag':
        await this.changeContactTags(message, (tags) => [...new Set([...tags, ...list(action.tags) as string[]])]);
        return { action: 'add_tag', success: true, data: { tags: action.tags } };

      case 'remove_tag':
        await this.changeContactTags(message, (tags) => tags.filter((t) => !list(action.tags).includes(t)));
        return { action: 'remove_tag', success: true, data: { tags: action.tags } };

      case 'webhook':
        return {
          action: 'webhook',
          success: true,
          data: await this.callWebhook(action.url, action.method, { message, automation: { id: automationId } }),
        };

      case 'assign_agent': {
        if (!action.assignedUserId) return { action: 'assign_agent', success: false, error: 'No assignedUserId provided' };
        // Who may hold the chat, as apps/api's assignableUser checks a person's assignment: an active owner, admin or
        // member of the profile's organization. The rule keeps the id it was saved with, which may be anyone's.
        const agent = await prisma.user.findFirst({
          where: {
            id: action.assignedUserId,
            isActive: true,
            role: { in: ['owner', 'admin', 'member'] },
            organization: { workspaces: { some: { profiles: { some: { id: message.profileId } } } } },
          },
          select: { name: true },
        });
        if (!agent) {
          return { action: 'assign_agent', success: false, error: 'assignedUserId is not an active owner, admin or member of this organization' };
        }
        await prisma.conversation.update({ where: { id: message.conversationId }, data: { assignedUserId: action.assignedUserId } });
        return { action: 'assign_agent', success: true, data: { assignedUserId: action.assignedUserId, agentName: agent.name } };
      }

      case 'ai_reply': {
        if (!this.ai.isConfigured()) {
          this.logger.warn('AI Reply action skipped: OpenAI API key not configured');
          return { action: 'ai_reply', success: false, error: 'OpenAI API key not configured' };
        }

        // The conversation so far, for context.
        const recentMessages = await prisma.message.findMany({
          where: { conversationId: message.conversationId },
          orderBy: { timestamp: 'desc' },
          take: 10,
          select: { direction: true, content: true },
        });
        const previousMessages = recentMessages
          .reverse()
          .map((m) => `${m.direction === 'incoming' ? 'Customer' : 'Agent'}: ${(m.content as any)?.text || ''}`)
          .filter((m) => m.length > 10);

        const senderContact = await prisma.contact.findFirst({
          where: { profileId: message.profileId, phone: message.senderJid.split('@')[0] },
          select: { name: true },
        });

        // The profile's knowledge base: its best chunks for the message. Unread (the database failed), the reply goes
        // without them.
        const text = message.content?.text || '';
        const knowledge = await knowledgeContext(message.profileId, text).catch((err: unknown) => {
          this.logger.warn(`AI reply without the knowledge base, which could not be read: ${String((err as Error)?.message ?? err).replace(/[\r\n]/g, '')}`);
          return '';
        });

        const aiResult = await this.ai.generateAutoReply(text, {
          customerName: senderContact?.name || message.senderName,
          businessName: 'our business',
          previousMessages,
          customPrompt: action.systemPrompt,
          model: action.model,
          knowledgeContext: knowledge,
        });
        if (!aiResult.success || !aiResult.content) {
          return { action: 'ai_reply', success: false, error: aiResult.error || 'AI generation failed' };
        }
        const result = await this.messages.sendText({ ...to, text: aiResult.content });
        return this.sent('ai_reply', result, { reply: aiResult.content, usage: aiResult.usage }, 'Failed to send AI reply');
      }

      case 'stop_processing':
        return { action: 'stop_processing', success: true };

      case 'delay':
        // executeActions waited already.
        return { action: 'delay', success: true, data: { seconds: action.seconds } };

      default:
        this.logger.warn(`Unknown action type: ${String(action.type).replace(/[\r\n]/g, '')}`);
        return { action: action.type, success: false, error: 'Unknown action type' };
    }
  }

  /** Fills in {{name}}, {{phone}}, {{message}}, {{time}} and {{date}}: the time and date in the organization's `timeZone`. */
  private async interpolateVariables(template: string, message: IncomingMessage, timeZone: string): Promise<string> {
    const phone = message.senderJid.split('@')[0];
    let contactName = message.senderName || phone;
    try {
      const contact = await prisma.contact.findFirst({ where: { profileId: message.profileId, phone }, select: { name: true } });
      if (contact?.name && contact.name !== phone) contactName = contact.name;
    } catch {
      // The sender's name is enough.
    }

    const variables: Record<string, string> = {
      name: contactName,
      phone,
      message: message.content?.text || '',
      time: new Date().toLocaleTimeString('id-ID', { timeZone }),
      date: new Date().toLocaleDateString('id-ID', { timeZone }),
    };
    return template.replace(/\{\{(\w+)\}\}/g, (match, name) => variables[name] ?? match);
  }

  /** Changes the tags of the sender's contact, when the profile has one. */
  private async changeContactTags(message: IncomingMessage, change: (tags: string[]) => string[]): Promise<void> {
    const contact = await prisma.contact.findFirst({ where: { profileId: message.profileId, phone: message.senderJid.split('@')[0] } });
    if (contact) await prisma.contact.update({ where: { id: contact.id }, data: { tags: change(contact.tags) } });
  }

  // The URL comes from a tenant's automation action, so it goes through safeFetch (the SSRF guard, on the address
  // dialed too), with redirect:error and a timeout.
  private async callWebhook(url: string, method: string, data: unknown): Promise<{ status: number; ok: boolean }> {
    const response = await safeFetch(url, {
      method: method || 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
    await response.body?.cancel().catch(() => undefined); // the status is all it reads
    return { status: response.status, ok: response.ok };
  }
}
