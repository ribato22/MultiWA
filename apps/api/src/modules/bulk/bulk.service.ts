// MultiWA Gateway - Bulk Messaging Service
// apps/api/src/modules/bulk/bulk.service.ts

import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { SendBulkDto, BulkBatchStatus, BulkMessageType, BulkMessageContent } from './dto';
import { BroadcastService } from '../broadcast/broadcast.service';
import { randomUUID as uuidv4 } from 'node:crypto';

/** How long a finished batch's status is kept. */
export const FINISHED_BATCH_TTL_MS = 24 * 60 * 60 * 1000;

/** A batch's status from its broadcast's: running is processing. */
const STATUS: Record<string, BulkBatchStatus['status']> = { completed: 'completed', failed: 'failed', cancelled: 'cancelled' };

type Progress = BulkBatchStatus['progress'];

/**
 * Bulk batches. A batch is stored as a broadcast of its own (Broadcast.bulkBatch, its batch id) and sent by the
 * broadcast's loop, one message after another through MessagesService and its send gate. So a restart does not lose
 * it: it goes on from the message after the last one it began, and no message is sent twice.
 */
@Injectable()
export class BulkService {
  constructor(private readonly broadcasts: BroadcastService) {}

  /**
   * Substitute variables in text using {variable} syntax
   */
  private substituteVariables(text: string, variables: Record<string, string>): string {
    if (!variables || !text) return text;

    let result = text;
    for (const [key, value] of Object.entries(variables)) {
      // The key as plain text: it is the caller's, and as a pattern it could run for very long. A function replacer, so
      // a `$&` in the value stays as it is.
      result = result.replaceAll(`{${key}}`, () => value);
    }
    return result;
  }

  /**
   * Process content with variable substitution
   */
  private processContent(content: BulkMessageContent, variables?: Record<string, string>): BulkMessageContent {
    const processed: BulkMessageContent = { ...content };

    if (content.text && variables) {
      processed.text = this.substituteVariables(content.text, variables);
    }
    if (content.caption && variables) {
      processed.caption = this.substituteVariables(content.caption, variables);
    }

    return processed;
  }

  /** A message as the broadcast loop sends it: its variables filled in, and a media message's caption as its text. */
  private itemOf(message: SendBulkDto['messages'][number]) {
    const content = this.processContent(message.content, message.variables);
    return {
      type: message.type,
      text: message.type === BulkMessageType.TEXT ? content.text : content.caption,
      url: content.url,
      filename: message.type === BulkMessageType.DOCUMENT ? content.filename || 'document' : undefined,
    };
  }

  /**
   * Send bulk messages with variable substitution
   */
  async sendBulk(dto: SendBulkDto): Promise<{
    batchId: string;
    status: string;
    totalMessages: number;
    estimatedCompletionTime: Date;
    statusUrl: string;
  }> {
    // The status the engine keeps in the database: with ENGINE_HOST=worker this API holds no engine to ask, and
    // MessagesService enqueues each send for the worker.
    const profile = await prisma.profile.findUnique({ where: { id: dto.profileId }, select: { status: true } });
    if (profile?.status !== 'connected') {
      throw new NotFoundException(`Profile ${dto.profileId} not found or not connected`);
    }

    const { profileId, messages } = dto;
    const batchId = dto.batchId || `batch_${uuidv4().substring(0, 12)}`;
    // A finished batch past its day goes, and a finished one of this id makes way for this one. One of this id still
    // running stays, and the create below meets it.
    await prisma.broadcast.deleteMany({
      where: {
        profileId,
        bulkBatch: { not: null },
        status: { not: 'running' },
        OR: [{ bulkBatch: batchId }, { completedAt: { lt: this.dayAgo() } }],
      },
    });

    const delay = dto.options?.delayBetweenMessages || 3000;
    const estimatedCompletionTime = new Date(Date.now() + messages.length * delay);
    let id: string;
    try {
      ({ id } = await prisma.broadcast.create({
        data: {
          profileId,
          bulkBatch: batchId,
          name: batchId,
          status: 'running',
          startedAt: new Date(),
          recipients: { type: 'bulk', value: [] },
          message: { messages: messages.map((m) => this.itemOf(m)) },
          resolvedRecipients: messages.map((m) => m.chatId),
          // The loop waits the delay between messages, plus up to 2 s when randomized, and tries each message once.
          settings: {
            delayMin: delay,
            delayMax: delay + (dto.options?.randomizeDelay !== false ? 2000 : 0),
            retryFailed: false,
            stopOnError: dto.options?.stopOnError ?? false,
            estimatedCompletionTime: estimatedCompletionTime.toISOString(),
          },
          stats: { total: messages.length, pending: messages.length, sent: 0, delivered: 0, read: 0, failed: 0 },
        },
        select: { id: true },
      }));
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw new ConflictException(`Batch ${batchId} is still running`);
      throw e;
    }
    this.broadcasts.launchExecution(id);

    return {
      batchId,
      status: 'processing',
      totalMessages: messages.length,
      estimatedCompletionTime,
      statusUrl: `/api/v1/bulk/batch/${batchId}`,
    };
  }

