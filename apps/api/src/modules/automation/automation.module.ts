// MultiWA Gateway - Automation Module
// apps/api/src/modules/automation/automation.module.ts

import { Module } from '@nestjs/common';
import { AutomationController } from './automation.controller';
import { AutomationService } from './automation.service';
import { RuleEngineService } from './rule-engine.service';
import { MessagesModule } from '../messages/messages.module';
import { ProfilesModule } from '../profiles/profiles.module';
import { EngineManagerService } from '../profiles/engine-manager.service';

@Module({
  imports: [MessagesModule, ProfilesModule],
  controllers: [AutomationController],
  providers: [AutomationService, RuleEngineService],
  exports: [AutomationService, RuleEngineService],
})
export class AutomationModule {
  // The engines run the automations of an inbound message. ProfilesModule sits below this module, so the rule engine
  // is handed to it here, before onModuleInit starts any engine.
  constructor(engines: EngineManagerService, rules: RuleEngineService) {
    engines.useAutomation((message) => rules.processMessage(message));
  }
}
