// MultiWA Gateway API - Profiles Module
// apps/api/src/modules/profiles/profiles.module.ts

import { Module } from '@nestjs/common';
import { REALTIME_EMITTER } from '@multiwa/core';
import { ProfilesController } from './profiles.controller';
import { ProfilesService } from './profiles.service';
import { EngineManagerService } from './engine-manager.service';
import { EventsGateway } from '../events/events.gateway';
import { CallRecordingsModule } from '../calls/recordings/call-recordings.module';

@Module({
  // AutomationModule and MessagesModule import this one and hand EngineManagerService their work (useAutomation,
  // useGatedText), so it imports neither.
  imports: [CallRecordingsModule],
  controllers: [ProfilesController],
  providers: [
    ProfilesService,
    EngineManagerService,
    // In the API, the engine emits realtime events straight to Socket.IO.
    // EventsGateway (global) satisfies the RealtimeEmitter interface.
    { provide: REALTIME_EMITTER, useExisting: EventsGateway },
  ],
  exports: [ProfilesService, EngineManagerService],
})
export class ProfilesModule {}
