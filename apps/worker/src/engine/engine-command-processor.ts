// MultiWA Gateway - Worker engine-command processor
// apps/worker/src/engine/engine-command-processor.ts
//
// Consumes the BullMQ 'engine-commands' queue (produced by the API's
// EngineCommandsService) and runs the operation against the worker-hosted engine.
// Result-bearing commands return a value the API awaits via QueueEvents.

import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { runGroupOp } from '@multiwa/engine-runtime';
import { EngineManagerService } from './engine-manager.service';

export class EngineCommandProcessor {
  private readonly logger = new Logger(EngineCommandProcessor.name);

  constructor(private readonly engineManager: EngineManagerService) {}

  async process(job: Job): Promise<any> {
    const { profileId } = job.data ?? {};
    switch (job.name) {
      case 'connect-profile':
        return this.engineManager.connectProfile(profileId);
      case 'disconnect-profile':
        return this.engineManager.disconnectProfile(profileId);
      case 'get-status':
        return this.engineManager.getEngineStatus(profileId);
      case 'get-qr':
        return this.engineManager.getQrImage(profileId);
      case 'contacts-sync':
        return this.requireEngine(profileId).getContacts();
      case 'presence-update':
        return this.requireEngine(profileId).sendPresenceUpdate(job.data.to, job.data.state);
      case 'mark-read':
        return this.requireEngine(profileId).markAsRead(job.data.chatId, job.data.messageIds);
      case 'delete-for-everyone':
        return this.requireEngine(profileId).deleteForEveryone(job.data.chatId, job.data.messageId);
      case 'group-op':
        return runGroupOp(this.requireEngine(profileId), job.data.op, job.data.params ?? {});
      // Call commands. Errors are handed on as thrown: only their message reaches the API (the job's
      // failedReason), which maps CALL_NOT_FOUND / CALL_NOT_RINGING / "not connected" to HTTP statuses.
      case 'reject-call':
        return this.engineManager.rejectCallByAgent(profileId, job.data.callId);
      case 'create-call-link':
        // null = the engine has no call-link API (Baileys 6.x); the API layer decides what that means.
        return this.requireEngine(profileId).createCallLink(job.data.type);
      default:
        throw new Error(`Unknown engine command: ${job.name}`);
    }
  }

  private requireEngine(profileId: string): any {
    const engine = this.engineManager.getEngine(profileId);
    if (!engine) {
      const err: any = new Error(`Profile ${profileId} not connected`);
      err.code = 'ENGINE_NOT_CONNECTED';
      throw err;
    }
    return engine;
  }
}
