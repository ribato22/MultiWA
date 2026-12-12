// MultiWA Gateway - Rule Engine Service
// apps/api/src/modules/automation/rule-engine.service.ts
//
// The automation rules (packages/engine-runtime/src/rule-engine.ts), with the API's services. The worker binds the same
// rules to its own (apps/worker/src/engine/rule-engine.service.ts).

import { Injectable, Inject, forwardRef } from '@nestjs/common';
import { RuleEngine } from '@multiwa/engine-runtime';
import { MessagesService } from '../messages/messages.service';
import { AIService } from '../ai/ai.service';
import { EngineManagerService } from '../profiles/engine-manager.service';

@Injectable()
export class RuleEngineService extends RuleEngine {
  constructor(
    @Inject(forwardRef(() => MessagesService)) messagesService: MessagesService,
    aiService: AIService,
    @Inject(forwardRef(() => EngineManagerService)) engineManager: EngineManagerService,
  ) {
    super(messagesService, aiService, engineManager);
  }
}
