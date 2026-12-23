// MultiWA Gateway - Send Gate Service (shared engine runtime)
// packages/engine-runtime/src/send-gate.service.ts
//
// Enforces per-profile outbound pacing (messageDelayMs, block-and-wait) and the
// per-profile daily send cap (dailyMessageLimit, reject 429) for EVERY outbound
// send path. Shared by apps/api (ENGINE_HOST=api) and apps/worker
// (ENGINE_HOST=worker). See architecture/send-gate-sop.md.

import {
  Injectable,
  Logger,
  NotFoundException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { EventEmitter } from 'events';
import { prisma } from '@multiwa/database';
import { withTimeout } from './with-timeout';
import { DEFAULT_TIME_ZONE, ORG_TIME_ZONE, nextLocalMidnight, timeZoneOf, zonedTime } from './time-zone';

/** The `error` codes of the sends the gate stops: a 429, or a 504 for SEND_TIMEOUT. */
export const SEND_GATE_REJECTIONS = [
  'DAILY_LIMIT_REACHED',
  'COLD_DAILY_LIMIT_REACHED',
  'COLD_CIRCUIT_OPEN',
  'REPEAT_SUPPRESSED',
  'SEND_QUEUE_FULL',
  'SEND_TIMEOUT',
] as const;

/** Emits `rejected` with the code of each send the gate stops, for the process hosting it to count (Prometheus). */
export const sendGateRejections = new EventEmitter();

/** Reports a 429 or 504 the gate (or a check that mirrors it) stops a send with, and returns it to be thrown. */
export function reportSendGateRejection<E>(err: E): E {
  if (err instanceof HttpException && (err.getStatus() === 429 || err.getStatus() === 504)) {
    const code = (err.getResponse() as { error?: unknown })?.error;
    try {
      sendGateRejections.emit('rejected', typeof code === 'string' ? code : `HTTP_${err.getStatus()}`);
    } catch {
      // A failing listener must never touch a send.
    }
  }
  return err;
}

/** Minimal profile shape the warm-up cap needs (subset of the Prisma Profile row). */
export interface WarmupCapInput {
  dailyMessageLimit?: number | null;
  warmupEnabled?: boolean | null;
  warmupStartPerDay?: number | null;
  warmupRampDays?: number | null;
  warmupStartedAt?: Date | null;
}

/**
 * Effective daily send cap for a profile at instant `now`, accounting for the
 * warm-up ramp. Returns null when unlimited.
 *
 * When warm-up is enabled AND a daily limit (the ramp target) is set, the cap
 * climbs linearly from warmupStartPerDay up to dailyMessageLimit over
 * warmupRampDays days of the organization's time zone (the daily reset's days),
 * anchored at warmupStartedAt. Day 0 is the day of the anchor. Missing/invalid warm-up config falls back to the plain daily limit
 * (no surprise cap). Warm-up with an unlimited target is a no-op (needs a target).
 * The result never exceeds the hard daily limit and never goes below 0.
 */
export function effectiveDailyCap(profile: WarmupCapInput, now: Date = new Date(), timeZone = DEFAULT_TIME_ZONE): number | null {
  const hardLimit = profile.dailyMessageLimit ?? null;
  if (!profile.warmupEnabled) return hardLimit;
  // Warm-up ramps toward the daily limit; with no numeric target there is nothing
  // to ramp to, so leave it unlimited.
  if (hardLimit == null) return null;

  const start = profile.warmupStartPerDay;
  const rampDays = profile.warmupRampDays;
  const startedAt = profile.warmupStartedAt;
  if (start == null || rampDays == null || rampDays < 1 || !startedAt) return hardLimit;

  const dayIndex = zonedTime(now, timeZone).day - zonedTime(startedAt, timeZone).day;
  // Day 0 (and any future anchor) is exactly the start cap. This also makes a
  // 1-day ramp behave sanely: day 0 = start, day 1+ = full limit.
  if (dayIndex <= 0) return Math.max(0, Math.min(hardLimit, start));
  if (dayIndex >= rampDays - 1) return hardLimit; // ramp complete

  const progress = dayIndex / Math.max(1, rampDays - 1);
  const capped = Math.round(start + (hardLimit - start) * progress);
  return Math.max(0, Math.min(hardLimit, capped));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The longest one engine send may take before the gate fails it (ms).
 *
 * A profile's sends run one after another, so a send that hangs holds every
 * later send of that profile. On 2026-11-01 one profile's sends sat `pending` for 18
 * hours, until the api was restarted, while its status read connected. Past this
 * bound the send fails with 504 SEND_TIMEOUT and the next one goes. It is far above
 * a normal send (seconds); raise it for large media over a slow link.
 */
const sendTimeoutEnv = Number(process.env.SEND_TIMEOUT_MS);
// Past 2^31-1 ms (or below 1) Node fires a timer at once, which would fail every send.
export const SEND_TIMEOUT_MS = sendTimeoutEnv >= 1 && sendTimeoutEnv <= 2_147_483_647 ? sendTimeoutEnv : 60_000;

/**
 * The longest a send made through the API may wait for its profile's earlier sends (ms): SEND_WAIT_MAX_MS, else
 * SEND_TIMEOUT_MS. A send that would wait longer is refused at once (429 SEND_QUEUE_FULL), and one that did, when its
 * turn comes, since a client or a proxy that gives up on the held request first may send it again while it still goes
 * out. Sends with no caller waiting (bulk, broadcast, scheduled, automation, queued) wait as long as it takes.
 */
const sendWaitEnv = Number(process.env.SEND_WAIT_MAX_MS);
export const SEND_WAIT_MAX_MS = sendWaitEnv >= 1 ? sendWaitEnv : SEND_TIMEOUT_MS;

/** The 429 for a send its profile's earlier sends would hold, or held, for waitMs: longer than maxWaitMs. */
function queueFull(hold: 'would hold' | 'held', waitMs: number, maxWaitMs: number): HttpException {
  return new HttpException(
    {
      error: 'SEND_QUEUE_FULL',
      message: `The profile's earlier sends ${hold} this one for about ${Math.ceil(waitMs / 1000)} s, longer than the ${Math.ceil(maxWaitMs / 1000)} s a send through the API may wait`,
      retryInMs: waitMs - maxWaitMs,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/** Engine sends report most failures by returning { success: false }, not by throwing. */
function wentOut(result: unknown): boolean {
  return (result as { success?: unknown } | null | undefined)?.success !== false;
}

/** Default cold-lane daily cap when neither coldDailyLimit nor dailyMessageLimit is set. */
const COLD_DEFAULT_DAILY_LIMIT = Number(process.env.COLD_DEFAULT_DAILY_LIMIT) || 250;

/**
 * Classify an outbound send as "cold" (business-initiated) vs "service" (reply).
 *
 * A send is a SERVICE reply when the recipient messaged this profile, or called it,
 * within serviceWindowHours (WhatsApp's customer-service window) — those are not subject
 * to the reach-out lock and must flow freely. Everything else to a person is COLD
 * (first contact / outside the window: OTP, notifications, marketing). Group,
 * broadcast and newsletter sends are never cold outreach. A missing recipient
 * defaults to service so we never block a send we cannot classify.
 */
export async function classifyColdSend(
  profileId: string,
  recipient: string | undefined,
  serviceWindowHours: number,
  now: Date = new Date(),
): Promise<boolean> {
  if (!recipient) return false;
  const jid = recipient.replace(/@c\.us$/, '@s.whatsapp.net');
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return false;
  const since = new Date(now.getTime() - Math.max(0, serviceWindowHours) * 60 * 60 * 1000);

  // A contact can be stored under either its phone JID or its hidden @lid form
  // (multi-device). Gather every linked JID so an in-window reply persisted under
  // the alternate form still matches. (Truly unresolved @lid inbound with no
  // stored link can't be connected without the live engine — a known limitation.)
  const candidates = new Set<string>([jid]);
  const linked = await prisma.conversation.findMany({
    where: { profileId, OR: [{ jid }, { metadata: { path: ['lidJid'], equals: jid } }] },
    select: { jid: true, metadata: true },
  });
  for (const c of linked) {
    candidates.add(c.jid);
    const lid = (c.metadata as any)?.lidJid;
    if (typeof lid === 'string' && lid) candidates.add(lid);
  }

  const lastInbound = await prisma.message.findFirst({
    where: {
      profileId,
      direction: 'incoming',
      conversation: { is: { profileId, jid: { in: [...candidates] } } },
    },
    orderBy: { timestamp: 'desc' },
    select: { timestamp: true },
  });
  if (lastInbound && lastInbound.timestamp >= since) return false;
  // An incoming call opens the window too: the caller reached out first.
  // A failing lookup (for example a missing `calls` table) must never break the send itself.
  try {
    const recentCall = await prisma.call.findFirst({
      where: { profileId, direction: 'incoming', fromJid: { in: [...candidates] }, startedAt: { gte: since } },
      select: { id: true },
    });
    return !recentCall;
  } catch {
    return true;
  }
}

/** Fields the lane cap resolver reads (superset of WarmupCapInput). */
export type LaneCapInput = WarmupCapInput & { coldDailyLimit?: number | null };

/**
 * Effective daily cap for a lane. Replies (service) only hit the plain daily
 * backstop with no warm-up throttling; cold sends hit the cold cap
 * (coldDailyLimit → dailyMessageLimit → the conservative default), ramped by the
 * warm-up schedule. Null means uncapped.
 */
export function effectiveCapForLane(profile: LaneCapInput, isCold: boolean, now: Date = new Date(), timeZone = DEFAULT_TIME_ZONE): number | null {
  if (!isCold) return profile.dailyMessageLimit ?? null;
  const baseColdLimit = profile.coldDailyLimit ?? profile.dailyMessageLimit ?? COLD_DEFAULT_DAILY_LIMIT;
  return effectiveDailyCap({ ...profile, dailyMessageLimit: baseColdLimit }, now, timeZone);
}

// ---- Cold-lane circuit breaker (delivery-health protection) ------------------
// When cold (business-initiated) sends stop being delivered — the classic sign a
// number is reach-out-locked — pause the COLD lane so we stop digging the hole and
// stop wasting OTP attempts. Replies (service lane) are never affected. After a
// cooldown the breaker half-opens: one probe cold send is allowed, and its ack
// closes (recovered) or re-arms (still failing) the breaker.
const COLD_CIRCUIT_WINDOW = Number(process.env.COLD_CIRCUIT_WINDOW) || 10;
const COLD_CIRCUIT_MIN_SUCCESS = Number(process.env.COLD_CIRCUIT_MIN_SUCCESS) || 0.4;
const COLD_CIRCUIT_MIN_SAMPLES = Number(process.env.COLD_CIRCUIT_MIN_SAMPLES) || 5;
export const COLD_CIRCUIT_COOLDOWN_MS = Number(process.env.COLD_CIRCUIT_COOLDOWN_MS) || 30 * 60 * 1000;

const DELIVERED_STATUSES = ['delivered', 'read', 'played'];
// Ack-derived terminal states only. 'failed' is deliberately excluded: it is set
// by the SEND path (policy 429s / engine throws), never by an ack, and always on
// a never-transmitted row — counting it would let the breaker poison itself.
const TERMINAL_STATUSES = [...DELIVERED_STATUSES, 'unknown'];

/**
 * Is the cold circuit currently blocking sends? Returns true when the breaker is
 * open AND still within its cooldown. Once the cooldown elapses it returns false
 * so the next cold send acts as a half-open probe.
 */
export function isColdCircuitBlocking(
  state: string | null | undefined,
  openedAt: Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (state !== 'open') return false;
  const opened = openedAt?.getTime() ?? 0;
  return now.getTime() - opened < COLD_CIRCUIT_COOLDOWN_MS;
}

/**
 * Re-evaluate the cold circuit after a cold message reaches a terminal ack.
 * Returns the state transition ('opened' | 'closed') so the caller can alert, or
 * null when nothing changed. `ackWasSuccess` = the just-resolved cold ack was a
 * delivery (delivered/read/played) rather than a failure (unknown/failed).
 */
export async function evaluateColdCircuit(
  profileId: string,
  ackWasSuccess: boolean,
): Promise<'opened' | 'closed' | null> {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { coldCircuitState: true },
  });
  if (!profile) return null;

  if (profile.coldCircuitState === 'open') {
    if (ackWasSuccess) {
      // Half-open probe delivered → recovered. CAS guarded to 'open' so only the
      // ack that actually performs the transition returns 'closed' (no double-alert).
      const r = await prisma.profile.updateMany({
        where: { id: profileId, coldCircuitState: 'open' },
        data: { coldCircuitState: 'closed', coldCircuitOpenedAt: null },
      });
      return r.count === 1 ? 'closed' : null;
    }
    // Still failing → re-arm the cooldown so it doesn't immediately half-open again.
    await prisma.profile.updateMany({
      where: { id: profileId, coldCircuitState: 'open' },
      data: { coldCircuitOpenedAt: new Date() },
    });
    return null;
  }

  // Closed: open only when the recent REAL (transmitted) cold outcomes are mostly
  // failures. Exclude never-transmitted rows — policy 429s and engine-throw failures
  // keep the `pending_` placeholder id — so the breaker never counts its own blocks.
  const recent = await prisma.message.findMany({
    where: {
      profileId,
      lane: 'cold',
      direction: 'outgoing',
      status: { in: TERMINAL_STATUSES },
      NOT: { messageId: { startsWith: 'pending_' } },
    },
    orderBy: { createdAt: 'desc' },
    take: COLD_CIRCUIT_WINDOW,
    select: { status: true },
  });
  if (recent.length < COLD_CIRCUIT_MIN_SAMPLES) return null;
  const delivered = recent.filter((m) => DELIVERED_STATUSES.includes(m.status)).length;
  if (delivered / recent.length < COLD_CIRCUIT_MIN_SUCCESS) {
    const r = await prisma.profile.updateMany({
      where: { id: profileId, coldCircuitState: 'closed' },
      data: { coldCircuitState: 'open', coldCircuitOpenedAt: new Date() },
    });
    return r.count === 1 ? 'opened' : null;
  }
  return null;
}

// Repeat-reply suppressor. An automation that answers every inbound message with
// the same text turns one upstream incident into a quota outage: on 2026-08-23 a
// mass power-cut drove an 18x inbound surge, and 1463 identical "VirA belum
// memahami maksud Anda" replies burned 74% of a 2000/day cap in two hours — one
// conversation alone took 596. The customers were real and their messages were
// distinct; only the REPLY was stuttering, so nothing upstream of the gate could
// see it. Suppress an identical text to the same recipient inside the window.
//
// Deliberately scoped tight so it cannot eat real traffic: same profile, same
// recipient, byte-identical text, short window. Distinct texts (OTPs, answers,
// media) never match. Set SEND_REPEAT_SUPPRESS_MS=0 to disable entirely.
export const REPEAT_SUPPRESS_MS = Number(process.env.SEND_REPEAT_SUPPRESS_MS ?? 60_000);
/** Cap on remembered (recipient, text) pairs, so a long-running process cannot grow unbounded. */
const REPEAT_MEMO_MAX = 5000;

/**
 * The suppressor key for an outbound send, or undefined to opt this send out.
 *
 * Only plain `text` opts in. Media, location, contacts, buttons and everything
 * else return undefined and are never suppressed: their payloads are large or
 * structured, two of them are rarely byte-identical by accident, and wrongly
 * dropping one is far more costly than the quota it saves.
 */
export function repeatDedupeText(type: string, content: any): string | undefined {
  if (type !== 'text') return undefined;
  const text = content?.text;
  return typeof text === 'string' && text.length > 0 ? text : undefined;
}

@Injectable()
export class SendGateService {
  private readonly logger = new Logger(SendGateService.name);

  // Per-profile serial chain (in-process mutex). The STORED tail always resolves
  // so one failure/429 never wedges the profile's queue; the caller-facing
  // promise carries the real result/error. Single-instance only (see SOP).
  private readonly profileChains = new Map<string, Promise<unknown>>();
  /** Sends of each profile in its chain, waiting or running: what a new send waits behind. */
  private readonly inChain = new Map<string, number>();
  private readonly lastSentAt = new Map<string, number>();
  /** key -> epoch ms of the last IDENTICAL text accepted for that recipient. */
  private readonly lastRepeatAt = new Map<string, number>();

  /**
   * Drop memo entries older than the window, then hard-cap the map. Called on
   * every check, so the map tracks only what the window can still match.
   */
  private pruneRepeatMemo(now: number): void {
    for (const [k, t] of this.lastRepeatAt) {
      if (now - t >= REPEAT_SUPPRESS_MS) this.lastRepeatAt.delete(k);
    }
    // Insertion-ordered: deleting from the front drops the oldest first.
    while (this.lastRepeatAt.size > REPEAT_MEMO_MAX) {
      const oldest = this.lastRepeatAt.keys().next().value;
      if (oldest === undefined) break;
      this.lastRepeatAt.delete(oldest);
    }
  }

  /**
   * Serialize the send for this profile, apply the inter-message delay, enforce
   * the daily limit (429 when reached), run sendFn for at most SEND_TIMEOUT_MS
   * (504 past it), and increment the daily counter when the send went out.
   * Returns sendFn's result, or rejects with the send error / a 429 or 504
   * HttpException.
   *
   * `dedupeText` opts this send into the repeat-reply suppressor. Pass the plain
   * message text for text sends; omit it (media, or any send that must always go
   * out) and the suppressor is skipped for that call.
   *
   * `maxWaitMs` bounds the wait of a send whose caller is waiting for it (an HTTP
   * request): one that would wait longer is refused at once with 429
   * SEND_QUEUE_FULL, and one that did wait longer, when its turn comes. Without
   * it, a send waits its turn however long it takes.
   */
  async executeWithGate<T>(
    profileId: string,
    sendFn: () => Promise<T>,
    recipient?: string,
    isCold?: boolean,
    dedupeText?: string,
    maxWaitMs?: number,
  ): Promise<T> {
    // Nothing awaits after this, so the sends a send is measured against are the ones it joins.
    if (maxWaitMs !== undefined) this.refuseLongWait(profileId, await this.paceOf(profileId), maxWaitMs);
    const prev = this.profileChains.get(profileId) ?? Promise.resolve();
    const joinedAt = Date.now();
    const run = () => {
      // The estimate leaves out how long the engine takes, up to SEND_TIMEOUT_MS a send: a send held past its bound is
      // refused before it paces or reaches the engine, not sent long after its caller gave up.
      const waitedMs = Date.now() - joinedAt;
      if (maxWaitMs !== undefined && waitedMs > maxWaitMs) throw queueFull('held', waitedMs, maxWaitMs);
      return this.gatedRun(profileId, sendFn, recipient, isCold, dedupeText);
    };
    // Run after the previous send for this profile, whether it resolved or rejected.
    const runResult = prev.then(run, run);
    runResult.catch(reportSendGateRejection);
    this.inChain.set(profileId, (this.inChain.get(profileId) ?? 0) + 1);
    const settled = () => {
      const left = (this.inChain.get(profileId) ?? 1) - 1;
      if (left > 0) this.inChain.set(profileId, left);
      else this.inChain.delete(profileId);
    };
    // The stored tail must never reject (or it poisons the chain).
    this.profileChains.set(profileId, runResult.then(settled, settled));
    return runResult;
  }

  /** The longest gatedRun paces one send of the profile: messageDelayMs, and its jitter at most. */
  private async paceOf(profileId: string): Promise<number> {
    const profile = await prisma.profile.findUnique({
      where: { id: profileId },
      select: { messageDelayMs: true, messageDelayJitterMs: true },
    });
    return (profile?.messageDelayMs ?? 1500) + Math.max(0, profile?.messageDelayJitterMs ?? 0);
  }

  /**
   * Refuses, with 429 SEND_QUEUE_FULL, a send that would wait longer than maxWaitMs: the pacing still owed since the
   * last send began, and one pace for each send already in the profile's chain. An estimate: it leaves out how long
   * those sends take in the engine.
   */
  private refuseLongWait(profileId: string, paceMs: number, maxWaitMs: number): void {
    const owedMs = Math.max(0, (this.lastSentAt.get(profileId) ?? 0) + paceMs - Date.now());
    const waitMs = owedMs + (this.inChain.get(profileId) ?? 0) * paceMs;
    if (waitMs <= maxWaitMs) return;
    throw reportSendGateRejection(queueFull('would hold', waitMs, maxWaitMs));
  }

  private async gatedRun<T>(
    profileId: string,
    sendFn: () => Promise<T>,
    recipient?: string,
    isColdArg?: boolean,
    dedupeText?: string,
  ): Promise<T> {
    // 0. Repeat-reply suppression. Runs FIRST: a stuttered reply must cost neither
    //    the inter-message delay nor a slot of the daily cap. Rejected with 429 so
    //    existing callers mark the row 'failed' (excluded from cold-circuit
    //    accounting) rather than reporting a send that never happened.
    const repeatKey =
      REPEAT_SUPPRESS_MS > 0 && recipient && dedupeText
        ? `${profileId}|${recipient}|${dedupeText}`
        : null;
    if (repeatKey) {
      const now = Date.now();
      this.pruneRepeatMemo(now);
      const previous = this.lastRepeatAt.get(repeatKey);
      if (previous !== undefined && now - previous < REPEAT_SUPPRESS_MS) {
        const retryInMs = REPEAT_SUPPRESS_MS - (now - previous);
        this.logger.warn(
          `Suppressed repeat reply to ${recipient.replace(/[\r\n]/g, '')} on profile ${profileId.replace(/[\r\n]/g, '')} (identical text ${now - previous}ms ago)`,
        );
        throw new HttpException(
          { error: 'REPEAT_SUPPRESSED', retryInMs },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const profile = await prisma.profile.findUnique({
      where: { id: profileId },
      select: {
        messageDelayMs: true,
        messageDelayJitterMs: true,
        dailyMessageLimit: true,
        dailyMessageCount: true,
        dailyResetAt: true,
        warmupEnabled: true,
        warmupStartPerDay: true,
        warmupRampDays: true,
        warmupStartedAt: true,
        serviceWindowHours: true,
        coldDailyLimit: true,
        coldMessageCount: true,
        coldCircuitState: true,
        coldCircuitOpenedAt: true,
        ...ORG_TIME_ZONE,
      },
    });
    if (!profile) throw new NotFoundException('Profile not found');
    const timeZone = timeZoneOf(profile);

    // 1. Inter-message delay (block-and-wait), with optional additive jitter.
    // The base messageDelayMs is always the floor; jitter only ever slows sends.
    const baseDelay = profile.messageDelayMs ?? 1500;
    const jitterMax = Math.max(0, profile.messageDelayJitterMs ?? 0);
    const delayMs = baseDelay + (jitterMax > 0 ? Math.floor(Math.random() * (jitterMax + 1)) : 0);
    const last = this.lastSentAt.get(profileId) ?? 0;
    const wait = Math.max(0, delayMs - (Date.now() - last));
    if (wait > 0) await sleep(wait);
    // Record the attempt time now so a burst of failures/429s cannot collapse the
    // inter-message spacing.
    this.lastSentAt.set(profileId, Date.now());

    // 2. Lazy daily reset, at the organization's midnight, for both the total and cold counters: DailyResetCron's reset,
    // for the sends in the minutes before it runs. Only a reset still due is written, so after the cron's it changes nothing.
    const now = new Date();
    let count = profile.dailyMessageCount ?? 0;
    let coldCount = profile.coldMessageCount ?? 0;
    let resetAt = profile.dailyResetAt;
    if (!resetAt || resetAt <= now) {
      count = 0;
      coldCount = 0;
      resetAt = nextLocalMidnight(now, timeZone);
      await prisma.profile
        .update({
          where: { id: profileId, OR: [{ dailyResetAt: null }, { dailyResetAt: { lte: now } }] },
          data: { dailyMessageCount: 0, coldMessageCount: 0, dailyResetAt: resetAt },
        })
        .catch((e: unknown) => {
          if ((e as { code?: string }).code !== 'P2025') throw e; // the cron reset it meanwhile
        });
    }

    // 3. Lane-aware governance. Replies (in service window) only hit the high
    // overall backstop; cold sends hit the circuit breaker + the dedicated cold cap.
    const isCold =
      isColdArg ?? (await classifyColdSend(profileId, recipient, profile.serviceWindowHours ?? 24, now));

    // 3a. Cold circuit breaker: pause cold sends while open (delivery is failing /
    // the number is reach-out-locked). Replies are never blocked here.
    if (isCold && profile.coldCircuitState === 'open') {
      if (isColdCircuitBlocking(profile.coldCircuitState, profile.coldCircuitOpenedAt, now)) {
        const retryAt = new Date((profile.coldCircuitOpenedAt?.getTime() ?? now.getTime()) + COLD_CIRCUIT_COOLDOWN_MS);
        throw new HttpException({ error: 'COLD_CIRCUIT_OPEN', lane: 'cold', retryAt }, HttpStatus.TOO_MANY_REQUESTS);
      }
      // Cooldown elapsed → admit exactly ONE half-open probe. CAS on openedAt so a
      // concurrent burst can't all probe; the winner re-arms the cooldown, and its
      // ack will close (recovered) or re-arm the breaker.
      const claim = await prisma.profile.updateMany({
        where: { id: profileId, coldCircuitState: 'open', coldCircuitOpenedAt: profile.coldCircuitOpenedAt },
        data: { coldCircuitOpenedAt: now },
      });
      if (claim.count !== 1) {
        const retryAt = new Date(now.getTime() + COLD_CIRCUIT_COOLDOWN_MS);
        throw new HttpException({ error: 'COLD_CIRCUIT_OPEN', lane: 'cold', retryAt }, HttpStatus.TOO_MANY_REQUESTS);
      }
    }

    const cap = effectiveCapForLane(profile, isCold, now, timeZone);
    const laneCount = isCold ? coldCount : count;
    if (cap != null && laneCount >= cap) {
      throw new HttpException(
        {
          error: isCold ? 'COLD_DAILY_LIMIT_REACHED' : 'DAILY_LIMIT_REACHED',
          lane: isCold ? 'cold' : 'service',
          limit: cap,
          count: laneCount,
          resetAt,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // 4. Send, then count it only if it went out. Cold sends advance both the total
    // and the cold counter; replies advance only the total.
    const countSent = async () => {
      // Arm the repeat window only on a send that actually went out. Arming before
      // sendFn would let one engine failure suppress the legitimate retry of a
      // message the customer never received.
      if (repeatKey) this.lastRepeatAt.set(repeatKey, Date.now());
      await prisma.profile.update({
        where: { id: profileId },
        data: {
          dailyMessageCount: { increment: 1 },
          ...(isCold ? { coldMessageCount: { increment: 1 } } : {}),
        },
      });
    };
    const sending = Promise.resolve(sendFn());
    const result = await withTimeout(sending, SEND_TIMEOUT_MS, () => this.sendTimedOut(profileId, sending, countSent));
    if (wentOut(result)) await countSent();
    return result;
  }

  /**
   * The 504 for a send still running after SEND_TIMEOUT_MS. The engine call cannot be
   * cancelled: if it still goes out, it is counted then and logged, as its caller was
   * told it failed and a retry would send it twice.
   */
  private sendTimedOut(profileId: string, sending: Promise<unknown>, countLate: () => Promise<void>): HttpException {
    const profile = profileId.replace(/[\r\n]/g, '');
    const failedAt = Date.now();
    this.logger.warn(`Send on profile ${profile} did not finish within ${SEND_TIMEOUT_MS}ms; failed it so the next sends can go`);
    sending.then(
      (late) => {
        if (!wentOut(late)) return;
        this.logger.warn(`Send on profile ${profile} went out ${Date.now() - failedAt}ms after it was failed as SEND_TIMEOUT`);
        countLate().catch(() => undefined); // best effort: the counter is a cap, not a ledger
      },
      () => undefined,
    );
    return new HttpException(
      {
        error: 'SEND_TIMEOUT',
        message: `The WhatsApp engine did not finish this send within ${SEND_TIMEOUT_MS} ms. It may still be delivered, so a retry can send it twice.`,
        timeoutMs: SEND_TIMEOUT_MS,
      },
      HttpStatus.GATEWAY_TIMEOUT,
    );
  }
}
