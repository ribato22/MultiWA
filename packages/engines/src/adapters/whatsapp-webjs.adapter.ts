// MultiWA Gateway - WhatsApp Web.js Adapter (PRIMARY ENGINE)
// packages/engines/src/adapters/whatsapp-webjs.adapter.ts

import { Client, LocalAuth, MessageMedia, Location, Poll } from 'whatsapp-web.js';
import * as qrcode from 'qrcode-terminal';
import { normalizePhone, resolveWaMessageId } from '@multiwa/core';
import { readCallLog, isCallLogWithoutOutcome, toJidString, remember, MAX_REMEMBERED_IDS } from '../call-events';
import { WebJsCallMedia, CALL_MEDIA_CHROME_ARGS, CALL_MEDIA_INIT_SCRIPT } from './webjs-call-media';
import { processTreeRssAnonMb } from './process-memory';
import type { 
  IWhatsAppEngine, 
  EngineConfig, 
  EngineStatus, 
  MessageResult, 
  MediaOptions,
  LocationOptions,
  ContactOptions,
  PollOptions,
  SendMessageOptions,
  CallLinkType
} from '../types';

/**
 * whatsapp-web.js `MessageAck` → the status string stored on the message row.
 *
 * `-1` is `ACK_ERROR`. It was missing, so a delivery error fell through to
 * `'unknown'`: a message WhatsApp had actually rejected was stored as neither
 * sent nor failed, and nothing could alert on it.
 *
 * Module-level so it can be asserted directly; the handler reads this map.
 */
export const ACK_STATUS_MAP: Record<number, string> = {
  [-1]: 'failed',
  0: 'pending',
  1: 'sent',
  2: 'delivered',
  3: 'read',
  4: 'played',
};

// Caps: ringing calls we keep a handle on (for rejectCall), and distinct unreadable call-log shapes we warn about.
const MAX_TRACKED_CALLS = 100;
const MAX_WARNED_SHAPES = 20;
// At most one line per this long about dropped call logs: a fresh link's history sync drops hundreds.
const DROPPED_CALL_LOG_NOTE_MS = 60_000;

/** Reasons the adapter reports through onDisconnected when the browser side failed, not WhatsApp. */
export const BROWSER_LOSS_REASONS = {
  pageCrashed: 'PAGE_CRASHED',
  pageFrozen: 'PAGE_FROZEN',
  pageReload: 'PAGE_RELOAD',
  browserClosed: 'BROWSER_CLOSED',
  memoryLimit: 'MEMORY_LIMIT',
} as const;

/** How often a ready profile's page is asked for an answer and its Chromium's memory is measured. */
const WATCH_MS = 60_000;
/** A page that has not answered for this many checks is frozen: far longer than the work of a busy page takes. */
const PAGE_FROZEN_CHECKS = 3;
// A profile restarted for memory is not restarted for memory again this soon: if its normal size is above the
// limit, a restart every few minutes would only take it offline. A crash is still recovered meanwhile.
const MEMORY_RECYCLE_COOLDOWN_MS = 30 * 60_000;
/** profileId -> when it was last restarted for memory (module-wide: each restart makes a new adapter). */
const memoryRecycledAt = new Map<string, number>();
// As above, for a reload the page asked for: a version WhatsApp no longer accepts would ask again after every restart.
const RELOAD_RESTART_COOLDOWN_MS = 30 * 60_000;
const reloadRestartedAt = new Map<string, number>();

/**
 * Runs in the page. From the first call on the page refuses every reload WhatsApp Web asks of itself, and each call
 * answers which one that was since the last call, or null.
 *
 * WhatsApp Web can log the number out right after it reloaded its page in place (logout_reason=0, its own error), and
 * the number then needs a new QR scan; a browser started from the stored session opens the same data. The page
 * refuses in 'navigate', before the 'beforeunload' in which WhatsApp Web lets go of its tab and its calls. A logout
 * leaves for another address instead of reloading, so it goes through.
 *
 * 'canonical' is WhatsApp Web's own name for the reload it plans after a link, once per document and within minutes, to
 * get the page of a signed-in browser: this page works on without it. Any other reload (a retired version, too many
 * messages waiting after an outage) says the page needs a new start.
 */
function refuseReloads(): 'canonical' | 'other' | null {
  const w = window as any;
  if (!w.__mwReloads) {
    const seen: any = (w.__mwReloads = { asked: null, canonical: false });
    w.navigation.addEventListener('navigate', (event: any) => {
      if (event.navigationType !== 'reload') return;
      event.preventDefault();
      let canonical = false;
      try {
        canonical = !seen.canonical && w.require('WAWebCanonicalUtils').isCanonicalReloadPending() === true;
      } catch { /* not under this name any more: it counts as any other */ }
      if (canonical) seen.canonical = true;
      seen.asked = canonical ? (seen.asked ?? 'canonical') : 'other';
    });
  }
  const { asked } = w.__mwReloads;
  w.__mwReloads.asked = null;
  return asked;
}

/**
 * WWEBJS_MEMORY_LIMIT_MB: the anonymous resident memory, in MB, of a profile's Chromium (browser and renderers)
 * above which it is recycled from its stored session. 2500 by default, 0 turns the check off, anything else
 * falls back to the default. On a 7.3 GB host one renderer reached 4.9 GB and the OOM killer took it.
 */
export function memoryLimitMb(raw: string | undefined): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isInteger(n) && n >= 0 ? n : 2500;
}

export class WhatsAppWebJsAdapter implements IWhatsAppEngine {
  readonly engineType = 'whatsapp-web-js' as const;
  
  private client: Client | null = null;
  private config: EngineConfig | null = null;
  private status: EngineStatus = {
    isConnected: false,
    isAuthenticated: false,
  };
  private currentQR: string | null = null;
  private qrCallbacks: ((qr: string) => void)[] = [];
  // Raw whatsapp-web.js Call objects of calls still ringing, keyed by id (bounded), so rejectCall() can act on them.
  private calls = new Map<string, any>();
  // Ids already reported as ringing, so a repeated `call` event is not a new call (bounded).
  private seenCalls = new Set<string>();
  // Ids of calls reported ringing since the last disconnect (bounded): only their call logs are
  // reported. Kept after `ended`, since a call's log arrives about a second after it.
  private callsRungThisSession = new Set<string>();
  private droppedCallLogNotedAt = 0;
  // Call-log message ids already reported (message_create can repeat on re-inject).
  private seenCallLogs = new Set<string>();
  // Shapes of call-log messages we could not read, warned about once each.
  private warnedCallLogShapes = new Set<string>();
  // Call media: only when the server switch is on (EngineConfig.callMedia.enabled).
  callMedia?: WebJsCallMedia;
  // Clients whose page or browser loss was already reported: a crash followed by the browser closing is one loss.
  private lostClients = new WeakSet<object>();
  // Clients the adapter let go of itself (destroy, logout): their browser closing is not a loss.
  private releasedClients = new WeakSet<object>();
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  /** The checks the page's last question has been open for; 0 once the page answered it. */
  private unansweredChecks = 0;
  private warnedMemoryCooldown = false;
  private warnedMemoryOnCall = false;

