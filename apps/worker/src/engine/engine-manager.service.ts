// MultiWA Gateway Worker - Engine Manager Service
// apps/worker/src/engine/engine-manager.service.ts
//
// Binds the shared engine lifecycle (EngineManager, @multiwa/engine-runtime) to the worker's services. It runs the
// engines only with ENGINE_HOST=worker; the API's EngineManagerService is the same manager bound to the API's services.

import { Injectable, Inject, forwardRef } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { REALTIME_EMITTER, RealtimeEmitter } from '@multiwa/core';
import { EngineManager, type IncomingMessage, type NotificationType } from '@multiwa/engine-runtime';
import { WorkerRuleEngineService } from './rule-engine.service';
import { WorkerMessagesService } from './messages.service';
import { WorkerNotificationsService } from './notifications.service';

@Injectable()
export class EngineManagerService extends EngineManager {
  constructor(
    @Inject(REALTIME_EMITTER) realtime: RealtimeEmitter,
    eventEmitter: EventEmitter2,
    @Inject(forwardRef(() => WorkerRuleEngineService))
    private readonly ruleEngine: WorkerRuleEngineService,
    private readonly notificationsService: WorkerNotificationsService,
    // The send-gated path: the auto-reject reply of a call goes out through it, never through engine.sendText.
    // WorkerMessagesService injects this manager back (forwardRef on both sides: a real cycle).
    @Inject(forwardRef(() => WorkerMessagesService))
    private readonly messagesService: WorkerMessagesService,
  ) {
    super(realtime, eventEmitter, 'worker');
    this.logger.log('Worker EngineManagerService initialized');
  }

  protected processAutomation(message: IncomingMessage) {
    return this.ruleEngine.processMessage(message);
  }

  protected sendGatedText(input: { profileId: string; to: string; text: string }) {
    return this.messagesService.sendText(input);
  }

  protected notifyOrg(orgId: string, type: NotificationType, title: string, body: string, metadata?: Record<string, any>) {
    return this.notificationsService.createForOrg(orgId, type, title, body, metadata);
  }
}
