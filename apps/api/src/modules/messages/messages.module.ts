// apps/api/src/modules/messages/messages.module.ts
import { Module, OnModuleDestroy, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { REALTIME_EMITTER } from '@multiwa/core';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';
import { OtpService } from './otp.service';
import { ScheduledMessageCron } from './scheduled-message.cron';
import { QuietProfileCron } from './quiet-profile.cron';
import { BackupOverdueCron } from './backup-overdue.cron';
import { SendGateService } from '@multiwa/engine-runtime';
import { DailyResetCron } from './daily-reset.cron';
import { InboundMediaSweepCron } from './inbound-media-sweep.cron';
import { InterruptedSendCron } from './interrupted-send.cron';
import { IdempotencyKeyPruneCron } from './idempotency';
import { OutboundSendConsumer } from './outbound-send.consumer';
import { OUTBOUND_SEND_QUEUE } from './outbound-send';
import { ProfilesModule } from '../profiles/profiles.module';
import { EngineManagerService } from '../profiles/engine-manager.service';
import { EventsGateway } from '../events/events.gateway';

@Module({
  imports: [ProfilesModule],
  controllers: [MessagesController],
  providers: [
    MessagesService,
    OtpService,
    ScheduledMessageCron,
    QuietProfileCron,
    BackupOverdueCron,
    SendGateService,
    DailyResetCron,
    InboundMediaSweepCron,
    InterruptedSendCron,
    IdempotencyKeyPruneCron,
    OutboundSendConsumer,
    // A settled send goes live through Socket.IO; EventsGateway (global) is the API's RealtimeEmitter.
    { provide: REALTIME_EMITTER, useExisting: EventsGateway },
    {
      // Producer queue for the durable outbound-send path (consumed in-process by
      // OutboundSendConsumer). Raw bullmq so the format matches the consumer.
      provide: OUTBOUND_SEND_QUEUE,
      useFactory: (config: ConfigService) => {
        const url = config.get<string>('REDIS_URL') || 'redis://localhost:6379';
        return new Queue('outbound-send', {
          connection: new IORedis(url, { maxRetriesPerRequest: null }),
        });
      },
      inject: [ConfigService],
    },
  ],
  exports: [MessagesService, SendGateService],
})
export class MessagesModule implements OnModuleDestroy {
  constructor(
    @Inject(OUTBOUND_SEND_QUEUE) private readonly outboundQueue: Queue,
    engines: EngineManagerService,
    messages: MessagesService,
  ) {
    // The auto-reject reply of a call goes out through the send gate. ProfilesModule sits below this module, so the
    // send is handed to it here, before onModuleInit starts any engine.
    engines.useGatedText((input) => messages.sendText(input));
  }

  async onModuleDestroy(): Promise<void> {
    await this.outboundQueue.close();
  }
}
