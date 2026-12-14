// MultiWA Gateway - Broadcast Service
// apps/api/src/modules/broadcast/broadcast.service.ts

import { Injectable, NotFoundException, BadRequestException, Logger, OnModuleInit, HttpException, HttpStatus } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { ORG_TIME_ZONE, failureOf, nextLocalMidnight, timeZoneOf, type SendFailure } from '@multiwa/engine-runtime';
import { CreateBroadcastDto, UpdateBroadcastDto, ScheduleBroadcastDto } from './dto';
import { MessagesService } from '../messages/messages.service';
import { queryDate } from '../../common/query-date';

/**
 * The send gate's refusals that every later recipient would meet too, until the gate opens again: a broadcast pauses at
 * one and goes on by itself then, and a bulk batch stops.
 */
const STOPS_A_BATCH = new Set(['DAILY_LIMIT_REACHED', 'COLD_DAILY_LIMIT_REACHED', 'COLD_CIRCUIT_OPEN']);

/**
 * When the send gate opens again, from its refusal: the cold circuit's retryAt, or a daily limit's resetAt (the next
 * midnight of the organization's time zone, `timeZone`). At least a minute from now, so a gate that refuses past its own
 * time is not asked again every tick.
 */
function gateOpensAt(error: unknown, timeZone: string, now = new Date()): Date {
  const body = error instanceof HttpException ? (error.getResponse() as { retryAt?: unknown; resetAt?: unknown }) : undefined;
  const given = new Date((body?.retryAt ?? body?.resetAt) as string | Date);
  const at = Number.isNaN(given.getTime()) ? nextLocalMidnight(now, timeZone) : given;
  return new Date(Math.max(at.getTime(), now.getTime() + 60_000));
}

/** A recipient's status from its message's, once WhatsApp's receipts or a queued send have moved it on. */
const RECIPIENT_STATUS: Record<string, string> = {
  queued: 'pending',
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  played: 'read',
  failed: 'failed',
};

/**
 * What a broadcast's API responses leave out: the recipient snapshot the loop sends to (a number per recipient, so a
 * broadcast to every contact carried them all) and the loop's position in it. Recipients are read, paged, through
 * GET /broadcast/:id/recipients.
 */
const PUBLIC_OMIT = { resolvedRecipients: true, cursor: true } as const;

/** A broadcast row as the API answers it, without PUBLIC_OMIT's fields. */
export function publicBroadcast<T extends Record<string, unknown>>(row: T): Omit<T, 'resolvedRecipients' | 'cursor'> {
  const { resolvedRecipients: _snapshot, cursor: _cursor, ...rest } = row;
  return rest;
}

@Injectable()
export class BroadcastService implements OnModuleInit {
  private readonly logger = new Logger(BroadcastService.name);

  // In-process supersession guard. Each launched execution loop gets a monotonic run
  // token; the map holds the CURRENT token per broadcast. A loop exits as soon as its
  // token is no longer current, so a pause→resume that spawns a fresh loop while the
  // old one is parked in a delay() can never leave two loops sending the same tail.
  private readonly activeRun = new Map<string, number>();
  private runSeq = 0;

  constructor(
    private readonly messagesService: MessagesService,
  ) {}

  /**
   * Crash recovery. On boot, any broadcast left in `running` status is orphaned —
   * its in-process execution loop died with the previous process. Re-launch each
   * from its persisted cursor. Because the cursor advances BEFORE every send
   * (at-most-once), recovery never re-sends an already-attempted recipient.
   *
   * Runs only in the API process (BroadcastModule is API-only). Assumes a single
   * API instance; with multiple replicas each would recover, so guard with a lock
   * before scaling out (tracked as a follow-up).
   */
  async onModuleInit() {
    try {
      const orphaned = await prisma.broadcast.findMany({
        where: { status: 'running' },
        select: { id: true, profileId: true, cursor: true },
      });
      if (orphaned.length === 0) return;

      this.logger.warn(
        `Recovering ${orphaned.length} orphaned broadcast(s) left running after restart: ` +
          orphaned.map((b) => `${b.id}@${b.cursor}`).join(', '),
      );
      for (const b of orphaned) {
        this.launchExecution(b.id);
      }
    } catch (err: any) {
      // Never let recovery crash boot; a stuck broadcast can still be resumed manually.
      this.logger.error(`Broadcast recovery failed: ${err.message}`);
    }
  }

