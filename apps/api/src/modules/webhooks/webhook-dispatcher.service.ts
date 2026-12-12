// MultiWA Gateway - Webhook Dispatcher
// apps/api/src/modules/webhooks/webhook-dispatcher.service.ts
//
// Bridges the in-process app event bus to the durable BullMQ 'webhooks' queue.
// For every known app event carrying a profileId, it resolves the subscribed
// webhooks and enqueues one delivery job each. The worker (apps/worker) performs
// the actual HMAC-signed HTTP POST with retry/backoff. See
// architecture/webhook-durable-sop.md.

import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Queue } from 'bullmq';
import { AppEvents } from '@multiwa/core';
import { WebhookDispatch } from '@multiwa/engine-runtime';
import { isWorkerEngine } from '../../common/engine-host';

/** DI token for the BullMQ 'webhooks' producer queue. */
export const WEBHOOK_QUEUE = 'WEBHOOK_QUEUE';

/**
 * Events the API produces itself (agent actions on calls, recordings stored and deleted). With ENGINE_HOST=worker the
 * worker dispatches the engine's events, but these never reach the worker, so the API keeps dispatching them.
 */
export const API_ORIGINATED_EVENTS: ReadonlySet<string> = new Set<string>([AppEvents.CALL.UPDATED, AppEvents.CALL.RECORDING_READY, AppEvents.CALL.RECORDING_DELETED]);

/** @multiwa/engine-runtime's WebhookDispatch, on the API's event bus; the worker binds the same one to its own. */
@Injectable()
export class WebhookDispatcherService extends WebhookDispatch implements OnModuleInit {
  constructor(eventEmitter: EventEmitter2, @Inject(WEBHOOK_QUEUE) webhookQueue: Queue) {
    super(eventEmitter, webhookQueue);
  }

  onModuleInit(): void {
    // When ENGINE_HOST=worker the engine (and thus event production) lives in the
    // worker, which runs its own dispatcher. The API must not double-enqueue those,
    // but it still owns the events it produces itself.
    const workerHostsEngine = isWorkerEngine();
    this.subscribe(workerHostsEngine ? (event) => API_ORIGINATED_EVENTS.has(event) : undefined);
    this.logger.log(
      workerHostsEngine
        ? 'ENGINE_HOST=worker: API webhook dispatcher handles API-originated events only (the worker dispatches engine events)'
        : 'Webhook dispatcher subscribed to the application event bus',
    );
  }
}