  async initialize(config: EngineConfig): Promise<void> {
    this.config = config;
    
    const sessionDir = config.sessionDir || `./sessions/${config.profileId}`;
    const callMediaOn = config.callMedia?.enabled === true;
    
    // Platform-aware Puppeteer args
    const isLinux = process.platform === 'linux';
    const defaultArgs = [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--disable-gpu',
      // Linux-only flags (cause hangs on macOS)
      ...(isLinux ? ['--disable-setuid-sandbox', '--no-zygote'] : []),
    ];

    console.log(`[WhatsApp-WebJS] Platform: ${process.platform}, Using Chrome: ${process.env.PUPPETEER_EXECUTABLE_PATH || config.puppeteerOptions?.executablePath || 'bundled'}`);

    // Optional pinned WhatsApp Web version. Works around the upstream
    // "authenticated fires but ready never does" bug on newer WA Web builds
    // (whatsapp-web.js #127084 etc.). Set WWEBJS_WEB_VERSION to a known-good
    // 2.3000.x build to force it via the wppconnect wa-version mirror; leave
    // unset for default behaviour (whatsapp-web.js negotiates the version).
    const pinnedWebVersion = process.env.WWEBJS_WEB_VERSION;
    const webVersionOpts: any = pinnedWebVersion
      ? {
          webVersion: pinnedWebVersion,
          webVersionCache: {
            type: 'remote',
            remotePath:
              process.env.WWEBJS_WEB_VERSION_URL ||
              'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html',
          },
        }
      : {};
    if (pinnedWebVersion) {
      console.log(`[WhatsApp-WebJS] Pinning WhatsApp Web version: ${pinnedWebVersion}`);
    }

    this.client = new Client({
      ...(callMediaOn ? { evalOnNewDoc: CALL_MEDIA_INIT_SCRIPT } : {}),
      ...webVersionOpts,
      authStrategy: new LocalAuth({
        clientId: config.profileId,
        dataPath: sessionDir,
      }),
      puppeteer: {
        headless: config.puppeteerOptions?.headless ?? true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || config.puppeteerOptions?.executablePath,
        timeout: 60000, // 60 seconds for browser launch
        protocolTimeout: 240000, // 240 seconds for CDP protocol operations
        args: [...(config.puppeteerOptions?.args || defaultArgs), ...(callMediaOn ? CALL_MEDIA_CHROME_ARGS : [])],
      },
    });

    // The wrapper belongs to THIS client: once the adapter lets go of it (destroy(), or a newer initialize()) it has
    // no page. whatsapp-web.js destroy() only closes the browser; client.pupPage stays set.
    const client = this.client;
    this.callMedia = callMediaOn
      ? new WebJsCallMedia(
          () => (this.client === client ? (client as any).pupPage : null),
          () => this.isReady(),
          config.profileId,
        )
      : undefined;
    this.setupEventHandlers();
  }

