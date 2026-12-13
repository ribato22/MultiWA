// MultiWA Gateway - Worker webhook dispatcher
// apps/worker/src/engine/webhook-dispatcher.service.ts
//
// When ENGINE_HOST=worker the engine (and event production) live here, so the
// worker owns webhook dispatch: it subscribes to its local EventEmitter2 and
// enqueues a BullMQ 'webhooks' delivery job per matching webhook. The worker's
// WebhookProcessor performs the signed HTTP POST. The API dispatcher drops the
// engine's events in this mode (no double enqueue) but stays active for the events
// the API produces itself (API_ORIGINATED_EVENTS: call.updated from agent actions).
// The dispatch itself is engine-runtime's WebhookDispatch, which the API binds too.

import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Queue } from 'bullmq';
import { WebhookDispatch } from '@multiwa/engine-runtime';

/** DI token for the worker's BullMQ 'webhooks' producer queue. */
export const WORKER_WEBHOOK_QUEUE = 'WORKER_WEBHOOK_QUEUE';

/** @multiwa/engine-runtime's WebhookDispatch, on the worker's event bus: every event the engines emit here. */
@Injectable()
export class WorkerWebhookDispatcherService extends WebhookDispatch implements OnModuleInit {
  constructor(eventEmitter: EventEmitter2, @Inject(WORKER_WEBHOOK_QUEUE) webhookQueue: Queue) {
    super(eventEmitter, webhookQueue);
  }

  onModuleInit(): void {
    this.subscribe();
    this.logger.log('Worker webhook dispatcher subscribed to the engine event bus');
  }
}
