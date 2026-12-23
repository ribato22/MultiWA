// MultiWA Gateway - Engine manager
// packages/engine-runtime/src/engine-manager.ts
//
// Owns the WhatsApp engine of every profile in the process that hosts the engines: it connects them, watches them
// (the connect watchdog, the reconnect sweep, the retries after a temporary disconnect) and turns their callbacks into
// database rows, realtime events, app-bus events and notifications. The API and the worker each bind it to their own
// services in a thin EngineManagerService, and only the one ENGINE_HOST names starts it (the API unless
// ENGINE_HOST=worker), so two processes never connect the same session.

import { Logger } from '@nestjs/common';
import { AppEvents, type RealtimeEmitter } from '@multiwa/core';
import { prisma } from '@multiwa/database';
import { EngineFactory } from '@multiwa/engines';
import type { IWhatsAppEngine, EngineConfig, EngineType } from '@multiwa/engines';
import * as path from 'path';
import * as QRCode from 'qrcode';
import { evaluateColdCircuit } from './send-gate.service';
import { applyAckStatusUpdate } from './ack-status';
import { handleEngineCall, handleCallLog, closeStaleRingingCalls, rejectCallByAgent as rejectCallByAgentShared, AGENT_REJECT_TIMEOUT_MS, toCallPayload, type CallEngineDeps, type AutoRejectCallSettings } from './calls';
import { withTimeout } from './with-timeout';
import { isSystemMessageType } from './system-message';
import { isSessionInvalidReason } from './engine-lifecycle';
import { ConnectWatchdog, type StuckPhase } from './connect-watchdog';
import { resolveEngineType as resolveEngineTypeShared } from './engine-type';
import { handleInboundMessage as handleInboundMessageShared, type IncomingMessage, type InboundAutomationResult, type InboundMessageDeps } from './inbound-message';
import { InboundQueue } from './inbound-queue';
import { EngineHostLock } from './engine-host-lock';
import { setHostingEngines } from './outbound-send';
import { sessionsDir } from './sessions-dir';
import { NotificationType } from './notification-type';
import { InternalEngineEvents, type CallEngineSignalPayload, type EngineLostPayload } from './internal-engine-events';

/** A QR to scan as a PNG data URL, for an <img>. */
const qrImage = (qr: string) => QRCode.toDataURL(qr, { width: 256, margin: 2, color: { dark: '#000000', light: '#ffffff' } });

interface EngineInstance {
  engine: IWhatsAppEngine;
  profileId: string;
  status: 'connecting' | 'connected' | 'disconnected';
}

/** RECONNECT_SWEEP_INTERVAL_MS: 0 or below turns the sweep off; unset, empty or not a number, it runs every 3 minutes. */
export function sweepInterval(value: string | undefined): number {
  const ms = Number(value?.trim() || NaN);
  return Number.isNaN(ms) ? 180_000 : ms;
}

// The two filesystem helpers stay module-private, and their paths come from database rows only: a directory is never
// named by a method argument.
/**
 * True if the profile has on-disk session credentials — a whatsapp-web.js
 * LocalAuth dir (`session-<id>/`) or a Baileys `creds.json` — i.e. it can
 * reconnect without a fresh QR scan. A logged-out profile has neither.
 */
async function hasValidSession(profileId: string): Promise<boolean> {
  const fs = await import('fs/promises');
  const sessionsBase = sessionsDir();
  const sessionDir = path.join(sessionsBase, profileId);
  try { await fs.access(path.join(sessionDir, `session-${profileId}`)); return true; } catch { /* not wwebjs */ }
  try { await fs.access(path.join(sessionDir, 'creds.json')); return true; } catch { /* not baileys */ }
  return false;
}

/**
 * Clean up stale Chromium lock files that persist after container restart.
 * These files prevent Puppeteer from launching a new browser.
 */
async function cleanupStaleLockFiles(sessionDir: string, logger: Logger): Promise<void> {
  const fs = await import('fs/promises');
  const lockFiles = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
  
  // Recursively find and remove lock files in the session directory
  try {
    await fs.access(sessionDir);
  } catch {
    return; // Session dir doesn't exist yet, nothing to clean
  }
  
  // Walk through known Chromium profile subdirectories
  try {
    const entries = await fs.readdir(sessionDir, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (lockFiles.includes(entry.name)) {
        const lockPath = path.join(entry.parentPath, entry.name);
        try {
          await fs.unlink(lockPath);
          logger.log(`Removed stale Chromium lock file: ${lockPath}`);
        } catch (e) {
          logger.warn(`Could not remove lock file ${lockPath}: ${(e as Error).message}`);
        }
      }
    }
  } catch (e) {
    logger.warn(`Error scanning for lock files: ${(e as Error).message}`);
  }
}

type Automation = (message: IncomingMessage) => Promise<InboundAutomationResult[]>;
type GatedTextInput = { profileId: string; to: string; text: string };
type GatedTextResult = { success?: boolean; status?: string; error?: string; warning?: string };
type GatedText = (input: GatedTextInput) => Promise<GatedTextResult>;

/**
 * The engine lifecycle shared by the API and the worker. Each host extends it with its notifications (notifyOrg) and
 * hands it its automations and its send-gated path (useAutomation, useGatedText); Nest calls onModuleInit and
 * onModuleDestroy on the @Injectable subclass.
 */
export abstract class EngineManager {
  protected readonly logger = new Logger(this.constructor.name);
  private engines = new Map<string, EngineInstance>();
  // Cache resolved WhatsApp group subjects (jid -> {name, at}) so we don't do a
  // getChatById round-trip on every inbound group message.
  private groupNameCache = new Map<string, { name: string; at: number }>();
  // Guard against concurrent/duplicate history syncs for the same profile.
  private syncingHistory = new Set<string>();
  // Profiles whose one-off @lid and group-name reconciliation (RECONCILE_LID) already ran in this process.
  private reconciledLid = new Set<string>();
  private reconciledGroups = new Set<string>();
  // Connect watchdog: whatsapp-web.js can fire 'authenticated' but never 'ready'
  // (intermittent upstream hang, esp. on newer WA Web builds), and a page can also
  // stall before showing anything. If a profile makes no progress within the timeout,
  // force a bounded reconnect so it self-heals instead of sitting at "connecting"
  // forever. It is phase-aware (see ConnectWatchdog): a QR waiting for a human to scan
  // is not a hang and gets its own, longer deadline.
  private readyTimeoutRetries = new Map<string, number>();
  private readonly READY_TIMEOUT_MS = Number(process.env.READY_TIMEOUT_MS) || 120000;
  private readonly READY_TIMEOUT_MAX_RETRIES = Number(process.env.READY_TIMEOUT_MAX_RETRIES) || 3;
  // How long a QR may sit unscanned before the engine is stopped (10 minutes by default).
  private readonly QR_WAIT_TIMEOUT_MS = Number(process.env.QR_WAIT_TIMEOUT_MS) || 600000;
  private readonly watchdog = new ConnectWatchdog({
    startMs: this.READY_TIMEOUT_MS,
    readyMs: this.READY_TIMEOUT_MS,
    qrWaitMs: this.QR_WAIT_TIMEOUT_MS,
    onStuck: (profileId, phase) =>
      this.onReadyTimeout(profileId, phase).catch(err =>
        this.logger.warn(`Ready-timeout handler error for ${profileId}: ${(err as Error).message}`)),
    onQrWaitExpired: (profileId) =>
      this.onQrWaitExpired(profileId).catch(err =>
        this.logger.warn(`QR-wait handler error for ${profileId}: ${(err as Error).message}`)),
  });

