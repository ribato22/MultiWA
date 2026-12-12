// MultiWA Gateway API - Engine Manager Service
// apps/api/src/modules/profiles/engine-manager.service.ts
//
// Binds the shared engine lifecycle (EngineManager, @multiwa/engine-runtime) to the API's services. It runs the engines
// unless ENGINE_HOST=worker; the worker's EngineManagerService is the same manager bound to the worker's services.

import { Injectable, Inject, forwardRef } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { REALTIME_EMITTER, RealtimeEmitter } from '@multiwa/core';
import { EngineManager, type IncomingMessage, type NotificationType } from '@multiwa/engine-runtime';
import { RuleEngineService } from '../automation/rule-engine.service';
import { MessagesService } from '../messages/messages.service';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class EngineManagerService extends EngineManager {
  constructor(
    @Inject(REALTIME_EMITTER) realtime: RealtimeEmitter,
    @Inject(forwardRef(() => RuleEngineService))
    private readonly ruleEngineService: RuleEngineService,
    private readonly notificationsService: NotificationsService,
    eventEmitter: EventEmitter2,
    // The send-gated path: the auto-reject reply of a call goes out through it, never through engine.sendText.
    @Inject(forwardRef(() => MessagesService))
    private readonly messagesService: MessagesService,
  ) {
    super(realtime, eventEmitter, 'api');
    this.logger.log('EngineManagerService initialized');
  }

  protected processAutomation(message: IncomingMessage) {
    return this.ruleEngineService.processMessage(message);
  }

  protected sendGatedText(input: { profileId: string; to: string; text: string }) {
    return this.messagesService.sendText(input);
  }

  protected notifyOrg(orgId: string, type: NotificationType, title: string, body: string, metadata?: Record<string, any>) {
    return this.notificationsService.createForOrg(orgId, type, title, body, metadata);
  }
}