  /**
   * Fire the (resumable) execution loop without blocking the caller, logging any
   * unhandled error. Used by start(), resume(), boot recovery, and a bulk batch.
   */
  launchExecution(broadcastId: string) {
    // Claim the run token synchronously (before yielding to the event loop) so a loop
    // parked in delay() observes the supersession the instant a new loop is launched.
    const run = ++this.runSeq;
    this.activeRun.set(broadcastId, run);
    this.runExecution(broadcastId, run).catch(async (err) => {
      this.logger.error(`Broadcast ${broadcastId} execution error: ${err.message}`);
      // A bulk batch has no resume: it ends failed, the messages it did not send cancelled. A broadcast stays running,
      // for a pause and resume, or the next start, to go on from its cursor.
      await prisma.broadcast
        .updateMany({ where: { id: broadcastId, bulkBatch: { not: null }, status: 'running' }, data: { status: 'failed', completedAt: new Date() } })
        .catch(() => undefined);
    });
  }

  // Create broadcast
  async create(dto: CreateBroadcastDto) {
    return prisma.broadcast.create({
      data: {
        profileId: dto.profileId,
        name: dto.name,
        message: dto.message,
        recipients: dto.recipients as any,
        status: 'draft',
        settings: (dto.settings || {
          delayMin: 3000,   // 3-10 seconds between messages
          delayMax: 10000,
          batchSize: 50,
          retryFailed: true,
          retryAttempts: 3,
        }) as any,
        stats: {
          total: 0,
          pending: 0,
          sent: 0,
          delivered: 0,
          read: 0,
          failed: 0,
        },
      },
    });
  }

  /**
   * A profile's broadcasts, the newest first; `limit` (1 to 100) and `offset` page them, and without `limit` every one
   * comes. The rows leave out the recipient snapshot and the loop's position in it (PUBLIC_OMIT).
   */
  async findAll(profileId: string, options: { status?: string; limit?: number | string; offset?: number | string }) {
    // A bulk batch is read through /bulk.
    const where: any = { profileId, bulkBatch: null };
    if (options.status) where.status = options.status;
    const limit = options.limit === undefined ? undefined : Math.min(Math.max(Math.trunc(Number(options.limit)) || 100, 1), 100);
    const offset = Math.max(Math.trunc(Number(options.offset)) || 0, 0);

    return this.withReceipts(
      await prisma.broadcast.findMany({
        where,
        omit: PUBLIC_OMIT,
        orderBy: { createdAt: 'desc' },
        ...(limit ? { take: limit } : {}),
        ...(offset ? { skip: offset } : {}),
      }),
    );
  }

  // Get broadcast by ID
  async findOne(id: string) {
    const broadcast = await prisma.broadcast.findUnique({ where: { id } });
    // A bulk batch is read and cancelled through /bulk: its message is a list, which no broadcast route edits.
    if (!broadcast || broadcast.bulkBatch) throw new NotFoundException('Broadcast not found');
    return (await this.withReceipts([broadcast]))[0];
  }

  /**
   * The broadcasts with what their recipients' messages say: delivered and read from WhatsApp's receipts, and a queued
   * send that failed after the loop counted it moves from sent to failed. A broadcast with no recipient sent keeps its
   * stored counts: it has sent nothing yet, or it ran before recipients were recorded.
   */
  private async withReceipts<T extends { id: string; stats: unknown }>(broadcasts: T[]): Promise<T[]> {
    if (broadcasts.length === 0) return broadcasts;
    const receipts = await prisma.$queryRaw<Array<{ id: string; delivered: number; read: number; failed: number }>>`
      SELECT r."broadcastId" AS id,
        count(*) FILTER (WHERE m.status IN ('delivered', 'read', 'played'))::int AS delivered,
        count(*) FILTER (WHERE m.status IN ('read', 'played'))::int AS read,
        count(*) FILTER (WHERE m.status = 'failed')::int AS failed
      FROM broadcast_recipients r JOIN messages m ON m.id = r."messageId"
      WHERE r."broadcastId" = ANY(${broadcasts.map((b) => b.id)}) AND r.status = 'sent'
      GROUP BY r."broadcastId"`;
    const of = new Map(receipts.map((r) => [r.id, r]));
    return broadcasts.map((b) => {
      const r = of.get(b.id);
      if (!r) return b;
      const stats = (b.stats ?? {}) as Record<string, number>;
      return {
        ...b,
        stats: { ...stats, sent: (stats.sent ?? 0) - r.failed, failed: (stats.failed ?? 0) + r.failed, delivered: r.delivered, read: r.read },
      };
    });
  }