  // Periodic reconnect sweep: a safety net that reconnects profiles stuck
  // 'disconnected' but still holding a valid session (a network/hang outage that
  // outlasted the inline retries). RECONNECT_SWEEP_INTERVAL_MS=0 turns it off.
  private reconnectSweepTimer: NodeJS.Timeout | null = null;
  private sweeping = false;
  private readonly RECONNECT_SWEEP_INTERVAL_MS = sweepInterval(process.env.RECONNECT_SWEEP_INTERVAL_MS);
  // Profiles the operator disconnected on purpose — the sweep must NOT bring these
  // back. Added on manual disconnect, cleared on manual (re)connect. A manual disconnect
  // is also kept in the row (manuallyDisconnectedAt), so it outlives a restart.
  private manuallyDisconnected = new Set<string>();
  // The inbound queue (a copy of each incoming message, saved from it when the save fails); only where the engines run.
  private inboundQueue?: InboundQueue;
  // Held while this process runs the engines, so that no other process runs them too (ENGINE_HOST_LOCK=off: none).
  private hostLock?: EngineHostLock;
  // Set once shutdown began: engines that would start after it do not.
  private stopping = false;

  private clearReadyTimer(profileId: string): void {
    this.watchdog.clear(profileId);
  }

  // Fired when a profile made no progress in time: it never showed a QR or
  // authenticated ('starting'), or authenticated but never reached 'connected'.
  private async onReadyTimeout(profileId: string, phase: StuckPhase): Promise<void> {
    const inst = this.engines.get(profileId);
    if (!inst || inst.status === 'connected') return; // reached ready in time — nothing to do
    const retries = (this.readyTimeoutRetries.get(profileId) || 0) + 1;
    const max = this.READY_TIMEOUT_MAX_RETRIES;
    this.logger.warn(
      (phase === 'authenticated'
        ? `Profile ${profileId} authenticated but not online within ${this.READY_TIMEOUT_MS / 1000}s (whatsapp-web.js ready-hang).`
        : `Profile ${profileId} showed neither a QR nor authentication within ${this.READY_TIMEOUT_MS / 1000}s (browser or page stuck).`) +
      ` Auto-recovery ${retries}/${max}.`,
    );
    try { await inst.engine?.destroy?.(); } catch (e) { this.logger.warn(`destroy failed: ${(e as Error).message}`); }
    this.engines.delete(profileId);
    if (retries > max) {
      this.logger.error(`Ready-timeout recovery exhausted for ${profileId}; leaving disconnected (manual reconnect needed).`);
      this.readyTimeoutRetries.delete(profileId);
      const updated = await prisma.profile
        .update({ where: { id: profileId }, data: { status: 'disconnected' }, select: { displayName: true } })
        .catch(() => null);
      this.realtime.emitConnectionStatus(profileId, 'disconnected');
      // Terminal disconnect. The ready-hang path previously emitted neither the webhook
      // event nor a user notification, so a stuck-offline profile went unnoticed.
      this.emitEvent(AppEvents.CONNECTION.DISCONNECTED, { profileId, reason: 'ready-timeout: recovery exhausted' });
      this.notifyOrgUsers(profileId, NotificationType.DISCONNECTION,
        '⚠️ Profile Disconnected',
        `${updated?.displayName || profileId} could not come online (WhatsApp Web ready-hang) and auto-recovery was exhausted. Re-link the profile.`,
        { profileId, reason: 'ready-timeout-exhausted' },
      ).catch(err => this.logger.warn(`Notification error (ready-timeout): ${err.message}`));
      return;
    }
    this.readyTimeoutRetries.set(profileId, retries);
    await prisma.profile.update({ where: { id: profileId }, data: { status: 'connecting' } }).catch(() => {});
    this.realtime.emitConnectionStatus(profileId, `reconnecting (${retries}/${max})`);
    this.connectProfile(profileId, true).catch(err =>
      this.logger.warn(`Ready-timeout reconnect failed for ${profileId}: ${(err as Error).message}`));
  }

  // Nobody scanned the QR in time. Not a failure: stop the engine so it stops cycling
  // (a fresh QR needs a fresh Connect) and keep the reconnect sweep from relaunching a
  // profile nobody is scanning. No notification or webhook — nothing went wrong.
  private async onQrWaitExpired(profileId: string): Promise<void> {
    const inst = this.engines.get(profileId);
    if (!inst || inst.status === 'connected') return;
    this.logger.log(
      `QR for ${profileId} was not scanned within ${this.QR_WAIT_TIMEOUT_MS / 1000}s; stopping the engine. Press Connect for a new QR.`,
    );
    try { await inst.engine?.destroy?.(); } catch (e) { this.logger.warn(`destroy failed: ${(e as Error).message}`); }
    this.engines.delete(profileId);
    this.readyTimeoutRetries.delete(profileId);
    this.manuallyDisconnected.add(profileId);
    await prisma.profile.update({ where: { id: profileId }, data: { status: 'disconnected' } }).catch(() => {});
    this.realtime.emitConnectionStatus(profileId, 'disconnected');
  }

  constructor(
    private readonly realtime: RealtimeEmitter,
    /** The app bus (EventEmitter2): the webhook dispatcher, the plugins and the metrics listen on it. */
    private readonly eventEmitter: { emit(event: string, ...values: unknown[]): unknown },
    /** The process this manager is in. It starts only where ENGINE_HOST points: the API unless ENGINE_HOST=worker. */
    private readonly host: 'api' | 'worker',
  ) {}

  private automation?: Automation;
  private gatedText?: GatedText;

  /**
   * Hands in the host's automations (its RuleEngineService) for inbound messages. The rule engine uses this manager, so
   * the host's Nest module calls this from its constructor rather than injecting one into the other: Nest builds every
   * module before onModuleInit starts an engine, so no message arrives before it is set.
   */
  useAutomation(run: Automation): void {
    this.automation = run;
  }

  /**
   * Hands in the host's send-gated path (daily caps, repeat suppression, floor delay), the way the auto-reject reply of
   * a call goes out, never engine.sendText. Set like useAutomation.
   */
  useGatedText(send: GatedText): void {
    this.gatedText = send;
  }

  /** Runs the profile's automations on an inbound message. */
  protected async processAutomation(message: IncomingMessage): Promise<InboundAutomationResult[]> {
    if (!this.automation) throw new Error('No automation to run: useAutomation was not called');
    return this.automation(message);
  }

  /** Sends a text through the send-gated path. */
  protected async sendGatedText(input: GatedTextInput): Promise<GatedTextResult> {
    if (!this.gatedText) throw new Error('No send-gated path: useGatedText was not called');
    return this.gatedText(input);
  }

  /** Notifies every user of the organization (the host's NotificationsService.createForOrg). */
  protected abstract notifyOrg(orgId: string, type: NotificationType, title: string, body: string, metadata?: Record<string, any>): Promise<unknown>;

  /**
   * Resolve a WhatsApp group's subject (name) via the engine, cached for 1h.
   * Falls back to `fallback` if the lookup fails/returns empty — never throws.
   */
  private async resolveGroupName(profileId: string, jid: string, fallback: string): Promise<string> {
    const cached = this.groupNameCache.get(jid);
    if (cached && Date.now() - cached.at < 3_600_000) return cached.name || fallback;
    try {
      const engine = this.engines.get(profileId)?.engine;
      if (engine) {
        const info = await engine.getGroupInfo(jid);
        const name = (info?.name || '').trim();
        if (name) {
          this.groupNameCache.set(jid, { name, at: Date.now() });
          return name;
        }
      }
    } catch (err) {
      this.logger.warn(`Group name resolve failed for ${jid}: ${(err as Error).message}`);
    }
    return fallback;
  }