  private setupEventHandlers(): void {
    if (!this.client) return;

    // QR Code
    this.client.on('qr', (qr: string) => {
      console.log(`[WhatsApp-WebJS] QR Code received for profile ${this.config?.profileId}`);
      this.currentQR = qr;
      
      // Show QR in terminal for debugging
      qrcode.generate(qr, { small: true });
      
      // Notify callbacks
      this.qrCallbacks.forEach(cb => cb(qr));
      this.config?.onQR?.(qr);
    });

    // Ready
    this.client.on('ready', async () => {
      // whatsapp-web.js registers its in-page `change:hasSynced` listener again on every
      // inject(), which re-runs on each frame navigation (same-document ones included), and
      // never removes the earlier one. A single sync therefore emits 'ready' N times (5-12
      // seen in production), and each used to re-run onReady: N database writes and N
      // "Profile Connected" notifications. A second 'ready' while we are already connected
      // carries no news; a genuine drop surfaces as 'disconnected', which resets the status.
      if (this.status.isConnected) return;
      console.log(`[WhatsApp-WebJS] Client ready for profile ${this.config?.profileId}`);
      
      const info = this.client?.info;
      this.status = {
        isConnected: true,
        isAuthenticated: true,
        phone: info?.wid?.user,
        pushName: info?.pushname,
        lastConnectedAt: new Date(),
      };
      
      this.currentQR = null;
      this.config?.onReady?.(info?.wid?.user || '', info?.pushname || '');
    });

    // Call media setup on EVERY ready: WhatsApp Web can reload its page (seen 3 s after the first ready),
    // and the handler above deliberately ignores every ready after the first.
    if (this.callMedia) {
      const media = this.callMedia;
      this.client.on('ready', () => {
        media.preparePage().catch((e) => {
          const profile = String(this.config?.profileId).replace(/[\r\n]/g, '');
          const why = String((e as Error)?.message ?? e).replace(/[\r\n]/g, '');
          console.warn(`[WhatsApp-WebJS] call media setup failed for profile ${profile}: ${why}`);
        });
      });
    }

    // Authenticated (repeated for the same reason as 'ready')
    this.client.on('authenticated', () => {
      if (this.status.isAuthenticated) return;
      console.log(`[WhatsApp-WebJS] Authenticated for profile ${this.config?.profileId}`);
      this.status.isAuthenticated = true;
      this.config?.onAuthenticated?.();
    });

    // From the link on, the page refuses to reload itself. On EVERY authenticated: a new document refuses nothing yet.
    const client = this.client;
    this.client.on('authenticated', () => {
      this.askPage(client).catch(() => undefined); // the page is gone: the next check asks the one that replaced it
    });

    // Disconnected
    this.client.on('disconnected', (reason: string) => {
      // A browser loss already reported for this client is the same disconnect: report it once.
      if (this.lostClients.has(client)) return;
      // The address WhatsApp Web goes to after a logout says why: logout_reason 0 when WhatsApp Web itself failed, 1 or 2
      // when the sync with the phone did, 3 when WhatsApp locked the account (with its message), none when the device was
      // removed, on the phone or by WhatsApp.
      let at = '';
      try {
        at = ` at ${(client as any).pupPage.url()}`;
      } catch { /* the page is gone; the disconnect is reported all the same */ }
      console.log(`[WhatsApp-WebJS] Disconnected for profile ${this.config?.profileId}: ${reason}${at}`);
      this.status = {
        isConnected: false,
        isAuthenticated: false,
      };
      // The page that held the ringing calls is gone: none of them can be rejected or ended now,
      // and a call log from here on is reported only for a call that rings after this.
      this.calls.clear();
      this.callsRungThisSession.clear();
      this.config?.onDisconnected?.(reason);
    });

    // Message received
    this.client.on('message', (message: any) => this.forwardMessage(message));

    // Message ACK
    this.client.on('message_ack', (message: any, ack: number) => {
      const statusMap = ACK_STATUS_MAP;

      // Reading `message.id._serialized` here returned undefined on WhatsApp Web
      // >= 2.3000.1042401057 (the `_serialized` -> `$1` key rename), so EVERY ack
      // arrived without an id. `applyAckStatusUpdate` correctly skips those, which
      // left every outbound row frozen at `pending` forever. Resolve the id the
      // same way the inbound path does. `resolveWaMessageId` returns null rather
      // than a synthetic id: for ack correlation a fabricated id could never match
      // a stored row, so "no id" must stay "no id" and hit the skip guard.
      const ackId = resolveWaMessageId(message);
      if (!ackId) {
        console.warn(`[WhatsApp-WebJS] Ack (${statusMap[ack] || 'unknown'}) has no resolvable message id; skipping`);
        return;
      }

      this.config?.onMessageAck?.(ackId, statusMap[ack] || 'unknown');
    });

    // Incoming voice/video call (the offer), reported once per call: whatsapp-web.js can
    // fire `call` again for the same call (its hook and page re-injection).
    this.client.on('call', (call: any) => {
      if (!call?.id || call.fromMe || this.seenCalls.has(call.id)) return; // incoming calls, once each
      remember(this.seenCalls, call.id, MAX_REMEMBERED_IDS);
      remember(this.callsRungThisSession, call.id, MAX_REMEMBERED_IDS);
      this.calls.set(call.id, call);
      while (this.calls.size > MAX_TRACKED_CALLS) {
        const oldest = this.calls.keys().next().value;
        if (oldest !== undefined) this.calls.delete(oldest);
      }
      console.log(`[WhatsApp-WebJS] Call ${String(call.id).replace(/[\r\n]/g, '')} ringing for profile ${this.config?.profileId}`);
      this.config?.onCall?.({
        id: call.id,
        from: toJidString(call.from ?? call.peerJid),
        isVideo: !!call.isVideo,
        isGroup: !!call.isGroup,
        state: 'ringing',
      });
    });

    // MultiWA patch event: the call stopped being the active call. Reported only for a
    // call we reported ringing and still track (not for unknown ids, repeats, own calls,
    // or the echo of our own reject). whatsapp-web.js cannot tell how it ended; the
    // call-log message below carries the outcome.
    this.client.on('multiwa_call_ended', (data: any) => {
      const id = data?.id;
      const call = id ? this.calls.get(id) : undefined;
      if (!call) return;
      this.calls.delete(id);
      console.log(`[WhatsApp-WebJS] Call ${String(id).replace(/[\r\n]/g, '')} ended for profile ${this.config?.profileId}`);
      this.config?.onCall?.({
        id,
        from: toJidString(call.from ?? call.peerJid),
        isVideo: !!call.isVideo,
        isGroup: !!call.isGroup,
        state: 'ended',
      });
    });

    // Call-log messages ("Missed voice call"). whatsapp-web.js 1.34.7 never emits `message_create`
    // for them (it drops a message that is not new when it is added, and a call log is added
    // before WhatsApp marks it new), so the patch forwards them as `multiwa_call_log`: on add
    // and on every change, as the outcome goes Ongoing -> Missed / Rejected / AcceptedElsewhere.
    // `message_create` stays for builds that do emit them. Both share one handler and one dedupe.
    // It also carries the messages this number sends, from the phone or another linked device, which `message` never
    // does. MultiWA's own sends come here too: the runtime skips those (handleInboundMessage).
    this.client.on('message_create', (message: any) => {
      this.handleCallLogMessage(message);
      if (message?.fromMe && message.type !== 'call_log') this.forwardMessage(message);
    });
    this.client.on('multiwa_call_log', (message: any) => this.handleCallLogMessage(message));
  }

  /** A message to the runtime: one received, or one this number sent (fromMe: from is the number, to is the chat). */
  private forwardMessage(message: any): void {
    // Resolve the id defensively: WhatsApp Web >= 2.3000.1042401057 renamed the
    // cached serialized value on the message key from `_serialized` to `$1`, and
    // @lid group messages deliver `id` as a raw object. Reading `_serialized`
    // directly yields undefined on current builds.
    const serializedId = resolveWaMessageId(message);
    console.log(`[WhatsApp-WebJS] ${message.fromMe ? 'Own message' : 'Message received'}: ${serializedId ?? '(unresolved id)'}`);

    const transformedMessage = {
      id: message.id,
      _serialized: serializedId ?? undefined,
      from: message.from,
      to: message.to,
      body: message.body,
      type: message.type,
      timestamp: message.timestamp,
      isGroup: String((message.fromMe ? message.to : message.from) ?? '').includes('@g.us'),
      hasMedia: message.hasMedia,
      fromMe: message.fromMe,
      author: message.author,
      pushName: message.id?.participant || message._data?.notifyName,
      _data: message._data,
      downloadMedia: message.hasMedia ? () => message.downloadMedia() : undefined,
    };

    this.config?.onMessage?.(transformedMessage);
  }

  /**
   * One call-log message, from either event. Reported once per message, when its outcome is
   * final and its call id is a call reported ringing since the last disconnect. A log without
   * a final result (Ongoing, Failed) is normal, so it is neither warned about nor remembered:
   * its change to the final outcome must still get through.
   */
  private handleCallLogMessage(message: any): void {
    if (message?.type !== 'call_log') return;
    const entry = readCallLog(message);
    if (!entry) {
      // Own outgoing calls are ignored on purpose, and so is a log that gives no final result (Ongoing, Failed).
      if (!message.fromMe && !isCallLogWithoutOutcome(message)) this.warnUnreadableCallLog(message);
      return;
    }
    // Right after a fresh link, WhatsApp's history sync adds old call logs as new (171 in the live
    // smoke of 2026-10-28); each would become a bogus call, webhook and missed-call notice. So only
    // the log of a call seen ringing is reported: a call that rang while the device was offline
    // never reaches whatsapp-web.js at all. Dropped logs are not remembered, so they never push a
    // real log's id out of the dedupe.
    if (!entry.callId || !this.callsRungThisSession.has(entry.callId)) {
      if (Date.now() - this.droppedCallLogNotedAt >= DROPPED_CALL_LOG_NOTE_MS) {
        this.droppedCallLogNotedAt = Date.now();
        console.debug(`[WhatsApp-WebJS] Ignoring call logs of calls not seen ringing for profile ${this.config?.profileId} (e.g. the history a fresh link syncs); more within a minute are not logged`);
      }
      return;
    }
    if (this.seenCallLogs.has(entry.messageId)) return;
    remember(this.seenCallLogs, entry.messageId, MAX_REMEMBERED_IDS);
    try {
      this.config?.onCallLog?.(entry);
    } catch (e) {
      console.warn(`[WhatsApp-WebJS] onCallLog handler failed: ${(e as Error).message}`);
    }
  }

