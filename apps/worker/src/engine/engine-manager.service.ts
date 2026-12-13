// MultiWA Gateway Worker - Engine Manager Service
// apps/worker/src/engine/engine-manager.service.ts
//
// Binds the shared engine lifecycle (EngineManager, @multiwa/engine-runtime) to the worker's services. It runs the
// engines only with ENGINE_HOST=worker; the API's EngineManagerService is the same manager bound to the API's services.
// The rule engine and the send-gated path use this manager, so WorkerEngineModule hands them in (useAutomation,
// useGatedText) rather than this class injecting them back.

import { Injectable, Inject } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { REALTIME_EMITTER, RealtimeEmitter } from '@multiwa/core';
import { EngineManager, Notifier, type NotificationType } from '@multiwa/engine-runtime';

@Injectable()
export class EngineManagerService extends EngineManager {
  constructor(
    @Inject(REALTIME_EMITTER) realtime: RealtimeEmitter,
    eventEmitter: EventEmitter2,
    private readonly notificationsService: Notifier,
  ) {
    super(realtime, eventEmitter, 'worker');
    this.logger.log('Worker EngineManagerService initialized');
  }

  protected notifyOrg(orgId: string, type: NotificationType, title: string, body: string, metadata?: Record<string, any>) {
    return this.notificationsService.createForOrg(orgId, type, title, body, metadata);
  }
}
