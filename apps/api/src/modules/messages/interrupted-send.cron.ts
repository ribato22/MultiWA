// MultiWA Gateway - fails the sends a stopped server left pending
// apps/api/src/modules/messages/interrupted-send.cron.ts
//
// A send is stored pending, then sent. A server that stops in the middle of it leaves the message pending for good.
// When the engines run in the API (ENGINE_HOST=api), this fails such a message as SEND_INTERRUPTED when the API starts
// and each minute (engine-runtime's failInterruptedSends); the worker does it when it hosts the engines.

import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { REALTIME_EMITTER, type RealtimeEmitter } from '@multiwa/core';
import { failInterruptedSends } from '@multiwa/engine-runtime';
import { isWorkerEngine } from '../../common/engine-host';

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
    if (isWorkerEngine()) return; // the worker sends, and sweeps
    try {
      await failInterruptedSends({ events: this.events, realtime: this.realtime });
    } catch (e) {
      this.logger.error(`The sweep of interrupted sends failed: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }
}
