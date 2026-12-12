// MultiWA Gateway - Worker rule engine
// apps/worker/src/engine/rule-engine.service.ts
//
// The automation rules (packages/engine-runtime/src/rule-engine.ts), with the worker's services, for a worker that
// hosts the engines (ENGINE_HOST=worker). The API binds the same rules to its own.

import { Injectable, Inject, forwardRef } from '@nestjs/common';
import { RuleEngine } from '@multiwa/engine-runtime';
import { WorkerMessagesService } from './messages.service';
import { AIService } from './ai.service';
import { EngineManagerService } from './engine-manager.service';

@Injectable()
export class WorkerRuleEngineService extends RuleEngine {
  constructor(
    @Inject(forwardRef(() => WorkerMessagesService)) messagesService: WorkerMessagesService,
    aiService: AIService,
    @Inject(forwardRef(() => EngineManagerService)) engineManager: EngineManagerService,
  ) {
    super(messagesService, aiService, engineManager);
  }
}
