// MultiWA Gateway - Scheduled Message Cron Job
// apps/api/src/modules/messages/scheduled-message.cron.ts

import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { prisma } from '@multiwa/database';
import { SEND_TIMEOUT_MS } from '@multiwa/engine-runtime';
import { MessagesService } from './messages.service';

/** A row still `sending` after this long was left by a server that stopped in the middle of its send. */
const STALE_SENDING_MS = Math.max(10 * 60_000, 2 * SEND_TIMEOUT_MS);

@Injectable()
export class ScheduledMessageCron {
  private readonly logger = new Logger(ScheduledMessageCron.name);

  constructor(
    @Inject(forwardRef(() => MessagesService))
    private readonly messagesService: MessagesService,
  ) {}

  /**
   * Runs every 30 seconds to check for scheduled messages that need to be sent.
   *
   * Each row is claimed (`pending` → `sending`) before it is sent, so it goes out once: a tick can outlast the 30
   * seconds, a server can run more than one API, and a cancel can come in between.
   */
  @Cron(CronExpression.EVERY_30_SECONDS)
  async processScheduledMessages() {
    try {
      const now = new Date();
      // Sending it again could send it twice, so a row a stopped server left `sending` fails, saying so.
      await prisma.scheduledMessage.updateMany({
        where: { status: 'sending', updatedAt: { lt: new Date(now.getTime() - STALE_SENDING_MS) } },
        data: { status: 'failed', error: 'The server stopped while sending it: it may or may not have gone out' },
      });
      const pendingMessages = await prisma.scheduledMessage.findMany({
        where: {
          status: 'pending',
          scheduledAt: { lte: now },
        },
        orderBy: { scheduledAt: 'asc' },
        take: 10, // Process in batches of 10
      });

      if (pendingMessages.length === 0) return;

      this.logger.log(`Processing ${pendingMessages.length} scheduled message(s)...`);

      for (const scheduled of pendingMessages) {
        const { count } = await prisma.scheduledMessage.updateMany({
          where: { id: scheduled.id, status: 'pending' },
          data: { status: 'sending' },
        });
        if (count === 0) continue; // another tick or server took it, or it was cancelled since it was read
        try {
          // Send the message using the appropriate method
          const content = scheduled.content as any;
          
          let result: Awaited<ReturnType<MessagesService['sendText']>>;
          switch (scheduled.type) {
            case 'text':
              result = await this.messagesService.sendText({
                profileId: scheduled.profileId,
                to: scheduled.to,
                text: content.text || content,
              });
              break;
            case 'image':
              result = await this.messagesService.sendImage({
                profileId: scheduled.profileId,
                to: scheduled.to,
                url: content.url,
                base64: content.base64,
                caption: content.caption,
                mimetype: content.mimetype,
              });
              break;
            case 'video':
              result = await this.messagesService.sendVideo({
                profileId: scheduled.profileId,
                to: scheduled.to,
                url: content.url,
                base64: content.base64,
                caption: content.caption,
                mimetype: content.mimetype,
              });
              break;
            case 'audio':
              result = await this.messagesService.sendAudio({
                profileId: scheduled.profileId,
                to: scheduled.to,
                url: content.url,
                base64: content.base64,
                mimetype: content.mimetype,
              });
              break;
            case 'document':
              result = await this.messagesService.sendDocument({
                profileId: scheduled.profileId,
                to: scheduled.to,
                url: content.url,
                base64: content.base64,
                filename: content.filename || 'document',
                caption: content.caption,
                mimetype: content.mimetype,
              });
              break;
            default:
              throw new Error(`Unsupported message type: ${scheduled.type}`);
          }

          // queueMessage answers an engine failure (client not ready, a rejected
          // recipient) with a returned { success: false, status: 'failed', error }
          // instead of throwing. Only a message that went out is marked sent: fail the
          // row with the reason, exactly like a thrown error below.
          if (result?.success === false || result?.status === 'failed') {
            throw new Error(result.error || 'Send failed');
          }

          // Mark as sent
          await prisma.scheduledMessage.update({
            where: { id: scheduled.id },
            data: { status: 'sent', sentAt: new Date() },
          });

          this.logger.log(`✓ Scheduled message ${scheduled.id} sent successfully`);
        } catch (error: any) {
          this.logger.error(`✗ Failed to send scheduled message ${scheduled.id}: ${error.message}`);
          
          // Mark as failed
          await prisma.scheduledMessage.update({
            where: { id: scheduled.id },
            data: { status: 'failed', error: error.message },
          });
        }
      }
    } catch (error: any) {
      this.logger.error(`Scheduled message cron error: ${error.message}`);
    }
  }
}
