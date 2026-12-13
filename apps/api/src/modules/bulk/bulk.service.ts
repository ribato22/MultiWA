// MultiWA Gateway - Bulk Messaging Service
// apps/api/src/modules/bulk/bulk.service.ts

import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { SendBulkDto, BulkBatchStatus, BulkMessageType, BulkMessageContent } from './dto';
import { MessagesService } from '../messages/messages.service';
import { randomUUID as uuidv4 } from 'node:crypto';

/** How long a finished batch's status is kept. */
export const FINISHED_BATCH_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class BulkService {
  private readonly logger = new Logger(BulkService.name);

  // ponytail: in memory, so a batch's status is lost on a restart and read only from the API process that runs it.
  // Redis when the API runs as more than one process.
  /** Each profile's batches by id. The caller may choose a batch's id, so two profiles may well use the same one. */
  private readonly batches = new Map<string, Map<string, BulkBatchStatus>>();

  constructor(
    // All sends route through MessagesService so the per-profile send gate
    // (delay + daily limit) and DB/message lifecycle apply to bulk too.
    private readonly messagesService: MessagesService,
  ) {}

  private batchesOf(profileId: string): Map<string, BulkBatchStatus> {
    let batches = this.batches.get(profileId);
    if (!batches) this.batches.set(profileId, (batches = new Map()));
    return batches;
  }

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

    const batchId = dto.batchId || `batch_${uuidv4().substring(0, 12)}`;
    const batches = this.batchesOf(dto.profileId);
    for (const [id, batch] of batches) {
      if (batch.completedAt && Date.now() - batch.completedAt.getTime() > FINISHED_BATCH_TTL_MS) batches.delete(id);
    }
    const running = batches.get(batchId);
    if (running && (running.status === 'queued' || running.status === 'processing')) {
      throw new ConflictException(`Batch ${batchId} is still running`);
    }
    const options = {
      delayBetweenMessages: dto.options?.delayBetweenMessages || 3000,
      randomizeDelay: dto.options?.randomizeDelay !== false,
      stopOnError: dto.options?.stopOnError || false,
    };

    // Calculate estimated completion time
    const totalDelay = dto.messages.length * options.delayBetweenMessages;
    const estimatedCompletionTime = new Date(Date.now() + totalDelay);

    // Initialize batch status
    const batchStatus: BulkBatchStatus = {
      batchId,
      status: 'queued',
      progress: {
        total: dto.messages.length,
        sent: 0,
        failed: 0,
        pending: dto.messages.length,
        cancelled: 0,
      },
      results: dto.messages.map((m) => ({
        chatId: m.chatId,
        status: 'pending' as const,
      })),
      estimatedCompletionTime,
    };

    batches.set(batchId, batchStatus);

    // Process messages in background. A throw left unhandled there would stop the process, and every WhatsApp client
    // in it.
    this.processBatch(batchStatus, dto.profileId, dto.messages, options).catch((error: Error) => {
      batchStatus.status = 'failed';
      batchStatus.completedAt = new Date();
      this.logger.error(`A bulk batch stopped: ${error.message}`);
    });

    return {
      batchId,
      status: 'processing',
      totalMessages: dto.messages.length,
      estimatedCompletionTime,
      statusUrl: `/api/v1/bulk/batch/${batchId}`,
    };
  }

  /**
   * Process batch messages asynchronously
   */
  private async processBatch(
    batch: BulkBatchStatus,
    profileId: string,
    messages: SendBulkDto['messages'],
    options: { delayBetweenMessages: number; randomizeDelay: boolean; stopOnError: boolean },
  ): Promise<void> {
    batch.status = 'processing';
    batch.startedAt = new Date();
    // Read afresh each time: cancelBatch changes it while this waits.
    const cancelled = () => batch.status === 'cancelled';
    const results = batch.results ?? [];
    // Message i's outcome, out of what it was counted as: pending, or cancelled by a cancel made while it was sent.
    const settle = (i: number, outcome: { status: 'sent' | 'failed'; messageId?: string; error?: { code: string; message: string } }) => {
      batch.progress[results[i].status === 'cancelled' ? 'cancelled' : 'pending']--;
      batch.progress[outcome.status]++;
      Object.assign(results[i], outcome);
    };

    for (let i = 0; i < messages.length; i++) {
      // Cancelled meanwhile: cancelBatch has marked the rest. The batch itself, not the one stored under its id now.
      if (cancelled()) return;

      const msg = messages[i];
      const processedContent = this.processContent(msg.content, msg.variables);

      try {
        const sendResult = await this.dispatchViaMessages(profileId, msg, processedContent);
        if (!sendResult.success) {
          throw new Error(sendResult.error || 'SEND_FAILED');
        }
        settle(i, { status: 'sent', messageId: sendResult.waMessageId || sendResult.messageId });
      } catch (error: any) {
        this.logger.error(`Bulk send error for ${msg.chatId}: ${error.message}`);

        // A daily-limit 429 from the send gate means every remaining message
        // would be rejected too — stop the batch like stopOnError.
        const dailyLimitHit = error instanceof HttpException && error.getStatus() === 429;
        // The gate's own code: the cold lane's limit or its circuit as well as the daily limit.
        const gateCode = dailyLimitHit ? (error.getResponse() as { error?: string }).error : undefined;
        settle(i, { status: 'failed', error: { code: dailyLimitHit ? gateCode ?? 'DAILY_LIMIT_REACHED' : 'SEND_FAILED', message: error.message } });

        if (options.stopOnError || dailyLimitHit) {
          // Mark remaining as cancelled
          for (const result of results.slice(i + 1)) {
            if (result.status !== 'pending') continue;
            result.status = 'cancelled';
            batch.progress.cancelled++;
            batch.progress.pending--;
          }
          if (!cancelled()) batch.status = 'failed';
          batch.completedAt ??= new Date();
          return;
        }
      }

      // Apply delay between messages (except for last message)
      if (i < messages.length - 1) {
        let delay = options.delayBetweenMessages;
        if (options.randomizeDelay) {
          delay += Math.random() * 2000; // Add random 0-2s
        }
        await this.sleep(delay);
      }
    }

    // A cancel made while the last message was sent keeps the batch cancelled.
    if (cancelled()) return;
    batch.status = 'completed';
    batch.completedAt = new Date();
  }

  /**
   * Route a single bulk message through MessagesService so the per-profile send
   * gate, DB message lifecycle, and webhook emits apply. Returns the service
   * result; throws HttpException (e.g. 429) which the caller handles.
   */
  private dispatchViaMessages(
    profileId: string,
    msg: SendBulkDto['messages'][number],
    content: BulkMessageContent,
  ): Promise<{ success: boolean; messageId?: string; waMessageId?: string; error?: string }> {
    const to = msg.chatId;
    switch (msg.type) {
      case BulkMessageType.TEXT:
        return this.messagesService.sendText({ profileId, to, text: content.text || '' });
      case BulkMessageType.IMAGE:
        return this.messagesService.sendImage({ profileId, to, url: content.url, caption: content.caption });
      case BulkMessageType.VIDEO:
        return this.messagesService.sendVideo({ profileId, to, url: content.url, caption: content.caption });
      case BulkMessageType.AUDIO:
        return this.messagesService.sendAudio({ profileId, to, url: content.url });
      case BulkMessageType.DOCUMENT:
        return this.messagesService.sendDocument({ profileId, to, url: content.url, filename: content.filename || 'document' });
      default:
        throw new Error(`Unknown message type: ${msg.type}`);
    }
  }

  /**
   * Get batch status
   */
  async getBatchStatus(batchId: string, profileId: string): Promise<BulkBatchStatus> {
    const batch = this.batches.get(profileId)?.get(batchId);
    if (!batch) {
      throw new NotFoundException(`Batch ${batchId} not found for this profile`);
    }
    return batch;
  }

  /**
   * Cancel a batch in progress
   */
  async cancelBatch(batchId: string, profileId: string): Promise<BulkBatchStatus> {
    const batch = await this.getBatchStatus(batchId, profileId);

    if (batch.status === 'completed' || batch.status === 'cancelled' || batch.status === 'failed') {
      throw new BadRequestException(`Batch ${batchId} is already ${batch.status}`);
    }

    // Mark as cancelled
    batch.status = 'cancelled';
    batch.completedAt = new Date();

    // Mark remaining pending as cancelled
    if (batch.results) {
      for (const result of batch.results) {
        if (result.status === 'pending') {
          result.status = 'cancelled';
          batch.progress.cancelled++;
          batch.progress.pending--;
        }
      }
    }

    return batch;
  }

  /**
   * List all batches for a profile
   */
  async listBatches(profileId: string): Promise<Omit<BulkBatchStatus, 'results'>[]> {
    return [...(this.batches.get(profileId)?.values() ?? [])].map(({ results: _results, ...summary }) => summary);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
