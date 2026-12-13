// packages/engine-runtime/src/bot-reply.ts
//
// A profile's bot: its reply webhook and its AI hook (POST /autoreply/webhook-reply and /autoreply/ai-hook). A message
// gets one answer at most. The automation rules answer first; a message none of them answered goes to the reply
// webhook, then to the AI hook, and the first reply sent ends it. Neither answers in a group, nor in a chat that has
// an assignee: there a person answers. The AI hook answers text only, with the server's OpenAI key; a profile sets
// its prompt and model. Both rule engines (apps/api and apps/worker) call botReply after their rules.
import { prisma } from '@multiwa/database';
import { readCapped } from './outbound-media';
import { safeFetch } from './webhook-safety';
import type { IncomingMessage, InboundAutomationResult } from './inbound-message';

/** The profile's reply webhook, in its settings JSON under `replyWebhook`. */
export interface ReplyWebhook {
  url: string;
  enabled: boolean;
}

/** The profile's AI hook, in its settings JSON under `aiHook`. No prompt or model: the server's defaults. */
export interface AiHook {
  enabled: boolean;
  prompt?: string;
  model?: string;
}

/** The settings keys the bot keeps its configuration in. Only owners and admins read them. */
export const BOT_SETTINGS_KEYS = ['replyWebhook', 'aiHook'] as const;

/** How long the reply webhook has to answer. A reply later than this is not sent. */
export const REPLY_WEBHOOK_TIMEOUT_MS = 10_000;

/** WhatsApp's longest text message. */
const MAX_TEXT = 65_536;

/** The most of the webhook's answer that is read: a reply of MAX_TEXT characters fits in any encoding. */
const MAX_ANSWER_BYTES = 1024 * 1024;

const field = (settings: unknown, key: string): Record<string, unknown> | null => {
  const value = settings && typeof settings === 'object' ? (settings as Record<string, unknown>)[key] : null;
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
};

export function replyWebhookOf(settings: unknown): ReplyWebhook | null {
  const w = field(settings, 'replyWebhook');
  return w && typeof w.url === 'string' ? { url: w.url, enabled: w.enabled === true } : null;
}

export function aiHookOf(settings: unknown): AiHook | null {
  const a = field(settings, 'aiHook');
  if (!a) return null;
  return {
    enabled: a.enabled === true,
    ...(typeof a.prompt === 'string' && a.prompt ? { prompt: a.prompt } : {}),
    ...(typeof a.model === 'string' && a.model ? { model: a.model } : {}),
  };
}

/** The rule engine actions that send the contact a message. */
const SENDS = new Set([
  'reply', 'send_image', 'send_document', 'send_poll', 'send_audio', 'send_video', 'send_location', 'send_contact',
  'ai_reply', 'webhook_reply',
]);

/** Whether one of the results is a message sent to the contact. */
export const answered = (results: InboundAutomationResult[]): boolean =>
  results.some((r) => r.success && SENDS.has(r.action));

export interface BotReplyDeps {
  /** Sends the contact a text through the send gate. Throws, or answers `{ success: false }`, when it was not sent. */
  sendText: (text: string) => Promise<unknown>;
  /** The rule engine's ai_reply action with the hook's prompt and model. Reports a failure, never throws. */
  aiReply: (hook: AiHook) => Promise<InboundAutomationResult[]>;
}

/** The message as the rule engines hold it (their sender name may be missing). */
export type BotMessage = Omit<IncomingMessage, 'senderName'> & { senderName?: string };

/** Runs the profile's bot on a message no automation rule answered. What it tried, in order; empty when nothing. */
export async function botReply(message: BotMessage, deps: BotReplyDeps): Promise<InboundAutomationResult[]> {
  if (message.isGroup) return [];
  const profile = await prisma.profile.findUnique({ where: { id: message.profileId }, select: { settings: true } });
  const webhook = replyWebhookOf(profile?.settings);
  const ai = aiHookOf(profile?.settings);
  // Most profiles have no bot: their messages cost this one read.
  if (!webhook?.enabled && !ai?.enabled) return [];
  const chat = await prisma.conversation.findUnique({ where: { id: message.conversationId }, select: { assignedUserId: true } });
  if (chat?.assignedUserId) return [];

  const results: InboundAutomationResult[] = [];
  if (webhook?.enabled) {
    const result = await webhookReply(webhook.url, message, deps.sendText);
    if (result) results.push(result);
    if (result?.success) return results;
  }
  if (ai?.enabled && message.messageType === 'text' && message.content?.text) results.push(...(await deps.aiReply(ai)));
  return results;
}

/** Asks the reply webhook and sends its reply. Null when it answered without one. */
async function webhookReply(
  url: string,
  message: BotMessage,
  sendText: BotReplyDeps['sendText'],
): Promise<InboundAutomationResult | null> {
  const failed = (error: string): InboundAutomationResult => ({ action: 'webhook_reply', success: false, error });
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'message.received', profileId: message.profileId, message }),
      redirect: 'error',
      signal: AbortSignal.timeout(REPLY_WEBHOOK_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return failed(`The reply webhook answered ${res.status}`);
    }
    const raw = await readCapped(res, MAX_ANSWER_BYTES);
    if (!raw) return failed('The reply webhook answered more than 1 MB');
    let body: unknown = null;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      // Not JSON: no reply.
    }
    const reply = body && typeof body === 'object' ? (body as { reply?: unknown }).reply : undefined;
    if (typeof reply !== 'string' || !reply.trim()) return null;
    const text = reply.slice(0, MAX_TEXT);
    const sent = await sendText(text);
    if ((sent as { success?: boolean } | null)?.success === false) {
      return failed((sent as { error?: string }).error || 'The reply was not sent');
    }
    return { action: 'webhook_reply', success: true, data: { message: text } };
  } catch (e) {
    return failed((e as Error).message);
  }
}
