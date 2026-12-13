// MultiWA Gateway - Rule Engine Service
// apps/api/src/modules/automation/rule-engine.service.ts
//
// The automation rules (packages/engine-runtime/src/rule-engine.ts), with the API's services. The worker binds the same
// rules to its own (apps/worker/src/engine/rule-engine.service.ts).

import { Injectable } from '@nestjs/common';
import { AIService, RuleEngine } from '@multiwa/engine-runtime';
import { MessagesService } from '../messages/messages.service';
import { EngineManagerService } from '../profiles/engine-manager.service';

@Injectable()
export class RuleEngineService extends RuleEngine {
  constructor(
    messagesService: MessagesService,
    aiService: AIService,
    engineManager: EngineManagerService,
  ) {
    super(messagesService, aiService, engineManager);
  }
}