  /**
   * One-off reconciliation of legacy @lid conversations: resolve each to the real
   * phone JID via the live engine, then MERGE into an existing phone conversation
   * (re-point messages, delete the @lid row) or CONVERT the row's jid+name in place.
   * Env-gated: RECONCILE_LID='dry' logs the plan only, 'run' executes. Idempotent —
   * once converted there are no @lid rows left, so re-runs are no-ops.
   */
  private async reconcileLid(profileId: string, dryRun: boolean): Promise<void> {
    if (this.reconciledLid.has(profileId)) return;
    this.reconciledLid.add(profileId);
    const engine = this.engines.get(profileId)?.engine;
    if (!engine?.resolveIdentity) { this.logger.warn('[reconcile-lid] engine has no resolveIdentity'); return; }
    const lidConvs = await prisma.conversation.findMany({ where: { profileId, jid: { endsWith: '@lid' } } });
    this.logger.warn(`[reconcile-lid] ${dryRun ? 'DRY-RUN' : 'EXECUTE'} for ${profileId}: ${lidConvs.length} @lid conversation(s)`);
    for (const conv of lidConvs) {
      try {
        const ident = await engine.resolveIdentity(conv.jid);
        if (!ident?.phoneJid) { this.logger.warn(`[reconcile-lid] ${conv.jid}: UNRESOLVED (leaving as-is)`); continue; }
        const phoneJid = ident.phoneJid;
        const name = ident.name || conv.name;
        const sibling = await prisma.conversation.findFirst({ where: { profileId, jid: phoneJid } });
        if (sibling && sibling.id !== conv.id) {
          const msgs = await prisma.message.count({ where: { conversationId: conv.id } });
          this.logger.warn(`[reconcile-lid] MERGE ${conv.jid} -> ${phoneJid} (into ${sibling.id}, re-point ${msgs} msg, delete @lid row)`);
          if (!dryRun) {
            await prisma.message.updateMany({ where: { conversationId: conv.id }, data: { conversationId: sibling.id } });
            await prisma.conversation.update({ where: { id: sibling.id }, data: { unreadCount: { increment: conv.unreadCount || 0 } } });
            await prisma.conversation.delete({ where: { id: conv.id } });
          }
        } else {
          this.logger.warn(`[reconcile-lid] CONVERT ${conv.jid} -> ${phoneJid}, name="${name}"`);
          if (!dryRun) {
            await prisma.conversation.update({
              where: { id: conv.id },
              data: { jid: phoneJid, name, metadata: { ...((conv.metadata as any) || {}), lidJid: conv.jid } },
            });
          }
        }
      } catch (err) {
        this.logger.warn(`[reconcile-lid] ${conv.jid}: ERROR ${(err as Error).message}`);
      }
    }
    this.logger.warn('[reconcile-lid] done');
  }

  /**
   * One-off reconciliation of group conversation names: set conversation.name to
   * the live WhatsApp group subject (engine.getGroupInfo) for every @g.us row,
   * fixing rows previously created with a sender's pushName. Env-gated by
   * RECONCILE_LID ('dry' logs, 'run' writes). Idempotent.
   */
  private async reconcileGroupNames(profileId: string, dryRun: boolean): Promise<void> {
    if (this.reconciledGroups.has(profileId)) return;
    this.reconciledGroups.add(profileId);
    const engine = this.engines.get(profileId)?.engine;
    if (!engine?.getGroupInfo) return;
    const groups = await prisma.conversation.findMany({
      where: { profileId, OR: [{ type: 'group' }, { jid: { endsWith: '@g.us' } }] },
    });
    this.logger.warn(`[reconcile-groups] ${dryRun ? 'DRY-RUN' : 'EXECUTE'} for ${profileId}: ${groups.length} group(s)`);
    for (const g of groups) {
      try {
        const info = await engine.getGroupInfo(g.jid);
        const subject = (info?.name || '').trim();
        if (subject && subject !== g.name) {
          this.logger.warn(`[reconcile-groups] ${g.jid}: "${g.name}" -> "${subject}"`);
          if (!dryRun) await prisma.conversation.update({ where: { id: g.id }, data: { name: subject } });
        } else {
          this.logger.warn(`[reconcile-groups] ${g.jid}: subject="${subject || '(empty)'}" (no change)`);
        }
      } catch (err) {
        this.logger.warn(`[reconcile-groups] ${g.jid}: ERROR ${(err as Error).message}`);
      }
    }
    this.logger.warn('[reconcile-groups] done');
  }

  /** Normalize a whatsapp-web.js timestamp (sec or ms) into a sane Date. */
  private normalizeTimestamp(raw: any): Date {
    const t = Number(raw);
    if (!t) return new Date();
    const ms = t > 10_000_000_000 ? t : t * 1000;
    const d = new Date(ms);
    if (isNaN(d.getTime()) || d.getFullYear() > 2100 || d.getFullYear() < 2000) return new Date();
    return d;
  }

  /**
   * Best-effort history sync, run in the background right after a profile connects.
   * Pulls the most recent chats + their latest messages from WhatsApp and persists
   * them so existing conversations appear in the dashboard (the live stream only
   * delivers NEW messages from connect onward). Bounded by HISTORY_SYNC_CHATS /
   * HISTORY_SYNC_MESSAGES, deduped by messageId, and intentionally SILENT: no
   * automation, webhooks, or notifications fire for historical messages.
   */
  private async syncRecentHistory(profileId: string): Promise<void> {
    if (this.syncingHistory.has(profileId)) return;
    const engine = this.engines.get(profileId)?.engine as any;
    if (!engine?.getRecentChats) {
      this.logger.debug(`History sync skipped for ${profileId}: engine has no getRecentChats`);
      return;
    }
    this.syncingHistory.add(profileId);
    try {
      const chatLimit = Math.max(1, Math.min(100, Number(process.env.HISTORY_SYNC_CHATS) || 20));
      const perChat = Math.max(1, Math.min(100, Number(process.env.HISTORY_SYNC_MESSAGES) || 20));
      this.logger.log(`History sync starting for ${profileId} (chats=${chatLimit}, perChat=${perChat})`);

      const profile = await prisma.profile.findUnique({
        where: { id: profileId }, select: { phoneNumber: true },
      });
      const selfDigits = (profile?.phoneNumber || '').replace(/\D/g, '');
      const selfJid = selfDigits ? `${selfDigits}@s.whatsapp.net` : '';

      const chats = await engine.getRecentChats(chatLimit, perChat);
      let newConvos = 0, newMsgs = 0;

      // Optional webhook backfill (opt-in). Messages this sync inserts are ones the
      // live stream never saw — they'd already be in the DB otherwise — i.e. exactly
      // what arrived while the profile was disconnected. Collect the incoming ones
      // (within the window, bounded) and replay them to the webhook after the sync.
      const backfillEnabled =
        String(process.env.WEBHOOK_BACKFILL_ON_RECONNECT).toLowerCase() === 'true';
      const backfillWindowHours = Math.max(1, Number(process.env.WEBHOOK_BACKFILL_WINDOW_HOURS) || 24);
      const backfillCutoff = new Date(Date.now() - backfillWindowHours * 3_600_000);
      const BACKFILL_MAX = 200;
      const missed: Array<{
        id: string; senderJid: string; type: string;
        content: Record<string, any>; timestamp: Date; conversationId: string;
      }> = [];

      for (const chat of chats || []) {
        try {
          const rawJid: string = chat?.jid || '';
          if (!rawJid) continue;
          const isGroup = !!chat.isGroup || rawJid.includes('@g.us');
          let jid = isGroup ? rawJid : rawJid.replace('@c.us', '@s.whatsapp.net');
          if (!isGroup && jid.includes('@lid')) {
            try {
              const ident = engine.resolveIdentity ? await engine.resolveIdentity(jid) : null;
              if (ident?.phoneJid) jid = ident.phoneJid;
            } catch { /* keep lid jid */ }
          }

          let conversation = await prisma.conversation.findFirst({ where: { profileId, jid } });
          if (!conversation) {
            conversation = await prisma.conversation.create({
              data: { profileId, jid, name: chat.name || jid, type: isGroup ? 'group' : 'user' },
            });
            newConvos++;
          }

          let lastTs: Date | null = null;
          for (const m of chat.messages || []) {
            const msgType: string = m?.type || 'chat';
            if (isSystemMessageType(msgType)) continue;
            const messageId: string = m?.id || '';
            if (!messageId) continue;
            const exists = await prisma.message.findFirst({
              where: { profileId, messageId }, select: { id: true },
            });
            if (exists) continue;

            const content: Record<string, any> = {};
            if (m.body) content.text = m.body;
            if (m.hasMedia) content.hasMedia = true;

            const fromMe = !!m.fromMe;
            const senderJid = fromMe
              ? (selfJid || jid)
              : (isGroup ? (m.author || m.from || jid) : jid);
            const ts = this.normalizeTimestamp(m.timestamp);

            const created = await prisma.message.create({
              data: {
                profileId,
                conversationId: conversation.id,
                messageId,
                direction: fromMe ? 'outgoing' : 'incoming',
                senderJid,
                type: msgType === 'chat' ? 'text' : msgType,
                content,
                status: fromMe ? 'sent' : 'received',
                timestamp: ts,
              },
            }).catch((err: unknown) => {
              // Saved meanwhile, by the message event or a send: a message is stored once per profile.
              if ((err as { code?: string })?.code === 'P2002') return null;
              throw err;
            });
            if (!created) continue;
            newMsgs++;
            if (!lastTs || ts > lastTs) lastTs = ts;
            if (backfillEnabled && !fromMe && ts >= backfillCutoff && missed.length < BACKFILL_MAX) {
              missed.push({
                id: created.id, senderJid, type: created.type,
                content, timestamp: ts, conversationId: conversation.id,
              });
            }
          }

          if (lastTs) {
            await prisma.conversation
              .update({ where: { id: conversation.id }, data: { lastMessageAt: lastTs } })
              .catch(() => {});
          }
        } catch (err) {
          this.logger.warn(`History sync: skip chat ${chat?.jid}: ${(err as Error).message}`);
        }
      }

      this.logger.log(`History sync done for ${profileId}: +${newConvos} conversations, +${newMsgs} messages`);

      // Replay the missed incoming messages to the webhook, oldest first, using the
      // same MESSAGE.RECEIVED shape as the live path (plus a `backfilled` flag so
      // consumers can tell them apart). Automation/notifications are NOT re-run.
      if (backfillEnabled && missed.length > 0) {
        missed.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
        for (const msg of missed) {
          this.emitEvent(AppEvents.MESSAGE.RECEIVED, {
            profileId,
            id: msg.id,
            from: msg.senderJid,
            body: msg.content?.text ?? msg.content?.caption ?? '',
            type: msg.type,
            hasMedia: !!(msg.content?.url || msg.content?.hasMedia),
            timestamp: msg.timestamp,
            conversationId: msg.conversationId,
            backfilled: true,
          });
        }
        this.logger.log(`Webhook backfill: replayed ${missed.length} missed incoming message(s) for ${profileId} (window ${backfillWindowHours}h)`);
      }
    } finally {
      this.syncingHistory.delete(profileId);
    }
  }