  async rejectCall(callId: string): Promise<void> {
    const call = this.calls.get(callId);
    if (!call?.reject) throw new Error('Call is not ringing any more');
    // Forget it first, so the end-of-call echo of our own reject is not reported as `ended`.
    this.calls.delete(callId);
    try {
      await call.reject();
    } catch (e) {
      this.calls.set(callId, call);
      throw e;
    }
  }

  async createCallLink(type: CallLinkType): Promise<string | null> {
    if (!this.isReady() || !this.client) throw new Error('Client not ready');
    const link = await this.client.createCallLink(new Date(), type);
    if (typeof link !== 'string' || !link.startsWith('https://')) {
      throw new Error('WhatsApp did not return a call link');
    }
    return link;
  }

  /**
   * An incoming call's call-log message that yields no entry and is not merely without a
   * final result (Ongoing, Failed) has no caller, or WhatsApp Web renamed its fields or outcomes. Say so
   * once per shape (at most MAX_WARNED_SHAPES), never with content.
   */
  private warnUnreadableCallLog(message: any): void {
    const data = message?._data ?? {};
    const shape = JSON.stringify({ fromMe: !!message?.fromMe, keys: Object.keys(data).sort(), outcome: data.callOutcome ?? data.outcome ?? null });
    if (this.warnedCallLogShapes.has(shape) || this.warnedCallLogShapes.size >= MAX_WARNED_SHAPES) return;
    this.warnedCallLogShapes.add(shape);
    console.warn(`[WhatsApp-WebJS] call_log message without a readable final outcome: ${shape}`);
  }

