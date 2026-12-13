// MultiWA Gateway API - Engine Manager Service
// apps/api/src/modules/profiles/engine-manager.service.ts
//
// Binds the shared engine lifecycle (EngineManager, @multiwa/engine-runtime) to the API's services. It runs the engines
// unless ENGINE_HOST=worker; the worker's EngineManagerService is the same manager bound to the worker's services.
// The automations and the send-gated path belong to modules that import this one, so AutomationModule and
// MessagesModule hand them in from their constructors (useAutomation, useGatedText) and ProfilesModule imports neither.

import { Injectable, Inject } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { REALTIME_EMITTER, RealtimeEmitter } from '@multiwa/core';
import { EngineManager, type NotificationType } from '@multiwa/engine-runtime';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class EngineManagerService extends EngineManager {
  constructor(
    @Inject(REALTIME_EMITTER) realtime: RealtimeEmitter,
    private readonly notificationsService: NotificationsService,
    eventEmitter: EventEmitter2,
  ) {
    super(realtime, eventEmitter, 'api');
    this.logger.log('EngineManagerService initialized');
  }

  protected notifyOrg(orgId: string, type: NotificationType, title: string, body: string, metadata?: Record<string, any>) {
    return this.notificationsService.createForOrg(orgId, type, title, body, metadata);
  }
}