  /**
   * Publish an application-bus event (dot-namespaced). Fire-and-forget: never let
   * a listener error disrupt the WhatsApp engine callback that produced it. The
   * WebhookDispatcher and plugin loader consume these.
   */
  private emitEvent(event: string, payload: Record<string, unknown>): void {
    try {
      this.eventEmitter.emit(event, payload);
    } catch (err) {
      this.logger.warn(`Failed to emit '${event}': ${(err as Error).message}`);
    }
  }

  /**
   * On module init, where ENGINE_HOST points, once this process holds the engine host lock:
   * 1. Reset stale 'connected' profiles to 'disconnected'
   * 2. Auto-reconnect profiles that have valid session data
   */
  async onModuleInit() {
    // Only the process ENGINE_HOST names resets profile status and reconnects sessions: the other one owns them, and
    // two processes connecting the same session is a split brain.
    if ((process.env.ENGINE_HOST === 'worker' ? 'worker' : 'api') !== this.host) {
      if (this.host === 'api') this.logger.warn('ENGINE_HOST=worker: API EngineManagerService skipping autoReconnect (worker owns sessions)');
      return;
    }
    // Two processes ENGINE_HOST names (two replicas, or an api and a worker that disagree on it): the lock lets one
    // run the engines. The other serves the rest meanwhile, and starts them when the first one stops.
    if (process.env.ENGINE_HOST_LOCK !== 'off') {
      const lock = (this.hostLock = new EngineHostLock(this.logger));
      if (!(await lock.tryTake())) {
        void lock.take().then((held) => (held ? this.startHosting() : undefined))
          .catch((error) => this.logger.error(`Starting the engines failed: ${(error as Error).message}`));
        return;
      }
    }
    await this.startHosting();
  }

  /** Starts the engines of this process: it is their host and holds the lock. */
  private async startHosting() {
    if (this.stopping) return;
    setHostingEngines(true);
    this.logger.log(`${this.host === 'worker' ? 'Worker ' : ''}EngineManagerService initializing...`);
    // Before any engine starts, so that every incoming message has its copy.
    this.inboundQueue = new InboundQueue((profileId) => this.inboundDeps(profileId));

    // Calls left "ringing" by the previous process lost their ring timers. Not awaited and never throws:
    // a calls table that is missing or slow must not hold the boot (or the reconnects) back.
    closeStaleRingingCalls()
      .then((n) => { if (n) this.logger.log(`Closed ${n} call(s) left ringing by the previous process`); })
      .catch((e) => this.logger.warn(`stale call sweep failed: ${(e as Error).message}`));

    const envEngine = process.env.DEFAULT_ENGINE;
    if (envEngine && !['whatsapp-web-js', 'baileys', 'mock'].includes(envEngine)) {
      this.logger.warn(`DEFAULT_ENGINE='${envEngine}' is not a valid engine; profiles without an explicit engine will use whatsapp-web-js`);
    }

    try {
      // Step 1: Reset all profiles that show as 'connected' in the database
      // (since we just started, no engines are actually running)
      const staleProfiles = await prisma.profile.findMany({
        where: { status: 'connected' },
        select: { id: true, displayName: true },
      });

      if (staleProfiles.length > 0) {
        this.logger.warn(`Found ${staleProfiles.length} stale 'connected' profiles, resetting to 'disconnected'`);
        
        await prisma.profile.updateMany({
          where: { status: 'connected' },
          data: { status: 'disconnected' },
        });

        staleProfiles.forEach(p => {
          this.logger.log(`Reset profile to disconnected: ${p.displayName || p.id}`);
        });
      }

      // Step 2: Auto-reconnect profiles that have valid session data
      await this.autoReconnectProfiles();

      // Step 3: Start the periodic reconnect sweep (safety net for outages that
      // outlast the inline retries). API mode only — the worker path returned early.
      if (this.RECONNECT_SWEEP_INTERVAL_MS > 0 && !this.stopping) {
        this.reconnectSweepTimer = setInterval(() => {
          this.reconnectSweep().catch(err =>
            this.logger.warn(`Reconnect sweep tick error: ${(err as Error).message}`));
        }, this.RECONNECT_SWEEP_INTERVAL_MS);
        this.logger.log(`Reconnect sweep enabled (every ${Math.round(this.RECONNECT_SWEEP_INTERVAL_MS / 1000)}s)`);
      }

    } catch (error) {
      this.logger.error('Error in startHosting:', error);
    }
  }


