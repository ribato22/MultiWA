// MultiWA Gateway - Worker: fails the sends a stopped worker left pending
// apps/worker/src/engine/interrupted-send.cron.ts
//
// A send is stored pending, then sent. A worker that stops in the middle of it (its automation reply, or a queued send
// it claimed) leaves the message pending for good. This worker hosts the engines (ENGINE_HOST=worker: the only case its
// engine module runs), so it fails such a message as SEND_INTERRUPTED when it starts and each minute, as the API does
// when the engines run there (apps/api/src/modules/messages/interrupted-send.cron.ts).

import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { REALTIME_EMITTER, type RealtimeEmitter } from '@multiwa/core';
import { failInterruptedSends } from '@multiwa/engine-runtime';

@Injectable()
export class InterruptedSendCron implements OnApplicationBootstrap {
  private readonly logger = new Logger(InterruptedSendCron.name);

  constructor(
    private readonly events: EventEmitter2,
    @Inject(REALTIME_EMITTER) private readonly realtime: RealtimeEmitter,
  ) {}

  // Not awaited: a first sweep with many rows to fail must not hold the start back.
  onApplicationBootstrap(): void {
    void this.sweep();
  }

  // The cron library calls the job with its onComplete as the first argument, so the sweep takes no clock.
  @Cron(CronExpression.EVERY_MINUTE)
  async sweep(): Promise<void> {
    try {
      await failInterruptedSends({ events: this.events, realtime: this.realtime });
    } catch (e) {
      this.logger.error(`The sweep of interrupted sends failed: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }
}