  // Update broadcast
  async update(id: string, dto: UpdateBroadcastDto) {
    const broadcast = await this.findOne(id);

    // Only these four are editable. The execution state (status, cursor, resolvedRecipients, stats, timestamps) is the
    // loop's: a completed broadcast set back to 'draft', or a paused one's cursor set to 0, would send the whole list
    // again.
    const data: any = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.message !== undefined) data.message = dto.message;
    if (dto.recipients !== undefined) data.recipients = dto.recipients;
    if (dto.settings !== undefined) data.settings = dto.settings;

    // Content/structure may only change while the broadcast is still a draft.
    if (broadcast.status !== 'draft' && Object.keys(data).length > 0) {
      throw new BadRequestException('Can only edit a broadcast while it is in draft status');
    }

    return prisma.broadcast.update({ where: { id }, data });
  }

  // Delete broadcast
  async delete(id: string) {
    const broadcast = await this.findOne(id);
    
    if (['running'].includes(broadcast.status)) {
      throw new BadRequestException('Cannot delete running broadcast. Pause or cancel first.');
    }

    await prisma.broadcast.delete({ where: { id } });
    return { success: true };
  }

  // Schedule broadcast
  async schedule(id: string, dto: ScheduleBroadcastDto) {
    const broadcast = await this.findOne(id);

    // Only a not-yet-started (draft) broadcast may be scheduled. Allowing a paused
    // (partially-sent) broadcast to be scheduled would let the cron re-launch it from
    // cursor 0 and re-send everyone already contacted — resume() is the way to continue
    // a paused broadcast.
    if (broadcast.status !== 'draft') {
      throw new BadRequestException(
        'Only draft broadcasts can be scheduled; resume a paused broadcast to continue it',
      );
    }

    // A date that is not one is a 400 too: it is never in the past, and Prisma fails to store it (a 500).
    const scheduledAt = queryDate(dto.scheduledAt, 'scheduledAt');
    if (!scheduledAt || scheduledAt <= new Date()) {
      throw new BadRequestException('Scheduled time must be in the future');
    }

    // Calculate recipient count
    const recipientCount = await this.calculateRecipientCount(broadcast);

    return prisma.broadcast.update({
      where: { id },
      data: {
        status: 'scheduled',
        scheduledAt,
        stats: {
          ...(broadcast.stats as any),
          total: recipientCount,
          pending: recipientCount,
        },
      },
    });
  }

  // Start broadcast immediately (manual trigger).
  async start(id: string) {
    const broadcast = await this.findOne(id);

    if (!['draft', 'scheduled', 'paused'].includes(broadcast.status)) {
      throw new BadRequestException('Cannot start broadcast in current status');
    }

    // A paused broadcast may be partially sent. Starting it must NEVER restart from
    // scratch (that re-sends everyone already contacted) — continue it exactly like
    // resume(), which preserves the durable cursor/snapshot.
    if (broadcast.status === 'paused') {
      return this.resume(id);
    }

    // draft / scheduled: nothing has been sent yet. Atomically claim the transition to
    // 'running' — two concurrent starts, or a manual start racing the scheduler cron,
    // must never both launch execution and double-send the whole list (spam/ban risk).
    const claimed = await this.claimForRunning(id, broadcast.status);
    if (!claimed) {
      throw new BadRequestException('Broadcast state changed; please retry');
    }

    const recipientCount = await this.prepareAndLaunchOrRevert(id, broadcast, broadcast.status);
    if (recipientCount === null) {
      // Nothing to send: undo the claim so the broadcast returns to its prior status.
      await prisma.broadcast.update({ where: { id }, data: { status: broadcast.status } });
      throw new BadRequestException('No recipients found for this broadcast');
    }

    return { success: true, message: 'Broadcast started', recipientCount };
  }

  /**
   * Start a scheduled broadcast whose time has come. Invoked by the scheduler cron.
   * The claim is a single atomic compare-and-set on (status='scheduled', due) → running,
   * so overlapping cron ticks and manual starts elect exactly one winner. Never throws
   * (the cron logs failures per-broadcast).
   */
  async startScheduled(id: string): Promise<void> {
    const claim = await prisma.broadcast.updateMany({
      where: { id, status: 'scheduled', scheduledAt: { lte: new Date() } },
      data: { status: 'running' },
    });
    if (claim.count !== 1) return; // not due, not scheduled, or another tick won the race

    const broadcast = await prisma.broadcast.findUnique({ where: { id } });
    if (!broadcast) return;

    // On a transient error after the claim, revert to 'scheduled' so the next cron tick retries.
    const recipientCount = await this.prepareAndLaunchOrRevert(id, broadcast, 'scheduled');
    if (recipientCount === null) {
      // Claimed but empty — fail it rather than reverting to 'scheduled', which would
      // make the cron re-pick it on every tick forever.
      await prisma.broadcast.update({
        where: { id },
        data: { status: 'failed', completedAt: new Date() },
      });
      this.logger.warn(`Scheduled broadcast ${id} has no recipients; marked failed`);
    } else {
      this.logger.log(`Scheduled broadcast ${id} started (${recipientCount} recipients)`);
    }
  }

  /**
   * Atomic single-winner transition <fromStatus> → running. Returns true iff this
   * caller performed the transition (exactly one concurrent caller can).
   */
  private async claimForRunning(id: string, fromStatus: string): Promise<boolean> {
    const res = await prisma.broadcast.updateMany({
      where: { id, status: fromStatus },
      // A pause the send gate made ends with it.
      data: { status: 'running', pauseReason: null, resumeAt: null },
    });
    return res.count === 1;
  }

  /**
   * With the broadcast already claimed as 'running', resolve + snapshot recipients,
   * persist the execution snapshot, and launch. Recipients are resolved once here so
   * execution (and any later crash recovery) always walks the exact same list by index
   * — re-resolving would be non-deterministic if contacts/tags changed. Returns the
   * recipient count, or null if none resolved (caller resolves the empty claim).
   */
  private async prepareAndLaunch(id: string, broadcast: any): Promise<number | null> {
    const recipientPhones = await this.resolveRecipients(broadcast);
    if (recipientPhones.length === 0) return null;

    await prisma.broadcast.update({
      where: { id },
      data: {
        startedAt: broadcast.startedAt || new Date(),
        resolvedRecipients: recipientPhones,
        cursor: 0,
        stats: {
          total: recipientPhones.length,
          pending: recipientPhones.length,
          sent: 0,
          delivered: 0,
          read: 0,
          failed: 0,
        },
      },
    });

    // Execute broadcast asynchronously (don't await). Survives restart via onModuleInit.
    this.launchExecution(id);
    return recipientPhones.length;
  }

  /**
   * prepareAndLaunch, but if it throws (e.g. a transient DB error after the atomic claim
   * already set status='running'), roll the status back to `revertStatus` so a broadcast
   * is never stranded 'running' with no live loop while the process stays up. Re-throws.
   */
  private async prepareAndLaunchOrRevert(
    id: string,
    broadcast: any,
    revertStatus: string,
  ): Promise<number | null> {
    try {
      return await this.prepareAndLaunch(id, broadcast);
    } catch (err) {
      await prisma.broadcast
        .update({ where: { id }, data: { status: revertStatus } })
        .catch(() => undefined);
      throw err;
    }
  }

  // Resolve recipients to phone numbers
  private async resolveRecipients(broadcast: any): Promise<string[]> {
    const recipients = broadcast.recipients as any;
    
    switch (recipients.type) {
      case 'tags': {
        const contacts = await prisma.contact.findMany({
          where: {
            profileId: broadcast.profileId,
            tags: { hasSome: recipients.value },
          },
          select: { phone: true },
        });
        return contacts.map(c => c.phone).filter(Boolean);
      }
      case 'contacts': {
        // Contact ids, phone numbers and JIDs, in any mix: an id stands for its contact's phone (none: skipped), and
        // any other value is a number or a JID as it is.
        const values: string[] = recipients.value || [];
        const contacts = await prisma.contact.findMany({
          where: { profileId: broadcast.profileId, id: { in: values } },
          select: { id: true, phone: true },
        });
        const phoneOf = new Map(contacts.map((c) => [c.id, c.phone]));
        return values.map((v) => (phoneOf.has(v) ? phoneOf.get(v) : v)).filter((v): v is string => !!v);
      }
      case 'all': {
        const contacts = await prisma.contact.findMany({
          where: { profileId: broadcast.profileId },
          select: { phone: true },
        });
        return contacts.map(c => c.phone).filter(Boolean);
      }
      default:
        return [];
    }
  }

  // Execute a broadcast from its persisted cursor. Resumable and crash-safe: all
  // execution state (recipient snapshot, cursor, running counters) lives in the DB,
  // so a fresh call after start(), resume(), or restart continues from where it left
  // off. Pacing (per-message randomized delay + batch pause) and the send path
  // (messagesService → send-gate) are unchanged, preserving anti-ban governance.
  private async runExecution(broadcastId: string, run?: number) {
    const broadcast = await prisma.broadcast.findUnique({ where: { id: broadcastId }, include: { profile: { select: ORG_TIME_ZONE } } });
    if (!broadcast || broadcast.status !== 'running') {
      this.logger.log(`Broadcast ${broadcastId}: Nothing to execute (status: ${broadcast?.status})`);
      return;
    }

    const profileId = broadcast.profileId;
    const message = broadcast.message as any;
    const settings = (broadcast.settings as any) || {};
    // A bulk batch's messages, one for each recipient, its text as it is sent. A broadcast sends its one message to all.
    const items: any[] | undefined = broadcast.bulkBatch ? message.messages : undefined;

    // Normally prepareAndLaunch writes the recipient snapshot before launching. A
    // 'running' broadcast with no snapshot was either claimed but killed before the
    // snapshot write (the crash window between the atomic claim and prepareAndLaunch)
    // or is a legacy pre-durable broadcast. Recover it safely instead of silently
    // completing it with zero sends.
    let phones: string[];
    if (Array.isArray(broadcast.resolvedRecipients)) {
      phones = broadcast.resolvedRecipients as string[];
    } else {
      const alreadySent = ((broadcast.stats as any)?.sent as number) || 0;
      if (alreadySent > 0) {
        // Some recipients were already contacted but there is no snapshot to resume
        // from. Re-sending from scratch would duplicate them, so fail for manual review
        // rather than risk a ban.
        this.logger.error(
          `Broadcast ${broadcastId}: 'running' with no recipient snapshot but ${alreadySent} already sent — marking failed (manual review) to avoid double-send`,
        );
        await prisma.broadcast.update({
          where: { id: broadcastId },
          data: { status: 'failed', completedAt: new Date() },
        });
        return;
      }
      // Nothing sent yet — safe to resolve fresh, snapshot, and run from the start.
      const resolved = await this.resolveRecipients(broadcast);
      if (resolved.length === 0) {
        await prisma.broadcast.update({
          where: { id: broadcastId },
          data: { status: 'failed', completedAt: new Date() },
        });
        this.logger.warn(`Broadcast ${broadcastId}: recovered with no recipients — marked failed`);
        return;
      }
      await prisma.broadcast.update({
        where: { id: broadcastId },
        data: { resolvedRecipients: resolved, cursor: 0 },
      });
      phones = resolved;
    }

    const delayMin = settings?.delayMin || 3000;
    const delayMax = settings?.delayMax || 10000;
    const batchSize = items ? 0 : settings?.batchSize || 50;
    const retryFailed = settings?.retryFailed ?? true;
    const retryAttempts = settings?.retryAttempts || 3;

    // Resume from persisted cursor; seed counters from persisted stats so a resumed
    // or recovered run keeps counting rather than resetting to zero.
    const cursor = broadcast.cursor || 0;
    const persistedStats = (broadcast.stats as any) || {};
    let sentCount = persistedStats.sent || 0;
    let failedCount = persistedStats.failed || 0;

    this.logger.log(
      `Broadcast ${broadcastId}: Executing from index ${cursor}/${phones.length} recipients`,
    );

    for (let i = cursor; i < phones.length; i++) {
      // Exit immediately if a newer run has superseded this loop (e.g. pause→resume
      // spawned a fresh loop while this one was parked in delay()). Prevents two live
      // loops from both sending the remaining tail.
      if (this.activeRun.get(broadcastId) !== run) {
        this.logger.log(`Broadcast ${broadcastId}: superseded by a newer run — stopping stale loop`);
        return;
      }

      // Check if broadcast was paused or cancelled between messages.
      const current = await prisma.broadcast.findUnique({
        where: { id: broadcastId },
        select: { status: true },
      });
      if (!current || current.status !== 'running') {
        this.logger.log(`Broadcast ${broadcastId}: Stopped (status: ${current?.status})`);
        return;
      }

      // Advance the cursor BEFORE sending. If we crash during the send, recovery
      // resumes at i+1 and this recipient is skipped rather than re-sent — we
      // prefer a missed message over a duplicate (spam/ban risk). It moves only from
      // i, and only while the broadcast runs: of two loops on one broadcast (two API
      // servers that both resumed it at start, or a loop a pause and resume left
      // behind), only one claims each recipient, and the other stops.
      const advanced = await prisma.broadcast.updateMany({
        where: { id: broadcastId, status: 'running', cursor: i },
        data: { cursor: i + 1 },
      });
      if (advanced.count !== 1) {
        this.logger.log(`Broadcast ${broadcastId}: recipient ${i} taken by another run, or no longer running — stopping this loop`);
        return;
      }

      const phone = phones[i];
      const item = items ? items[i] : message;
      let success = false;
      let attempts = 0;
      let messageId: string | undefined; // the Message row the send made
      let failure: SendFailure | undefined;
      let heldUntil: Date | undefined; // when the send gate, refusing it, opens again

      while (!success && attempts < (retryFailed ? retryAttempts : 1)) {
        attempts++;
        try {
          // The text for this recipient, its {{name}} and {{phone}} filled in
          const messageText = items ? item.text ?? '' : await this.textFor(message, profileId, phone);

          // Send based on message type
          let result: Awaited<ReturnType<MessagesService['sendText']>>;
          switch (item.type) {
            case 'image':
              result = await this.messagesService.sendImage({
                profileId,
                to: phone,
                url: item.url,
                caption: messageText || undefined,
                mimetype: item.mimetype,
              });
              break;
            case 'video':
              result = await this.messagesService.sendVideo({
                profileId,
                to: phone,
                url: item.url,
                caption: messageText || undefined,
                mimetype: item.mimetype,
              });
              break;
            case 'audio':
              result = await this.messagesService.sendAudio({
                profileId,
                to: phone,
                url: item.url,
                mimetype: item.mimetype,
              });
              break;
            case 'document':
              result = await this.messagesService.sendDocument({
                profileId,
                to: phone,
                url: item.url,
                filename: item.filename,
                caption: messageText || undefined,
                mimetype: item.mimetype,
              });
              break;
            default:
              // Text message
              result = await this.messagesService.sendText({
                profileId,
                to: phone,
                text: messageText,
              });
          }

          // An engine failure (client not ready, a rejected recipient) comes back as a
          // returned { success: false, status: 'failed', error }, not a throw. Count it
          // as a failed attempt so the retry policy below applies to it too.
          messageId = result?.messageId ?? messageId;
          if (result?.success === false || result?.status === 'failed') {
            throw new Error(result.error || 'Send failed');
          }

          sentCount++;
          success = true;
          this.logger.debug(`Broadcast ${broadcastId}: Sent ${sentCount}/${phones.length} to ${phone}`);
        } catch (error: any) {
          failure = failureOf(error);
          this.logger.warn(`Broadcast ${broadcastId}: Failed to send to ${phone} (attempt ${attempts}): ${error.message}`);
          // Held back by the send gate: every recipient after this one would be refused too. The broadcast pauses below,
          // rather than try again now.
          if (!items && STOPS_A_BATCH.has(failure.code)) {
            heldUntil = gateOpensAt(error, timeZoneOf(broadcast.profile));
            break;
          }
          // A send that timed out may still be delivered, so another attempt could send
          // it twice: it fails at once (at most once, like the cursor above).
          const timedOut = error instanceof HttpException && error.getStatus() === HttpStatus.GATEWAY_TIMEOUT;
          if (timedOut || attempts >= (retryFailed ? retryAttempts : 1)) {
            failedCount++;
            break;
          }
          // Wait before retry
          await this.delay(1000);
        }
      }

      if (heldUntil) {
        // Paused with this recipient still to send, neither sent nor failed: the scheduler goes on from it when the gate
        // opens again (BroadcastSchedulerCron). Only from this loop's own place while it runs: a pause or a cancel made
        // meanwhile stands, and the refusal counts as any failed send.
        const held = await prisma.broadcast.updateMany({
          where: { id: broadcastId, status: 'running', cursor: i + 1 },
          data: { status: 'paused', cursor: i, pauseReason: failure?.code, resumeAt: heldUntil },
        });
        if (held.count === 1) {
          if (this.activeRun.get(broadcastId) === run) this.activeRun.delete(broadcastId);
          this.logger.log(`Broadcast ${broadcastId}: paused at recipient ${i} (${failure?.code}) until ${heldUntil.toISOString()}`);
          return;
        }
        failedCount++;
      }

      // The counters and what became of this recipient, in one write. Delivered and read come from the messages'
      // receipts when the broadcast is read (withReceipts). It reads back only the id: the whole row holds the
      // recipient list, every number of it, and this runs once per recipient.
      await prisma.broadcast.update({
        where: { id: broadcastId },
        select: { id: true },
        data: {
          stats: {
            total: phones.length,
            pending: phones.length - sentCount - failedCount,
            sent: sentCount,
            delivered: 0,
            read: 0,
            failed: failedCount,
          },
          recipientResults: {
            create: { index: i, phone, status: success ? 'sent' : 'failed', messageId, failure: success || !failure ? undefined : { ...failure } },
          },
        },
      });

      // A bulk batch stops at a failed message when it asked to, and at a daily limit or the cold circuit of the send
      // gate, which every message after it would meet too. It ends failed, the messages it did not send cancelled; a
      // cancel made meanwhile stands.
      if (items && !success && (settings.stopOnError || STOPS_A_BATCH.has(failure?.code ?? ''))) {
        await prisma.broadcast.updateMany({
          where: { id: broadcastId, status: 'running' },
          data: { status: 'failed', completedAt: new Date() },
        });
        if (this.activeRun.get(broadcastId) === run) this.activeRun.delete(broadcastId);
        return;
      }

      // Delay between messages (randomized)
      if (i < phones.length - 1) {
        const delayMs = Math.floor(Math.random() * (delayMax - delayMin) + delayMin);
        this.logger.debug(`Broadcast ${broadcastId}: Waiting ${delayMs}ms before next message`);
        await this.delay(delayMs);
      }

      // Batch pause
      if (batchSize > 0 && (i + 1) % batchSize === 0 && i < phones.length - 1) {
        this.logger.log(`Broadcast ${broadcastId}: Batch of ${batchSize} complete, pausing 30s`);
        await this.delay(30000);
      }
    }

    // Mark as completed, unless a pause or a cancel came while the last message was sent: that one stands.
    await prisma.broadcast.updateMany({
      where: { id: broadcastId, status: 'running' },
      data: {
        status: 'completed',
        completedAt: new Date(),
        stats: {
          total: phones.length,
          pending: 0,
          sent: sentCount,
          delivered: 0,
          read: 0,
          failed: failedCount,
        },
      },
    });

    if (this.activeRun.get(broadcastId) === run) this.activeRun.delete(broadcastId);
    this.logger.log(`Broadcast ${broadcastId}: Completed. Sent: ${sentCount}, Failed: ${failedCount}`);
  }

  /**
   * The text of a broadcast's message for one recipient: its `text` (or the message, when it is a string), with
   * {{name}} and {{phone}} filled in as an automation reply's are: the contact's name, else its WhatsApp name, else the
   * number. Any other {{variable}} stays as it is. A media message with no text has no caption.
   */
  private async textFor(message: any, profileId: string, phone: string): Promise<string> {
    const text: string = typeof message === 'string' ? message : typeof message?.text === 'string' ? message.text : '';
    if (!text.includes('{{')) return text;
    const number = phone.split('@')[0];
    const contact = await prisma.contact.findFirst({ where: { profileId, phone: number }, select: { name: true, whatsappName: true } });
    const variables: Record<string, string> = {
      name: [contact?.name, contact?.whatsappName].find((n) => n && n !== number) ?? number,
      phone: number,
    };
    return text.replace(/\{\{(\w+)\}\}/g, (match, key: string) => variables[key] ?? match);
  }

  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // Pause broadcast
  async pause(id: string) {
    const broadcast = await this.findOne(id);
    
    if (broadcast.status !== 'running') {
      throw new BadRequestException('Can only pause running broadcasts');
    }

    return prisma.broadcast.update({
      where: { id },
      data: { status: 'paused' },
    });
  }

  // Resume broadcast
  async resume(id: string) {
    const broadcast = await this.findOne(id);

    if (broadcast.status !== 'paused') {
      throw new BadRequestException('Can only resume paused broadcasts');
    }

    const hasSnapshot = Array.isArray(broadcast.resolvedRecipients);
    if (!hasSnapshot && ((broadcast.stats as any)?.sent || 0) > 0) {
      // Legacy broadcast interrupted mid-send with no durable snapshot: we can't tell
      // which recipients were already contacted, so resuming would risk re-sending them.
      // Refuse rather than risk a ban — a new broadcast is the safe path.
      throw new BadRequestException(
        'This broadcast was interrupted before durable tracking and cannot be safely resumed; create a new broadcast for the remaining recipients',
      );
    }

    // Atomically claim paused → running so two concurrent resume requests (double-click,
    // client retry, or a manual start() delegating here) can't both launch a loop from
    // the same cursor and double-send the remaining recipients.
    const claimed = await this.claimForRunning(id, 'paused');
    if (!claimed) {
      throw new BadRequestException('Broadcast state changed; please retry');
    }

    if (hasSnapshot) {
      // Durable snapshot retained → execution continues from the exact recipient it
      // stopped on (no fragile slice, no cursor reset).
      this.launchExecution(id);
      return { success: true, message: 'Broadcast resumed' };
    }

    // Legacy paused broadcast that never sent anything → safe to resolve fresh, snapshot,
    // and run from the start.
    const recipientCount = await this.prepareAndLaunchOrRevert(id, broadcast, 'paused');
    if (recipientCount === null) {
      await prisma.broadcast.update({
        where: { id },
        data: { status: 'failed', completedAt: new Date() },
      });
      throw new BadRequestException('No recipients found for this broadcast');
    }
    return { success: true, message: 'Broadcast started', recipientCount };
  }

  // Cancel broadcast
  async cancel(id: string) {
    const broadcast = await this.findOne(id);
    
    if (['completed', 'failed'].includes(broadcast.status)) {
      throw new BadRequestException('Broadcast already completed or failed');
    }

    return prisma.broadcast.update({
      where: { id },
      data: { 
        status: 'failed',
        completedAt: new Date(),
      },
    });
  }

  // Get detailed stats
  async getStats(id: string) {
    const broadcast = await this.findOne(id);
    const stats = broadcast.stats as any;

    return {
      id: broadcast.id,
      name: broadcast.name,
      status: broadcast.status,
      scheduledAt: broadcast.scheduledAt,
      startedAt: broadcast.startedAt,
      completedAt: broadcast.completedAt,
      stats: {
        ...stats,
        successRate: stats.total > 0 
          ? Math.round((stats.delivered / stats.total) * 100) 
          : 0,
        progress: stats.total > 0 
          ? Math.round(((stats.sent + stats.failed) / stats.total) * 100) 
          : 0,
      },
      duration: broadcast.startedAt && broadcast.completedAt
        ? Math.round((broadcast.completedAt.getTime() - broadcast.startedAt.getTime()) / 1000)
        : null,
    };
  }

  /**
   * The recipients in the broadcast's order, each with its status: sent, delivered, read or failed once the loop tried
   * it; pending while it is still to come; unknown when none will come (the broadcast ended first, a restart cut its
   * send, or it ran before recipients were recorded). A broadcast not started lists the recipients it would send to now.
   */
  async getRecipients(id: string, options: { status?: string; limit?: number; offset?: number }) {
    const broadcast = await prisma.broadcast.findUnique({ where: { id } });
    if (!broadcast || broadcast.bulkBatch) throw new NotFoundException('Broadcast not found');
    const phones = Array.isArray(broadcast.resolvedRecipients)
      ? (broadcast.resolvedRecipients as string[])
      : await this.resolveRecipients(broadcast);
    const rows = await prisma.broadcastRecipient.findMany({ where: { broadcastId: id } });
    const ids = rows.flatMap((r) => (r.messageId ? [r.messageId] : []));
    const messages = ids.length
      ? await prisma.message.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, metadata: true } })
      : [];
    const messageOf = new Map(messages.map((m) => [m.id, m]));
    const rowAt = new Map(rows.map((r) => [r.index, r]));
    const ended = broadcast.status === 'completed' || broadcast.status === 'failed';

    const all = phones.map((phone, index) => {
      const row = rowAt.get(index);
      const message = row?.messageId ? messageOf.get(row.messageId) : undefined;
      const status = row
        ? (RECIPIENT_STATUS[message?.status ?? ''] ?? row.status)
        : ended || index < broadcast.cursor - 1 ? 'unknown' : 'pending';
      const failure = status === 'failed' ? (row?.failure ?? (message?.metadata as any)?.failure ?? null) : null;
      return { index, phone, status, messageId: row?.messageId ?? null, failure, attemptedAt: row?.createdAt ?? null };
    });
    const matching = options.status ? all.filter((r) => r.status === options.status) : all;
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 500);
    const offset = Math.max(Number(options.offset) || 0, 0);
    return { recipients: matching.slice(offset, offset + limit), total: matching.length, limit, offset };
  }

  // Calculate recipient count based on recipients config
  private async calculateRecipientCount(broadcast: any): Promise<number> {
    const recipients = broadcast.recipients as any;
    
    switch (recipients.type) {
      case 'tags':
        return prisma.contact.count({
          where: {
            profileId: broadcast.profileId,
            tags: { hasSome: recipients.value },
          },
        });
        
      case 'contacts':
        return recipients.value.length;
        
      case 'all':
        return prisma.contact.count({
          where: { profileId: broadcast.profileId },
        });
        
      default:
        return 0;
    }
  }
}