  /**
   * Periodic safety net: reconnect profiles stuck 'disconnected' that still hold a
   * valid session (e.g. a network/hang outage that outlasted the inline retries).
   * Skips profiles the operator disconnected on purpose, those already
   * (re)connecting, and logged-out sessions (which need a fresh QR). Runs forever
   * on RECONNECT_SWEEP_INTERVAL_MS so an outage of any length eventually recovers.
   */
  private async reconnectSweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const profiles = await prisma.profile.findMany({
        where: { status: 'disconnected' },
        select: { id: true, displayName: true, manuallyDisconnectedAt: true },
      });
      let attempted = 0;
      for (const profile of profiles) {
        // Disconnected on purpose: recorded in the row (it outlives a restart), and in memory for an unscanned QR.
        if (profile.manuallyDisconnectedAt || this.manuallyDisconnected.has(profile.id)) continue;
        if (this.engines.has(profile.id)) continue;              // already (re)connecting
        if (!(await hasValidSession(profile.id))) continue;  // logged out — needs QR
        this.logger.log(`Reconnect sweep: attempting ${profile.displayName || profile.id}`);
        this.connectProfile(profile.id, true).catch(err =>
          this.logger.warn(`Reconnect sweep failed for ${profile.displayName || profile.id}: ${(err as Error).message}`));
        attempted++;
        await new Promise(r => setTimeout(r, 2000)); // pace, don't overwhelm WhatsApp
      }
      if (attempted > 0) this.logger.log(`Reconnect sweep attempted ${attempted} profile(s)`);
    } catch (err) {
      this.logger.warn(`Reconnect sweep error: ${(err as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Auto-reconnect profiles that have existing session credentials
   * This allows profiles to resume connection after API restart without QR scan.
   * A profile someone disconnected is left alone until someone connects it.
   */
  private async autoReconnectProfiles() {
    this.logger.log('Checking for profiles with valid sessions to auto-reconnect...');
    
    try {
      // Get all profiles
      const profiles = await prisma.profile.findMany({
        select: { id: true, displayName: true, manuallyDisconnectedAt: true },
      });

      let reconnectedCount = 0;
      
      for (const profile of profiles) {
        if (this.stopping) break; // shutting down: start no more
        if (profile.manuallyDisconnectedAt) continue; // someone disconnected it: a restart does not undo that
        if (!(await hasValidSession(profile.id))) {
          this.logger.debug(`No session found for profile: ${profile.displayName || profile.id}`);
          continue;
        }

        try {
          
          // Session exists, auto-reconnect
          this.logger.log(`Auto-reconnecting profile: ${profile.displayName || profile.id}`);
          
          // Connect in background (don't await to avoid blocking startup)
          this.connectProfile(profile.id, true)
            .then(result => {
              this.logger.log(`Auto-reconnect result for ${profile.displayName || profile.id}: ${result.message}`);
            })
            .catch(async (err) => {
              this.logger.error(`Auto-reconnect failed for ${profile.displayName || profile.id}:`, err);
              // The session is kept: what fails here (the database, the engine's set-up) is not the session, and
              // deleting it would force a new QR scan. The reconnect sweep (when on) and Connect try again. A
              // session WhatsApp no longer accepts is cleared when WhatsApp says so (onDisconnected).

              // Ensure DB status is reset
              try {
                await prisma.profile.update({
                  where: { id: profile.id },
                  data: { status: 'disconnected' },
                });
              } catch (dbErr) {
                this.logger.error(`Failed to reset profile status:`, dbErr);
              }
            });
          
          reconnectedCount++;
          
          // Small delay between reconnects to avoid overwhelming WhatsApp
          await new Promise(resolve => setTimeout(resolve, 2000));
          
        } catch (reconnectErr: any) {
          this.logger.error(`Failed to reconnect profile ${profile.displayName || profile.id}: ${reconnectErr.message}`);
        }
      }

      if (reconnectedCount > 0) {
        this.logger.log(`Initiated auto-reconnect for ${reconnectedCount} profile(s)`);
      } else {
        this.logger.log('No profiles with valid sessions found for auto-reconnect');
      }
      
    } catch (error: any) {
      this.logger.warn(`Could not check sessions directory: ${error.message}`);
    }
  }


  async onModuleDestroy() {
    this.stopping = true;
    setHostingEngines(false);
    if (this.reconnectSweepTimer) {
      clearInterval(this.reconnectSweepTimer);
      this.reconnectSweepTimer = null;
    }
    // A pending QR-wait or ready deadline must not fire once shutdown has begun.
    this.watchdog.clearAll();
    // Cleanup all engines on shutdown
    for (const [profileId, instance] of this.engines) {
      try {
        await instance.engine.destroy?.();
        this.logger.log(`Engine destroyed for profile ${profileId}`);
      } catch (error) {
        this.logger.error(`Error destroying engine for ${profileId}:`, error);
      }
    }
    this.engines.clear();
    // After the engines: no message comes in any more, and the copies being saved are waited for.
    await this.inboundQueue?.close().catch((error) => this.logger.warn(`Inbound queue close: ${(error as Error).message}`));
    // Last: a process that waits for the lock starts its engines only once these are stopped.
    await this.hostLock?.release();
  }

  /**
   * Resolve which engine to instantiate for a profile.
   * Precedence: validated profile.engine -> DEFAULT_ENGINE env -> whatsapp-web-js.
   * See architecture/multi-engine-sop.md. EngineFactory.create() is used (never
   * getOrCreate) — EngineManager.engines is the sole instance owner.
   */
  private resolveEngineType(engineField?: string | null): EngineType {
    return resolveEngineTypeShared(engineField, {
      defaultEngine: process.env.DEFAULT_ENGINE,
      warn: (m) => this.logger.warn(m),
    });
  }

  /**
   * Initialize and connect a WhatsApp engine for a profile
   */

  /**
   * Handle one inbound WhatsApp message: skip own/system messages, dedup the
   * conversation (incl. @lid resolution + group-subject), build the content
   * object, persist the message, update the conversation (+ optional auto-read),
   * emit realtime + app-bus + notification, auto-create the contact, and run
   * automation. Extracted verbatim from the onMessage engine callback so the API
   * and worker can share one implementation; behaviour is identical.
   * See architecture/engine-worker-migration-sop.md.
   */
  private async handleInboundMessage(message: any, profileId: string): Promise<void> {
    await handleInboundMessageShared(message, profileId, this.inboundDeps(profileId), this.inboundQueue);
  }

  /** What saving an incoming message of the profile needs, here or from the inbound queue. */
  private inboundDeps(profileId: string): InboundMessageDeps {
    return {
      logger: this.logger,
      getEngine: () => this.engines.get(profileId)?.engine,
      resolveGroupName: (jid, fallback) => this.resolveGroupName(profileId, jid, fallback),
      emitRealtime: (payload) => this.realtime.emitMessage(profileId, payload),
      emitOutgoing: (message) => this.realtime.emitOutgoingMessage(profileId, message),
      emitMessageReceived: (payload) => this.emitEvent(AppEvents.MESSAGE.RECEIVED, payload),
      notify: (title, body, meta) => this.notifyOrgUsers(profileId, NotificationType.MESSAGE, title, body, meta),
      processAutomation: (msg) => this.processAutomation(msg),
      autoReadOnReceive: process.env.AUTO_READ_ON_RECEIVE === 'true',
    };
  }

  /**
   * Connects a profile. `unattended`: nobody pressed Connect (the server started, or an engine was lost or stuck), so
   * nobody is looking at the QR it may show. A number that was online before shows one when WhatsApp unlinked it
   * meanwhile: the organization is told.
   */
  async connectProfile(profileId: string, unattended = false): Promise<{ status: string; message: string }> {
    // Defense-in-depth: profileId is server-generated (uuid) and the DB lookup below
    // already rejects unknown ids, but validate the shape up front so it can NEVER
    // reach the SESSIONS_DIR/<profileId> filesystem paths (path traversal) even if a
    // future caller skips the lookup.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(profileId)) {
      throw new Error('Invalid profileId');
    }
    this.logger.log(`Connecting profile: ${profileId}`);
    // A (re)connect clears any "manually disconnected" marker so the reconnect
    // sweep watches this profile again.
    this.manuallyDisconnected.delete(profileId);

    // Check if already connected
    const existing = this.engines.get(profileId);
    if (existing && existing.status === 'connected') {
      return { status: 'already_connected', message: 'Profile already connected' };
    }

    // Destroy any existing engine instance (e.g. from a failed previous attempt)
    if (existing) {
      this.logger.log(`Destroying stale engine instance for ${profileId}`);
      try {
        await existing.engine.destroy?.();
      } catch (e) {
        this.logger.warn(`Error destroying stale engine: ${(e as Error).message}`);
      }
      this.engines.delete(profileId);
    }

    // Get profile from database
    const profile = await prisma.profile.findUnique({
      where: { id: profileId },
    });

    if (!profile) {
      throw new Error('Profile not found');
    }

    // Update status to connecting; a connect also ends a manual disconnect.
    await prisma.profile.update({
      where: { id: profileId },
      data: { status: 'connecting', manuallyDisconnectedAt: null },
    });

    // Create engine config with callbacks
    const sessionsBase = sessionsDir();
    // From the row, not the argument: only an id the database knows names a directory.
    const sessionDir = path.join(sessionsBase, profile.id);

    // Clean up stale Chromium lock files from previous container runs
    // Without this, Puppeteer refuses to launch: "The profile appears to be in use by another Chromium process"
    await cleanupStaleLockFiles(sessionDir, this.logger);
    
    const engineConfig: EngineConfig = {
      profileId,
      sessionDir,
      // Server switch, default off: launches WhatsApp Web with call-media hooks (dashboard answering, phase 2). Only in
      // the API, where the media server runs: a worker that hosts the engines cannot answer calls in the dashboard.
      callMedia: { enabled: this.host === 'api' && process.env.CALLS_MEDIA_ENABLED === 'true' },
      onQR: async (qr: string) => {
        this.logger.log(`QR code received for profile ${profileId}`);
        // A QR means the page loaded and WhatsApp is waiting for a human: not a hang.
        this.watchdog.qrIssued(profileId);
        if (unattended && profile.lastConnectedAt) {
          unattended = false; // once: WhatsApp draws a new QR every 20 s
          this.notifyOrgUsers(profileId, NotificationType.DISCONNECTION,
            '⚠️ Profile Disconnected',
            `${profile.displayName || profileId} is offline: WhatsApp asks for its QR code to be scanned. Open the profile and scan it with the phone.`,
            { profileId, reason: 'qr-required' },
          ).catch(err => this.logger.warn(`Notification error (qr-required): ${err.message}`));
        }
        
        try {
          // Convert QR string to data URL for frontend <img> display
          const qrDataUrl = await qrImage(qr);
          
          // Emit QR data URL to WebSocket clients
          this.realtime.emitQrUpdate(profileId, qrDataUrl);
          this.emitEvent(AppEvents.CONNECTION.QR, { profileId, qr: qrDataUrl });
          this.logger.log(`QR code emitted via WebSocket for profile ${profileId}`);
        } catch (error) {
          this.logger.error(`Error generating QR data URL:`, error);
          // Fallback: send raw QR string
          this.realtime.emitQrUpdate(profileId, qr);
        }
      },
      // The QR was scanned (or a stored session accepted): 'ready' must follow soon.
      onAuthenticated: () => this.watchdog.authenticated(profileId),
      onReady: async (phone: string, pushName: string) => {
        this.logger.log(`Profile ${profileId} connected: ${phone} (${pushName})`);
        // Reached 'ready' — cancel the watchdog and reset its retry counter.
        this.clearReadyTimer(profileId);
        this.readyTimeoutRetries.delete(profileId);

        // Phone number guard: if user initially registered the profile with a
        // specific phone number, refuse to silently overwrite it with a
        // different WhatsApp account. The frontend listens for
        // 'connection:status' status='error' and shows the toast.
        const existing = await prisma.profile.findUnique({
          where: { id: profileId },
          select: { phoneNumber: true, displayName: true },
        });
        const expected = (existing?.phoneNumber || '').replace(/\D/g, '');
        const actual = (phone || '').replace(/\D/g, '');
        if (expected && expected !== actual) {
          this.logger.warn(
            `Profile ${profileId}: scanned WA number ${actual} does not match expected ${expected}. Disconnecting.`,
          );
          this.realtime.emitConnectionStatus(
            profileId,
            'error',
            `Scanned number does not match this profile. Expected ${expected}, got ${actual}.`,
          );
          // Disconnect the just-linked engine; user can rescan with the correct device.
          try {
            const instance2 = this.engines.get(profileId);
            await instance2?.engine.disconnect();
          } catch (err) {
            this.logger.warn(`Failed to disconnect mismatched engine: ${(err as Error).message}`);
          }
          this.engines.delete(profileId);
          await prisma.profile.update({
            where: { id: profileId },
            data: { status: 'disconnected' },
          });
          return;
        }

        // Update engine instance status
        const instance = this.engines.get(profileId);
        if (instance) {
          instance.status = 'connected';
        }

        // Update database
        await prisma.profile.update({
          where: { id: profileId },
          data: {
            status: 'connected',
            phoneNumber: phone,
            lastConnectedAt: new Date(),
          },
        });

        // Emit connection status via WebSocket
        this.realtime.emitConnectionStatus(profileId, 'connected', phone);
        this.emitEvent(AppEvents.CONNECTION.READY, { profileId, phone, pushName });

        // === Notification: profile connected ===
        this.notifyOrgUsers(profileId, NotificationType.CONNECTION,
          '✅ Profile Connected',
          `${profile.displayName || phone} is now connected`,
          { profileId, phone },
        ).catch(err => this.logger.warn(`Notification error (connection): ${err.message}`));

        // RECONCILE_LID first runs the one-off @lid and group-name reconciliation ('dry' logs the plan, 'run' writes),
        // so it never races the history sync over the same conversations.
        const dryRun = process.env.RECONCILE_LID !== 'run';
        const reconciled = process.env.RECONCILE_LID
          ? this.reconcileLid(profileId, dryRun)
              .catch((e) => this.logger.warn(`reconcile-lid failed: ${(e as Error).message}`))
              .then(() => this.reconcileGroupNames(profileId, dryRun))
              .catch((e) => this.logger.warn(`reconcile-groups failed: ${(e as Error).message}`))
          : Promise.resolve();

        // Background, best-effort: pull recent chats + their latest messages so
        // existing conversations show up in the dashboard (whatsapp-web.js only
        // streams NEW messages from connect onward). Bounded + deduped; never blocks
        // connect. Disable with HISTORY_SYNC_ON_CONNECT=false.
        if (process.env.HISTORY_SYNC_ON_CONNECT !== 'false') {
          reconciled.then(() => this.syncRecentHistory(profileId)).catch(err =>
            this.logger.warn(`History sync failed for ${profileId}: ${(err as Error).message}`));
        }
      },
      onDisconnected: async (reason: string) => {
        this.logger.log(`Profile ${profileId} disconnected: ${reason}`);
        this.clearReadyTimer(profileId);

        // Update engine instance status
        const instance = this.engines.get(profileId);
        if (instance) {
          instance.status = 'disconnected';
        }

        // Only clear session folder for actual session invalidation (logged out, expired)
        // Do NOT clear for temporary errors like 'Stream Errored' or 'Connection Failure'
        // as these may recover on reconnect
        const isSessionInvalid = isSessionInvalidReason(reason);
        
        if (isSessionInvalid) {
          this.logger.warn(`Session invalidated for ${profileId}, clearing session folder for fresh QR`);
          // Close the browser before deleting its profile dir, and drop the dead engine so
          // nothing keeps running against a deleted directory. On a whatsapp-web.js LOGOUT
          // its own event handler is still mid-flight here; the rejection it raises once
          // the page is gone is absorbed by the process-level guard
          // (installBrowserRejectionGuard) instead of crashing the process.
          try {
            await instance?.engine?.destroy?.();
          } catch (e) {
            this.logger.warn(`Error destroying engine after session invalidation: ${(e as Error).message}`);
          }
          this.engines.delete(profileId);
          try {
            const fs = await import('fs/promises');
            await fs.rm(sessionDir, { recursive: true, force: true });
            this.logger.log(`Session folder cleared for ${profileId}`);
          } catch (err) {
            this.logger.error(`Failed to clear session folder:`, err);
          }
          
          // Update database
          await prisma.profile.update({
            where: { id: profileId },
            data: { status: 'disconnected' },
          });
          this.realtime.emitConnectionStatus(profileId, 'disconnected');
          this.emitEvent(AppEvents.CONNECTION.DISCONNECTED, { profileId, reason });

          // === Notification: session invalidated ===
          this.notifyOrgUsers(profileId, NotificationType.DISCONNECTION,
            '⚠️ Profile Disconnected',
            `${profile.displayName || profileId} was disconnected: ${reason}`,
            { profileId, reason },
          ).catch(err => this.logger.warn(`Notification error (disconnection): ${err.message}`));
        } else {

          // Temporary disconnect — attempt auto-retry with exponential backoff
          const maxRetries = 3;
          const baseDelay = 5000; // 5 seconds
          
          // Clean up the failed engine instance first
          try {
            await instance?.engine?.destroy?.();
          } catch (e) {
            this.logger.warn(`Error destroying engine before retry: ${(e as Error).message}`);
          }
          this.engines.delete(profileId);
          // Whatever held its page (a call answered in the dashboard) went with it: say so now, not after the retries.
          this.emitEvent(InternalEngineEvents.ENGINE_LOST, { profileId, reason } satisfies EngineLostPayload);

          for (let attempt = 1; attempt <= maxRetries; attempt++) {
            const delay = baseDelay * Math.pow(3, attempt - 1); // 5s, 15s, 45s
            this.logger.log(`Auto-retry ${attempt}/${maxRetries} for ${profileId} in ${delay / 1000}s (reason: ${reason})`);
            
            // Emit reconnecting status so frontend shows progress
            await prisma.profile.update({
              where: { id: profileId },
              data: { status: 'connecting' },
            });
            this.realtime.emitConnectionStatus(profileId, `reconnecting (${attempt}/${maxRetries})`);
            
            await new Promise(resolve => setTimeout(resolve, delay));
            
            try {
              const result = await this.connectProfile(profileId, true);
              if (result.status === 'connecting' || result.status === 'already_connected') {
                this.logger.log(`Auto-retry successful for ${profileId} on attempt ${attempt}`);
                return; // Success, exit the retry loop
              }
            } catch (retryErr: any) {
              this.logger.warn(`Auto-retry attempt ${attempt}/${maxRetries} failed for ${profileId}: ${retryErr.message}`);
            }
          }
          
          // All retries exhausted
          this.logger.error(`All ${maxRetries} auto-retry attempts failed for ${profileId}`);
          await prisma.profile.update({
            where: { id: profileId },
            data: { status: 'disconnected' },
          });
          this.realtime.emitConnectionStatus(profileId, 'disconnected');
          this.emitEvent(AppEvents.CONNECTION.DISCONNECTED, { profileId, reason: 'max retries exhausted' });
          // A transient disconnect that never recovered is a terminal state an operator
          // should act on — notify org users (previously only session-invalidation did).
          this.notifyOrgUsers(profileId, NotificationType.DISCONNECTION,
            '⚠️ Profile Disconnected',
            `${profile.displayName || profileId} disconnected (${reason}) and auto-recovery failed after ${maxRetries} attempts. Manual reconnect needed.`,
            { profileId, reason: 'max-retries-exhausted' },
          ).catch(err => this.logger.warn(`Notification error (retry-exhausted): ${err.message}`));
        }
      },
      onMessage: async (message: any) => this.handleInboundMessage(message, profileId),
      onMessageAck: async (messageId: string, status: string) => {
        try {
          // Shared, guarded ack update: a null result means the ack had no resolvable
          // id and was skipped. The guard lives in applyAckStatusUpdate so both
          // engine-manager forks share ONE implementation (an absent id would otherwise
          // degrade updateMany to WHERE 1=1 and rewrite every message + deadlock).
          const ack = await applyAckStatusUpdate(messageId, status);
          if (!ack) {
            this.logger.warn(`[ACK] Ignoring ack with no message id (status: ${status})`);
            // Surface it as a metric too: a WhatsApp Web key rename makes EVERY ack
            // land here, freezing outbound status at `pending`, and a log line alone
            // kept that invisible to monitoring for ~10 days.
            this.emitEvent(InternalEngineEvents.ENGINE_ACK_DROPPED, { profileId, status });
            return;
          }
          const { prior, count } = ack;
          this.logger.log(`[ACK] Message ${messageId} → status: ${status} (updated ${count})`);

          // Emit WebSocket event for real-time UI updates
          this.realtime.emitMessageAck(profileId, messageId, status);

          // Emit on the app bus only for delivery-meaningful acks (skip
          // pending/sent — 'sent' is already published by the outbound path).
          const ackEvent =
            status === 'delivered'
              ? AppEvents.MESSAGE.DELIVERED
              : status === 'read' || status === 'played'
                ? AppEvents.MESSAGE.READ
                : null;
          if (ackEvent) {
            this.emitEvent(ackEvent, { profileId, messageId, status });
          }

          // Cold-circuit health: evaluate the breaker ONCE, on the first terminal
          // transition of a COLD message (delivered/read/played = success, unknown =
          // failure). Later acks on the same message don't re-run the state machine.
          const TERMINAL_ACKS = ['delivered', 'read', 'played', 'unknown'];
          const wasTerminal = prior ? TERMINAL_ACKS.includes(prior.status) : false;
          if (prior?.lane === 'cold' && !wasTerminal && TERMINAL_ACKS.includes(status)) {
            const success = status === 'delivered' || status === 'read' || status === 'played';
            const transition = await evaluateColdCircuit(profileId, success);
            if (transition === 'opened') {
              this.notifyOrgUsers(profileId, NotificationType.SYSTEM, '🧊 Cold circuit opened',
                'Cold (business-initiated) sends are paused after repeated delivery failures — the number is likely rate-locked. Replies still work; it will auto-retry after a cooldown.',
                { profileId, reason: 'cold-circuit-open' },
              ).catch((err) => this.logger.warn(`Notification error (cold-circuit-open): ${err.message}`));
            } else if (transition === 'closed') {
              this.notifyOrgUsers(profileId, NotificationType.SYSTEM, '✅ Cold circuit recovered',
                'Cold sending recovered and has resumed.',
                { profileId, reason: 'cold-circuit-closed' },
              ).catch((err) => this.logger.warn(`Notification error (cold-circuit-closed): ${err.message}`));
            }
          }
        } catch (error) {
          this.logger.warn(`Failed to update message ack: ${(error as Error).message}`);
        }
      },
      // Both call callbacks hand over to the runtime synchronously and return nothing: it registers the ringing
      // step of a call when it is called, and the later signals of that call wait for the step, which only works
      // if the offer is handed over before them. So the profile's settings are NOT awaited here: they go as the
      // read in progress and the ringing step awaits them. Neither callback throws or rejects into the adapter.
      onCall: (call) => {
        const settings = prisma.profile
          .findUnique({ where: { id: profileId }, select: { settings: true } })
          .then((p) => (p?.settings ?? null) as AutoRejectCallSettings | null)
          .catch((e) => {
            this.logger.warn(`call settings read failed: ${(e as Error).message}`);
            return null;
          });
        handleEngineCall(call, this.callDeps(profileId, settings)).catch((e) =>
          this.logger.warn(`onCall handler failed: ${(e as Error).message}`),
        );
        // After the hand-over, never before it (see above). The call coordinator follows the calls it answers through
        // these: once a call is answered in the dashboard its `ended` no longer moves the stored outcome.
        this.emitEvent(InternalEngineEvents.CALL_ENGINE_SIGNAL, {
          profileId,
          waCallId: call.id,
          state: call.state ?? 'ringing',
        } satisfies CallEngineSignalPayload);
      },
      onCallLog: (entry) => {
        handleCallLog(entry, this.callDeps(profileId, null)).catch((e) =>
          this.logger.warn(`onCallLog handler failed: ${(e as Error).message}`),
        );
      },
    };

    // Create and initialize the engine selected for this profile.
    const engineType = this.resolveEngineType(profile.engine);
    this.logger.log(`Initializing '${engineType}' engine for profile ${profileId}`);
    const engine = EngineFactory.create(engineType);

    try {
      await engine.initialize(engineConfig);
      
      // Store engine instance
      this.engines.set(profileId, {
        engine,
        profileId,
        status: 'connecting',
      });

      // Start connection (async, QR will come via callback)
      engine.connect().catch(async (error) => {
        this.logger.error(`Engine connect error for ${profileId}:`, error);
        
        // Clean up the failed engine instance
        try {
          await engine.destroy?.();
        } catch (e) {
          this.logger.warn(`Error destroying failed engine: ${(e as Error).message}`);
        }
        this.engines.delete(profileId);
        
        // Reset DB status to disconnected so user can retry
        try {
          await prisma.profile.update({
            where: { id: profileId },
            data: { status: 'disconnected' },
          });
        } catch (dbErr) {
          this.logger.error(`Failed to reset profile status:`, dbErr);
        }
        
        this.clearReadyTimer(profileId);
        this.realtime.emitConnectionStatus(profileId, 'error');
      });

      // Arm the connect watchdog. It moves on with the engine's progress (QR issued,
      // authenticated) and is cleared on 'ready' (onReady) or 'disconnected'.
      this.watchdog.start(profileId);

      return { status: 'connecting', message: 'Scan QR code to connect' };
    } catch (error: any) {
      this.logger.error(`Failed to initialize engine for ${profileId}:`, error);
      
      await prisma.profile.update({
        where: { id: profileId },
        data: { status: 'disconnected' },
      });

      throw error;
    }
  }

  /**
   * Disconnect a profile's WhatsApp engine
   */
  async disconnectProfile(profileId: string): Promise<{ status: string }> {
    this.logger.log(`Disconnecting profile: ${profileId}`);
    // Operator-initiated disconnect — mark it so the reconnect sweep does not
    // bring it back. Cleared when the operator connects it again.
    this.manuallyDisconnected.add(profileId);

    const instance = this.engines.get(profileId);
    
    if (instance) {
      try {
        await instance.engine.destroy?.();
      } catch (error) {
        this.logger.error(`Error destroying engine:`, error);
      }
      this.engines.delete(profileId);
    }

    // Update database
    await prisma.profile.update({
      where: { id: profileId },
      data: { 
        status: 'disconnected',
        sessionData: null,
        manuallyDisconnectedAt: new Date(), // kept across a restart: the boot reconnect skips it
      },
    });

    // Emit disconnection via WebSocket
    this.realtime.emitConnectionStatus(profileId, 'disconnected');

    return { status: 'disconnected' };
  }

  /**
   * Get engine instance for a profile
   */
  getEngine(profileId: string): IWhatsAppEngine | null {
    return this.engines.get(profileId)?.engine || null;
  }

  /** Collaborators for the shared calls runtime, bound to one profile. */
  private callDeps(profileId: string, settings: CallEngineDeps['settings']): CallEngineDeps {
    const engine = this.getEngine(profileId);
    return {
      profileId,
      settings,
      emit: (event, payload) => this.emitEvent(event, payload),
      emitRealtime: (payload) => this.realtime.emitCallUpdate(profileId, payload),
      notify: (title, body, meta) => this.notifyOrgUsers(profileId, NotificationType.CALL, title, body, meta),
      rejectCall: async (waCallId) => {
        // Without an engine there is nothing to reject with: fail, so the runtime does not record a reject that never happened.
        const live = this.getEngine(profileId);
        if (!live) throw new Error(`no live engine for profile ${profileId}`);
        await live.rejectCall(waCallId);
      },
      // The send-gated path (daily caps, repeat suppression, floor delay), never engine.sendText.
      sendText: async (to, text) => {
        const res = await this.sendGatedText({ profileId, to, text });
        // MessagesService.sendText throws what the send gate refuses and a profile without an engine (409
        // PROFILE_DISCONNECTED); an engine error comes back as { success: false, status: 'failed' }.
        // The runtime releases its once-per-24h reply claim only when sendText rejects, so a reply that was not sent has
        // to reject here, or a failed auto-reply would block the next one for 24 h.
        if (res.success === false || res.status === 'failed') {
          throw new Error(`reply not sent: ${res.error ?? res.warning ?? 'unknown reason'}`);
        }
        return res;
      },
      resolveIdentity: engine ? (jid) => engine.resolveIdentity(jid) : null,
      logger: { log: (m) => this.logger.log(m), warn: (m) => this.logger.warn(m) },
    };
  }

  /**
   * An agent rejected a ringing call, through the REST API (ENGINE_HOST=api) or the worker's engine command
   * 'reject-call'. Errors keep their runtime codes (CALL_NOT_FOUND, CALL_NOT_RINGING).
   */
  async rejectCallByAgent(profileId: string, callId: string): Promise<Record<string, unknown>> {
    const engine = this.getEngine(profileId);
    if (!engine) throw new Error(`ENGINE_NOT_CONNECTED: profile ${profileId} is not connected`);
    const row = await rejectCallByAgentShared(callId, {
      ...this.callDeps(profileId, null),
      // Bounded: the runtime holds the call while this runs, however long a stuck page takes (ENGINE_TIMEOUT maps to 504).
      rejectCall: (waCallId) => withTimeout(engine.rejectCall(waCallId), AGENT_REJECT_TIMEOUT_MS, 'ENGINE_TIMEOUT: reject'),
    });
    return toCallPayload(row);
  }

  /**
   * The QR a profile's engine waits to have scanned, as a PNG data URL (the qr:update event's), or null: no engine, one
   * already connected, or no QR yet.
   */
  async getQrImage(profileId: string): Promise<string | null> {
    const instance = this.engines.get(profileId);
    if (!instance || instance.status === 'connected') return null;
    const qr = await instance.engine.getQRCode();
    return qr ? qrImage(qr) : null;
  }

  /**
   * Get status of a profile's engine
   */
  getEngineStatus(profileId: string): { isConnected: boolean; status: string } {
    const instance = this.engines.get(profileId);
    
    if (!instance) {
      return { isConnected: false, status: 'no_engine' };
    }

    const engineStatus = instance.engine.getStatus();
    return {
      isConnected: engineStatus.isConnected,
      status: instance.status,
    };
  }

  /**
   * Check if a profile has an active engine
   */
  hasEngine(profileId: string): boolean {
    return this.engines.has(profileId);
  }

  /**
   * Helper: find profile's org and create notifications for all org users
   */
  private async notifyOrgUsers(
    profileId: string,
    type: NotificationType,
    title: string,
    body: string,
    metadata?: Record<string, any>,
  ) {
    const profile = await prisma.profile.findUnique({
      where: { id: profileId },
      select: { workspace: { select: { organizationId: true } } },
    });

    const orgId = profile?.workspace?.organizationId;
    if (!orgId) {
      this.logger.warn(`Cannot send notification: profile ${profileId} has no organization`);
      return;
    }

    return this.notifyOrg(orgId, type, title, body, metadata);
  }
}
