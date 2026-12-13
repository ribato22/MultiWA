// MultiWA Gateway - Worker rule engine
// apps/worker/src/engine/rule-engine.service.ts
//
// The automation rules (packages/engine-runtime/src/rule-engine.ts), with the worker's services, for a worker that
// hosts the engines (ENGINE_HOST=worker). The API binds the same rules to its own.

import { Injectable } from '@nestjs/common';
import { AIService, RuleEngine } from '@multiwa/engine-runtime';
import { WorkerMessagesService } from './messages.service';
import { EngineManagerService } from './engine-manager.service';

@Injectable()
export class WorkerRuleEngineService extends RuleEngine {
  constructor(
    messagesService: WorkerMessagesService,
    aiService: AIService,
    engineManager: EngineManagerService,
  ) {
    super(messagesService, aiService, engineManager);
  }
}