  async connect(): Promise<void> {
    if (!this.client) {
      throw new Error('Client not initialized. Call initialize() first.');
    }
    
    console.log(`[WhatsApp-WebJS] Connecting profile ${this.config?.profileId}...`);
    const client = this.client;
    await client.initialize();
    this.watchBrowser(client);
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      // whatsapp-web.js logout() closes the browser: that close is ours, not a loss.
      this.releasedClients.add(this.client);
      this.stopWatch();
      try {
        await this.client.logout();
      } catch (e) {
        // Ignore logout errors
      }
      this.status = { isConnected: false, isAuthenticated: false };
    }
  }

  async destroy(): Promise<void> {
    const client = this.client;
    if (!client) return;
    // Closing the browser below fires its 'disconnected', which is not a loss. The client stays set until it is
    // closed, so a send still in flight fails against the closing browser instead of finding no client and
    // reading as sent.
    this.releasedClients.add(client);
    this.stopWatch();
    try {
      await client.destroy();
    } catch (e) {
      // Ignore destroy errors
    }
    this.client = null;
    this.status = { isConnected: false, isAuthenticated: false };
  }

  /**
   * whatsapp-web.js reports WhatsApp's own disconnects, never a crashed or frozen page or a dead browser: on
   * 2026-10-31 the OOM killer took a profile's renderer and the profile read "connected" with a dead page for 21
   * hours. Report those as disconnects, so the engine-managers recycle the engine from its stored session, and do
   * the same for a Chromium whose memory passes WWEBJS_MEMORY_LIMIT_MB, before the host runs out.
   */
  private watchBrowser(client: Client): void {
    if (client !== this.client || this.releasedClients.has(client)) return; // destroyed while connecting
    const page = (client as any).pupPage;
    page?.on?.('error', () => this.reportBrowserLoss(client, BROWSER_LOSS_REASONS.pageCrashed));
    // Nobody sees the page's dialogs, and one left open stops the page. A logout reloads WhatsApp Web, which can ask
    // first whether to leave the page (beforeunload): unanswered, the logout never ended and was never reported.
    page?.on?.('dialog', (dialog: any) => dialog.accept().catch(() => undefined));
    (client as any).pupBrowser?.on?.('disconnected', () =>
      this.reportBrowserLoss(client, BROWSER_LOSS_REASONS.browserClosed),
    );
    const limitMb = memoryLimitMb(process.env.WWEBJS_MEMORY_LIMIT_MB);
    this.stopWatch();
    this.unansweredChecks = 0;
    this.watchTimer = setInterval(() => {
      this.checkPage(client);
      if (limitMb > 0) this.checkMemory(client, limitMb);
    }, WATCH_MS);
    this.watchTimer.unref?.();
  }

  /**
   * A frozen page answers nothing, yet its engine still reads connected and every send runs into its timeout. The page
   * is asked one question at a time; an error is an answer too. Checks are counted, not time, so a host that was
   * suspended does not read as a frozen page. Before the page is ready, the connect watchdog watches it.
   */
  private checkPage(client: Client): void {
    if (client !== this.client || !this.isReady()) return;
    if (this.unansweredChecks > 0) {
      if (this.unansweredChecks++ >= PAGE_FROZEN_CHECKS) this.reportBrowserLoss(client, BROWSER_LOSS_REASONS.pageFrozen);
      return;
    }
    this.unansweredChecks = 1;
    const answered = () => {
      this.unansweredChecks = 0;
    };
    this.askPage(client).then(answered, answered);
  }

  /** The one question the page is asked: which reload of its own it refused since the last time (refuseReloads). */
  private async askPage(client: Client): Promise<void> {
    const refused = await (client as any).pupPage?.evaluate?.(refuseReloads);
    if (client !== this.client) return;
    const profileId = (this.config?.profileId ?? '').replace(/[\r\n]/g, '');
    if (refused === 'canonical') {
      console.log(
        `[WhatsApp-WebJS] Refused WhatsApp Web's reload of its page after the link of profile ${profileId}: the page goes on as it is`,
      );
    } else if (refused === 'other') {
      if (Date.now() - (reloadRestartedAt.get(profileId) ?? -Infinity) < RELOAD_RESTART_COOLDOWN_MS) {
        console.warn(
          `[WhatsApp-WebJS] Refused another reload of WhatsApp Web within 30 minutes of the last restart for one, for profile ${profileId}; not restarting it again yet. If WWEBJS_WEB_VERSION pins a version, WhatsApp may no longer accept it.`,
        );
        return;
      }
      reloadRestartedAt.set(profileId, Date.now());
      this.reportBrowserLoss(client, BROWSER_LOSS_REASONS.pageReload);
    }
  }

  /**
   * Measured only while ready: a profile still loading its chats is not a leak. Not restarted while its page carries a
   * call, which the restart would drop: the first check after the call restarts it if it is still over the limit.
   */
  private checkMemory(client: Client, limitMb: number): void {
    if (client !== this.client || !this.isReady()) return;
    const onCall = this.callMedia?.inUse() === true;
    if (!onCall) this.warnedMemoryOnCall = false; // a later call that holds the restart back warns again
    const pid = (client as any).pupBrowser?.process?.()?.pid;
    const mb = typeof pid === 'number' ? this.readBrowserMemoryMb(pid) : null;
    if (mb === null || mb <= limitMb) return;
    const profileId = this.config?.profileId ?? '';
    const last = memoryRecycledAt.get(profileId);
    if (last !== undefined && Date.now() - last < MEMORY_RECYCLE_COOLDOWN_MS) {
      if (!this.warnedMemoryCooldown) {
        this.warnedMemoryCooldown = true;
        console.warn(
          `[WhatsApp-WebJS] Chromium of profile ${profileId} holds ${mb} MB (limit ${limitMb} MB) within 30 minutes of its last memory restart; not restarting it again yet. Raise WWEBJS_MEMORY_LIMIT_MB if this is its normal size.`,
        );
      }
      return;
    }
    if (onCall) {
      if (!this.warnedMemoryOnCall) {
        this.warnedMemoryOnCall = true;
        console.warn(
          `[WhatsApp-WebJS] Chromium of profile ${profileId.replace(/[\r\n]/g, '')} holds ${mb} MB (limit ${limitMb} MB) during a call; not restarting it until the call is over.`,
        );
      }
      return;
    }
    memoryRecycledAt.set(profileId, Date.now());
    console.warn(`[WhatsApp-WebJS] Chromium of profile ${profileId} holds ${mb} MB (limit ${limitMb} MB)`);
    this.reportBrowserLoss(client, BROWSER_LOSS_REASONS.memoryLimit);
  }

  /** The measurement, as a method so a test can stand in for /proc. */
  private readBrowserMemoryMb(pid: number): number | null {
    return processTreeRssAnonMb(pid);
  }

  private stopWatch(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  /** Once per client, and only for the client this adapter still holds: its own destroy() is not a loss. */
  private reportBrowserLoss(client: Client, reason: string): void {
    if (client !== this.client || this.releasedClients.has(client) || this.lostClients.has(client)) return;
    this.lostClients.add(client);
    this.stopWatch();
    console.warn(
      `[WhatsApp-WebJS] ${reason} for profile ${this.config?.profileId}: reported as a disconnect to recycle its engine from the stored session`,
    );
    this.status = { isConnected: false, isAuthenticated: false };
    this.calls.clear();
    this.callsRungThisSession.clear();
    this.config?.onDisconnected?.(reason);
  }

  getStatus(): EngineStatus {
    return { ...this.status };
  }

  isReady(): boolean {
    return this.status.isConnected && this.status.isAuthenticated;
  }

  // ========== MESSAGING ==========

  async sendText(to: string, text: string, options?: SendMessageOptions): Promise<MessageResult> {
    try {
      if (!this.isReady()) {
        return { success: false, error: 'Client not ready' };
      }

      const chatId = await this.resolveChatId(to);
      const opts: any = {};
      
      if (options?.quotedMessageId) {
        // Quoting is optional. A bad/stale id (e.g. the Swagger "string" placeholder)
        // makes getMessageById throw "Invalid serialized message id specified" — never
        // let that fail the whole send: warn and send unquoted.
        try {
          const quotedMsg = await this.client?.getMessageById(options.quotedMessageId);
          const quotedId = quotedMsg ? resolveWaMessageId(quotedMsg) : null;
          if (quotedId) opts.quotedMessageId = quotedId;
        } catch (e: any) {
          console.warn(
            `[WhatsApp-WebJS] Ignoring unresolvable quotedMessageId "${options.quotedMessageId}": ${e?.message}`,
          );
        }
      }

      const result = await this.client?.sendMessage(chatId, text, opts);
      
      return {
        success: true,
        messageId: resolveWaMessageId(result) ?? undefined,
        timestamp: new Date(),
      };
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Send text error:', error);
      return { success: false, error: error.message };
    }
  }

  async sendImage(to: string, media: MediaOptions, options?: SendMessageOptions): Promise<MessageResult> {
    return this.sendMedia(to, media, 'image', options);
  }

  async sendVideo(to: string, media: MediaOptions, options?: SendMessageOptions): Promise<MessageResult> {
    return this.sendMedia(to, media, 'video', options);
  }

  async sendAudio(to: string, media: MediaOptions, options?: SendMessageOptions): Promise<MessageResult> {
    return this.sendMedia(to, media, 'audio', options);
  }

  async sendDocument(to: string, media: MediaOptions, options?: SendMessageOptions): Promise<MessageResult> {
    return this.sendMedia(to, media, 'document', options);
  }

  private async sendMedia(
    to: string, 
    media: MediaOptions, 
    type: string,
    _options?: SendMessageOptions
  ): Promise<MessageResult> {
    try {
      if (!this.isReady()) {
        return { success: false, error: 'Client not ready' };
      }

      const chatId = await this.resolveChatId(to);
      let messageMedia: MessageMedia;

      if (media.url) {
        messageMedia = await MessageMedia.fromUrl(media.url, { unsafeMime: true });
      } else if (media.base64) {
        messageMedia = new MessageMedia(
          media.mimetype || 'application/octet-stream',
          media.base64,
          media.filename
        );
      } else {
        return { success: false, error: 'No media provided' };
      }

      // Ensure filename is preserved (fromUrl loses original filename)
      if (media.filename) {
        messageMedia.filename = media.filename;
      }

      const sendOptions: any = { caption: media.caption };
      if (type === 'audio') {
        sendOptions.sendAudioAsVoice = true;
      }
      if (type === 'document') {
        sendOptions.sendMediaAsDocument = true;
      }

      const result = await this.client?.sendMessage(chatId, messageMedia, sendOptions);
      
      return {
        success: true,
        messageId: resolveWaMessageId(result) ?? undefined,
        timestamp: new Date(),
      };
    } catch (error: any) {
      console.error(`[WhatsApp-WebJS] Send ${type} error:`, error);
      return { success: false, error: error.message };
    }
  }

  async sendLocation(to: string, location: LocationOptions, _options?: SendMessageOptions): Promise<MessageResult> {
    try {
      if (!this.isReady()) {
        return { success: false, error: 'Client not ready' };
      }

      const chatId = await this.resolveChatId(to);
      const loc = new Location(location.latitude, location.longitude, {
        name: location.name,
        address: location.address,
      });
      
      const result = await this.client?.sendMessage(chatId, loc);
      
      return {
        success: true,
        messageId: resolveWaMessageId(result) ?? undefined,
        timestamp: new Date(),
      };
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Send location error:', error);
      return { success: false, error: error.message };
    }
  }

  async sendContact(to: string, contact: ContactOptions, _options?: SendMessageOptions): Promise<MessageResult> {
    try {
      if (!this.isReady()) {
        return { success: false, error: 'Client not ready' };
      }

      const chatId = await this.resolveChatId(to);
      
      // Method 1: Send vCard directly (more reliable - doesn't require contact to exist on phone)
      const contactData = contact as any;
      if (contactData.contacts && contactData.contacts.length > 0 && contactData.contacts[0].vcard) {
        const vcard = contactData.contacts[0].vcard;
        const result = await this.client?.sendMessage(chatId, vcard, { parseVCards: true });
        return {
          success: true,
          messageId: resolveWaMessageId(result) ?? undefined,
          timestamp: new Date(),
        };
      }

      // Method 2: Build vCard from name and phone
      if (contact.name && contact.phone) {
        const phone = contact.phone.replace(/[^0-9+]/g, '');
        const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${contact.name}\nTEL;type=CELL;type=VOICE;waid=${phone.replace('+', '')}:${phone}\nEND:VCARD`;
        const result = await this.client?.sendMessage(chatId, vcard, { parseVCards: true });
        return {
          success: true,
          messageId: resolveWaMessageId(result) ?? undefined,
          timestamp: new Date(),
        };
      }

      return { success: false, error: 'Contact name and phone are required' };
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Send contact error:', error);
      return { success: false, error: error.message };
    }
  }

  async sendReaction(messageId: string, emoji: string): Promise<MessageResult> {
    try {
      if (!this.isReady()) {
        return { success: false, error: 'Client not ready' };
      }

      const message = await this.client?.getMessageById(messageId);
      if (!message) {
        return { success: false, error: 'Message not found' };
      }

      await message.react(emoji);
      
      return { success: true, messageId };
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Send reaction error:', error);
      return { success: false, error: error.message };
    }
  }

  async sendPoll(to: string, poll: PollOptions, _options?: SendMessageOptions): Promise<MessageResult> {
    try {
      if (!this.isReady()) {
        return { success: false, error: 'Client not ready' };
      }

      const chatId = await this.resolveChatId(to);
      // Create poll using the Poll class from whatsapp-web.js
      // The third parameter is optional metadata
      const waPoll = new Poll(poll.question, poll.options);
      
      const result = await this.client?.sendMessage(chatId, waPoll);
      
      return {
        success: true,
        messageId: resolveWaMessageId(result) ?? undefined,
        timestamp: new Date(),
      };
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Send poll error:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Send presence update (typing indicator) to a chat.
   * @param to - The JID of the chat
   * @param state - 'composing' to show typing, 'available' to clear it
   */
  async sendPresenceUpdate(to: string, state: 'composing' | 'available' | 'recording'): Promise<void> {
    try {
      if (!this.isReady() || !this.client) return;

      const chatId = await this.resolveChatId(to);

      // First, ensure our presence is online (required for typing to work)
      try {
        await this.client.sendPresenceAvailable();
      } catch (e) {
        // Non-critical
      }

      const chat = await this.client.getChatById(chatId);
      
      // Mark chat as seen first (required for typing indicators to be visible)
      try {
        await chat.sendSeen();
      } catch (e) {
        // Non-critical
      }

      if (state === 'composing') {
        await chat.sendStateTyping();
      } else if (state === 'recording') {
        await chat.sendStateRecording();
      } else {
        await chat.clearState();
      }
      
      console.log(`[WhatsApp-WebJS] Presence update: ${state} -> ${chatId}`);
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Send presence update error:', error);
      // Non-critical — don't throw
    }
  }

  /**
   * Mark a chat or specific messages as read.
   */
  async markAsRead(chatId: string, _messageIds?: string[]): Promise<void> {
    try {
      if (!this.isReady() || !this.client) return;

      const normalizedId = this.normalizePhoneToJid(chatId);
      const chat = await this.client.getChatById(normalizedId);
      await chat.sendSeen();
      console.log(`[WhatsApp-WebJS] Marked as read: ${normalizedId}`);
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Mark as read error:', error);
      // Non-critical — don't throw
    }
  }

  /**
   * History sync: most-recently-active chats with their latest messages.
   * Best-effort and bounded — no media is downloaded (only a hasMedia flag).
   */
  async getRecentChats(chatLimit = 20, perChatMessages = 20): Promise<import('../types').RecentChat[]> {
    try {
      if (!this.isReady() || !this.client) return [];
      const chats = await this.client.getChats();
      const sorted = chats
        .filter((c: any) => {
          const id = c?.id?._serialized || '';
          return id && id !== 'status@broadcast' && !id.endsWith('@newsletter');
        })
        .sort((a: any, b: any) => (b?.timestamp || 0) - (a?.timestamp || 0))
        .slice(0, chatLimit);

      const out: import('../types').RecentChat[] = [];
      for (const chat of sorted) {
        try {
          const msgs = await chat.fetchMessages({ limit: perChatMessages });
          out.push({
            jid: chat.id._serialized,
            name: chat.name || '',
            isGroup: !!chat.isGroup,
            messages: (msgs || []).map((m: any) => ({
              id: m?.id?._serialized || '',
              fromMe: !!m?.fromMe,
              from: m?.from || chat.id._serialized,
              author: m?.author,
              body: m?.body || '',
              type: m?.type || 'chat',
              timestamp: m?.timestamp || 0,
              hasMedia: !!m?.hasMedia,
            })),
          });
        } catch (err: any) {
          console.warn(`[WhatsApp-WebJS] getRecentChats: skip chat ${chat?.id?._serialized}: ${err.message}`);
        }
      }
      return out;
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] getRecentChats error:', error?.message || error);
      return [];
    }
  }

  /**
   * On-demand "load older": the most recent `limit` messages of a single chat
   * (newest->oldest). Increasing `limit` across calls walks further back.
   * Best-effort and bounded — no media is downloaded (only a hasMedia flag).
   */
  async fetchChatMessages(chatId: string, limit = 50): Promise<import('../types').RecentChatMessage[]> {
    try {
      if (!this.isReady() || !this.client) return [];
      const normalizedId = this.normalizePhoneToJid(chatId);
      const chat = await this.client.getChatById(normalizedId);
      const msgs = await chat.fetchMessages({ limit });
      return (msgs || []).map((m: any) => ({
        id: m?.id?._serialized || '',
        fromMe: !!m?.fromMe,
        from: m?.from || normalizedId,
        author: m?.author,
        body: m?.body || '',
        type: m?.type || 'chat',
        timestamp: m?.timestamp || 0,
        hasMedia: !!m?.hasMedia,
      }));
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] fetchChatMessages error:', error?.message || error);
      return [];
    }
  }

  /**
   * Delete a message for everyone in the chat.
   */
  async deleteForEveryone(chatId: string, messageId: string): Promise<void> {
    try {
      if (!this.isReady() || !this.client) return;

      const normalizedId = this.normalizePhoneToJid(chatId);
      const chat = await this.client.getChatById(normalizedId);
      const messages = await chat.fetchMessages({ limit: 50 });
      const msg = messages.find((m: any) => m.id?.id === messageId || m.id?._serialized === messageId);
      
      if (msg) {
        await msg.delete(true); // true = delete for everyone
        console.log(`[WhatsApp-WebJS] Deleted message ${messageId} for everyone`);
      } else {
        console.warn(`[WhatsApp-WebJS] Message ${messageId} not found in chat ${normalizedId}`);
      }
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Delete for everyone error:', error);
      throw error;
    }
  }


  // ========== QR CODE ==========

  async getQRCode(): Promise<string | null> {
    return this.currentQR;
  }

  onQR(callback: (qr: string) => void): void {
    this.qrCallbacks.push(callback);
    
    // If we already have a QR, send it immediately
    if (this.currentQR) {
      callback(this.currentQR);
    }
  }

  // ========== SESSION ==========

  async getSessionData(): Promise<any> {
    // whatsapp-web.js handles session persistence via LocalAuth
    // For cloud storage, you'd need to export the session folder
    return null;
  }

  async restoreSession(_data: any): Promise<boolean> {
    // whatsapp-web.js handles session restoration via LocalAuth
    return true;
  }

  // ========== HELPERS ==========

  private normalizePhoneToJid(phone: string): string {
    // If already a valid JID (contains @), handle format conversion
    if (phone.includes('@')) {
      // whatsapp-web.js uses @c.us, but our DB normalizes to @s.whatsapp.net
      // Convert back to @c.us for sending
      if (phone.includes('@s.whatsapp.net')) {
        return phone.replace('@s.whatsapp.net', '@c.us');
      }
      return phone;
    }
    
    // Append @c.us for individual chats
    return `${normalizePhone(phone)}@c.us`;
  }

  // Resolve a recipient to its canonical WhatsApp id via getNumberId. With WhatsApp's
  // LID system, a raw "<number>@c.us" can resolve to the wrong chat and the server then
  // rejects the message (ack = -1, surfaced as "unknown" / never delivered). getNumberId
  // returns the authoritative serialized id AND confirms the number is registered.
  // Falls back to the plain JID only if the lookup itself errors, so working sends keep working.
  private async resolveChatId(to: string): Promise<string> {
    const jid = this.normalizePhoneToJid(to);
    if (jid.includes('@g.us')) return this.resolveGroupChatId(jid);
    try {
      const numberId = await this.client?.getNumberId(jid);
      if (numberId?._serialized) {
        if (numberId._serialized !== jid) {
          console.log(`[WhatsApp-WebJS] Resolved ${to} -> ${numberId._serialized} (raw was ${jid})`);
        }
        return numberId._serialized;
      }
      throw new Error(`Recipient ${to} is not a registered WhatsApp number`);
    } catch (e: any) {
      if (e?.message?.includes('not a registered')) throw e;
      console.warn(`[WhatsApp-WebJS] getNumberId failed for ${to} (${e?.message}); using direct JID ${jid}`);
      return jid;
    }
  }

  // Resolve a group jid to its CURRENT canonical serialized id before sending. WhatsApp
  // migrated many groups from the legacy "<phone>-<timestamp>@g.us" format to the 18-digit
  // "<id>@g.us" format; whatsapp-web.js's Store can keep serving a STALE id for a group until
  // an incoming event refreshes it, and a send to that stale id is accepted locally yet never
  // delivered (GitHub #8: "groups with no incoming messages since initialization"). getChatById
  // resolves the chat and returns its current id; we fall back to the raw jid on any error so
  // groups that already work are never affected.
  private async resolveGroupChatId(jid: string): Promise<string> {
    try {
      const chat: any = await this.client?.getChatById(jid);
      const canonical = chat?.id?._serialized;
      if (canonical && canonical !== jid) {
        console.log(`[WhatsApp-WebJS] Group id resolved ${jid} -> ${canonical}`);
      }
      return canonical || jid;
    } catch (e: any) {
      console.warn(`[WhatsApp-WebJS] getChatById failed for group ${jid} (${e?.message}); using raw jid`);
      return jid;
    }
  }

  // ========== GROUPS ==========

  async getGroups(): Promise<import('../types').GroupInfo[]> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      
      console.log(`[WhatsApp-WebJS] Fetching chats for groups...`);
      const chats = await this.client.getChats();
      const groups = chats.filter((c: any) => c.isGroup);
      const results: import('../types').GroupInfo[] = [];

      for (const g of groups) {
        try {
          // Only extract basic info for list view — skip heavy participant mapping
          const participantCount = (g as any).participants?.length || 0;
          results.push({
            id: g.id._serialized,
            name: g.name || '',
            description: (g as any).description || '',
            participants: [], // Don't map participants for list view — too slow for 270+ groups
            participantCount: participantCount,
          });
        } catch (err: any) {
          console.warn(`[WhatsApp-WebJS] Skipping group ${g.id._serialized}: ${err.message}`);
          results.push({
            id: g.id._serialized,
            name: g.name || '',
            description: '',
            participants: [],
            participantCount: 0,
          });
        }
      }

      console.log(`[WhatsApp-WebJS] GetGroups: Found ${results.length} groups`);
      return results;
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Get groups error:', error);
      throw error;
    }
  }

  async getGroupInfo(groupId: string): Promise<import('../types').GroupInfo> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      const participants = (chat as any).participants || [];
      return {
        id: (chat as any).id._serialized,
        name: chat.name || '',
        description: (chat as any).description || '',
        participants: participants.map((p: any) => ({
          id: p.id._serialized,
          isAdmin: p.isAdmin || p.isSuperAdmin || false,
          isSuperAdmin: p.isSuperAdmin || false,
        })),
      };
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Get group info error:', error);
      throw error;
    }
  }

  // ========== CONTACTS ==========

  // Save (or edit) a contact in the WhatsApp account's addressbook. Writes to WhatsApp
  // itself (WAWebSaveContactAction), unlike the MultiWA contacts DB. Number must be
  // digits with country code (e.g. "6281234567890"). syncToPhone also mirrors it to the
  // phone's address book.
  async saveWhatsAppContact(
    phone: string,
    firstName: string,
    lastName = '',
    syncToPhone = false,
  ): Promise<void> {
    if (!this.isReady() || !this.client) throw new Error('Client not ready');
    const digits = (phone || '').replace(/\D/g, '');
    if (!digits) throw new Error('Invalid phone number');
    await (this.client as any).saveOrEditAddressbookContact(digits, firstName, lastName, syncToPhone);
    console.log(`[WhatsApp-WebJS] Saved addressbook contact ${digits} (${firstName} ${lastName}, syncToPhone=${syncToPhone})`);
  }

  async deleteWhatsAppContact(phone: string): Promise<void> {
    if (!this.isReady() || !this.client) throw new Error('Client not ready');
    const digits = (phone || '').replace(/\D/g, '');
    if (!digits) throw new Error('Invalid phone number');
    // whatsapp-web.js's own deleteAddressbookContact feeds BARE digits to createWid(),
    // which needs a full "<user>@c.us" wid and throws otherwise. Call the WA delete
    // action directly with a correctly-formed wid instead.
    const page: any = (this.client as any).pupPage;
    if (!page) throw new Error('Client page not available');
    await page.evaluate((jid: string) => {
      const wid = (window as any).require('WAWebWidFactory').createWid(jid);
      return (window as any).require('WAWebDeleteContactAction').deleteContactAction({ phoneNumber: wid });
    }, `${digits}@c.us`);
    console.log(`[WhatsApp-WebJS] Deleted addressbook contact ${digits}`);
  }

  async getContacts(): Promise<import('../types').ContactInfo[]> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      
      const waContacts = await this.client.getContacts();
      const contacts: import('../types').ContactInfo[] = [];
      
      for (const contact of waContacts) {
        // Skip groups, broadcast lists, and LID (Linked Identity) contacts
        // LID contacts (@lid) are duplicates created by WhatsApp's multi-device system
        const jid = (contact as any).id._serialized;
        if (jid.includes('@g.us') || 
            jid.includes('@broadcast') ||
            jid.includes('@lid')) {
          continue;
        }
        
        const phone = jid.replace('@c.us', '').replace('@s.whatsapp.net', '');
        
        // Skip contacts with no valid phone number
        // Also skip very long numbers (>16 digits) which are group JIDs stored without @g.us
        if (!phone || phone.length < 5 || phone.length > 16) {
          continue;
        }
        
        contacts.push({
          id: jid,
          phone: phone,
          name: contact.name || contact.pushname || phone,
          pushName: contact.pushname,
          isGroup: false,
          isMyContact: contact.isMyContact,
        });
      }
      
      console.log(`[WhatsApp-WebJS] GetContacts: Found ${contacts.length} contacts`);
      return contacts;
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Get contacts error:', error);
      throw error;
    }
  }

  /**
   * Resolve a JID's real identity. For an @lid (hidden-number) JID, whatsapp-web.js
   * 1.34.x rewrites Contact.id to the phone JID; we also fall back to Contact.number.
   * Returns null if the client isn't ready or WA can't resolve the number.
   */
  async resolveIdentity(jid: string): Promise<import('../types').ResolvedIdentity | null> {
    try {
      if (!this.isReady() || !this.client || !jid) return null;
      const isLid = jid.includes('@lid');
      const contact: any = await this.client.getContactById(jid);
      let phoneJid: string | null = null;
      const resolvedId: string = contact?.id?._serialized || '';
      if (resolvedId.includes('@c.us') || resolvedId.includes('@s.whatsapp.net')) {
        phoneJid = resolvedId.replace('@c.us', '@s.whatsapp.net');
      } else if (contact?.number) {
        phoneJid = `${String(contact.number).replace(/\D/g, '')}@s.whatsapp.net`;
      } else if (!isLid && (jid.includes('@c.us') || jid.includes('@s.whatsapp.net'))) {
        phoneJid = jid.replace('@c.us', '@s.whatsapp.net');
      }
      const name = contact?.name || contact?.pushname || contact?.verifiedName || undefined;
      return {
        phoneJid,
        lidJid: isLid ? jid : (contact?.lid?._serialized || null),
        name,
        pushName: contact?.pushname,
      };
    } catch (error: any) {
      console.warn('[WhatsApp-WebJS] resolveIdentity error:', error?.message);
      return null;
    }
  }

  async createGroup(name: string, participants: string[]): Promise<import('../types').GroupInfo> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const result = await this.client.createGroup(name, participants);
      return {
        id: (result as any).gid?._serialized || '',
        name: name,
        participants: participants.map(p => ({ id: p, isAdmin: false })),
      };
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Create group error:', error);
      throw error;
    }
  }

  async setGroupName(groupId: string, name: string): Promise<void> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      await (chat as any).setSubject(name);
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Set group name error:', error);
      throw error;
    }
  }

  async setGroupDescription(groupId: string, description: string): Promise<void> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      await (chat as any).setDescription(description);
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Set group description error:', error);
      throw error;
    }
  }

  async addGroupParticipants(groupId: string, participants: string[]): Promise<void> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      await (chat as any).addParticipants(participants);
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Add participants error:', error);
      throw error;
    }
  }

  async removeGroupParticipants(groupId: string, participants: string[]): Promise<void> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      await (chat as any).removeParticipants(participants);
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Remove participants error:', error);
      throw error;
    }
  }

  async promoteGroupParticipants(groupId: string, participants: string[]): Promise<void> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      await (chat as any).promoteParticipants(participants);
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Promote participants error:', error);
      throw error;
    }
  }

  async demoteGroupParticipants(groupId: string, participants: string[]): Promise<void> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      await (chat as any).demoteParticipants(participants);
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Demote participants error:', error);
      throw error;
    }
  }

  async leaveGroup(groupId: string): Promise<void> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      await (chat as any).leave();
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Leave group error:', error);
      throw error;
    }
  }

  async getGroupInviteLink(groupId: string): Promise<string> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      return await (chat as any).getInviteCode();
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Get invite link error:', error);
      throw error;
    }
  }

  async revokeGroupInviteLink(groupId: string): Promise<string> {
    try {
      if (!this.isReady() || !this.client) {
        throw new Error('Client not ready');
      }
      const chat = await this.client.getChatById(groupId);
      if (!chat.isGroup) throw new Error('Not a group');
      return await (chat as any).revokeInvite();
    } catch (error: any) {
      console.error('[WhatsApp-WebJS] Revoke invite link error:', error);
      throw error;
    }
  }
}