  private dayAgo(): Date {
    return new Date(Date.now() - FINISHED_BATCH_TTL_MS);
  }

  /** A batch without its results. */
  private summaryOf(
    batch: { bulkBatch: string | null; status: string; settings: unknown; startedAt: Date | null; completedAt: Date | null },
    progress: Progress,
  ): Omit<BulkBatchStatus, 'results'> {
    const { estimatedCompletionTime } = batch.settings as { estimatedCompletionTime: string };
    return {
      batchId: batch.bulkBatch as string,
      status: STATUS[batch.status] ?? 'processing',
      progress,
      startedAt: batch.startedAt ?? undefined,
      completedAt: batch.completedAt ?? undefined,
      estimatedCompletionTime: new Date(estimatedCompletionTime),
    };
  }

  /**
   * Get batch status. A message not sent is pending while the batch runs, and cancelled once it has ended. A message
   * sent has the WhatsApp id of its message, once it has one (a queued send's comes when it is sent).
   */
  async getBatchStatus(batchId: string, profileId: string): Promise<BulkBatchStatus> {
    const batch = await prisma.broadcast.findUnique({
      where: { profileId_bulkBatch: { profileId, bulkBatch: batchId } },
      include: { recipientResults: true },
    });
    if (!batch || (batch.completedAt && batch.completedAt < this.dayAgo())) {
      throw new NotFoundException(`Batch ${batchId} not found for this profile`);
    }

    const ended = batch.status !== 'running';
    const rowAt = new Map(batch.recipientResults.map((r) => [r.index, r]));
    const ids = batch.recipientResults.flatMap((r) => (r.messageId ? [r.messageId] : []));
    const messages = ids.length
      ? await prisma.message.findMany({ where: { id: { in: ids } }, select: { id: true, messageId: true } })
      : [];
    const waIdOf = new Map(messages.filter((m) => m.messageId && !m.messageId.startsWith('pending_')).map((m) => [m.id, m.messageId]));

    const results: NonNullable<BulkBatchStatus['results']> = (batch.resolvedRecipients as string[]).map((chatId, index) => {
      const row = rowAt.get(index);
      if (!row) return { chatId, status: ended ? 'cancelled' : 'pending' };
      const messageId = row.messageId ? waIdOf.get(row.messageId) ?? row.messageId : undefined;
      if (row.status === 'sent') return { chatId, status: 'sent', messageId };
      // The loop keeps why each message failed.
      const failure = row.failure as { code: string; reason: string };
      return { chatId, status: 'failed', messageId, error: { code: failure.code, message: failure.reason } };
    });
    const count = (status: string) => results.filter((r) => r.status === status).length;
    const progress = { total: results.length, sent: count('sent'), failed: count('failed'), pending: count('pending'), cancelled: count('cancelled') };
    return { ...this.summaryOf(batch, progress), results };
  }

  /**
   * Cancel a batch in progress. A message being sent as it is cancelled is sent, and counted once it is.
   */
  async cancelBatch(batchId: string, profileId: string): Promise<BulkBatchStatus> {
    const batch = await this.getBatchStatus(batchId, profileId);
    if (batch.status !== 'processing') {
      throw new BadRequestException(`Batch ${batchId} is already ${batch.status}`);
    }

    const { count } = await prisma.broadcast.updateMany({
      where: { profileId, bulkBatch: batchId, status: 'running' },
      data: { status: 'cancelled', completedAt: new Date() },
    });
    const now = await this.getBatchStatus(batchId, profileId);
    // It ended on its own meanwhile.
    if (count === 0) throw new BadRequestException(`Batch ${batchId} is already ${now.status}`);
    return now;
  }

  /**
   * List all batches for a profile
   */
  async listBatches(profileId: string): Promise<Omit<BulkBatchStatus, 'results'>[]> {
    const batches = await prisma.broadcast.findMany({
      where: { profileId, bulkBatch: { not: null }, OR: [{ completedAt: null }, { completedAt: { gte: this.dayAgo() } }] },
      select: { bulkBatch: true, status: true, settings: true, stats: true, startedAt: true, completedAt: true },
      orderBy: { createdAt: 'asc' },
    });
    return batches.map((batch) => {
      // The loop writes the counts with each message's result: the rest are pending, or cancelled once it has ended.
      const { total, sent, failed } = batch.stats as { total: number; sent: number; failed: number };
      const rest = total - sent - failed;
      const ended = batch.status !== 'running';
      return this.summaryOf(batch, { total, sent, failed, pending: ended ? 0 : rest, cancelled: ended ? rest : 0 });
    });
  }
}
