// MultiWA Gateway - Groups Service
// apps/api/src/modules/groups/groups.service.ts
//
// The group operations themselves are engine-runtime's runGroupOp: run here on the API's engine (ENGINE_HOST=api), or
// in the worker through the 'group-op' engine command (ENGINE_HOST=worker). Their failures get the same answers either
// way.

import { BadRequestException, GatewayTimeoutException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { prisma } from '@multiwa/database';
import { runGroupOp, type GroupOp, type GroupView } from '@multiwa/engine-runtime';
import {
  CreateGroupDto,
  UpdateGroupDto,
  AddParticipantsDto,
  RemoveParticipantsDto,
  PromoteParticipantsDto,
  DemoteParticipantsDto,
} from './dto';
import { EngineManagerService } from '../profiles/engine-manager.service';
import { EngineCommandsService } from '../engine-commands/engine-commands.service';
import { isWorkerEngine } from '../../common/engine-host';
import { InternalEvents } from '../../metrics/internal-events';

@Injectable()
export class GroupsService {
  private readonly logger = new Logger(GroupsService.name);

  constructor(
    private readonly engineManager: EngineManagerService,
    // Routes group operations to the worker-hosted engine when ENGINE_HOST=worker.
    private readonly engineCommands: EngineCommandsService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Report which source served a group list. `fallback` means the live engine call
   * failed, which is the early-warning signal that the engine's chat Store broke —
   * previously this degradation was silent (only a log line) and went unnoticed for
   * ~10 days. Never allowed to affect the response.
   */
  private reportGroupFetch(profileId: string, source: 'live' | 'fallback', count: number): void {
    try {
      this.eventEmitter.emit(InternalEvents.ENGINE_GROUP_FETCH, { profileId, source, count });
    } catch {
      /* telemetry must never break the group list */
    }
  }

  /**
   * Get all groups for a profile
   */
  async getAll(profileId: string): Promise<GroupView[]> {
    // Try the live engine first (freshest membership counts), but never let a flaky
    // engine call empty the group list: whatsapp-web.js getGroups can throw (e.g. a
    // WhatsApp Web build whose group Store isn't hooked) while send still works. Fall
    // back to the groups persisted from message history so the picker stays usable.
    try {
      const live = isWorkerEngine()
        ? await this.engineCommands.groupOp(profileId, 'getAll', {})
        : await this.getFromLiveEngine(profileId);
      if (Array.isArray(live) && live.length > 0) {
        this.reportGroupFetch(profileId, 'live', live.length);
        return live;
      }
    } catch (error: any) {
      this.logger.warn(`Live getGroups failed for ${profileId} (${error?.message}); using stored groups`);
    }
    const stored = await this.getGroupsFromDb(profileId);
    this.reportGroupFetch(profileId, 'fallback', stored.length);
    return stored;
  }

  private async getFromLiveEngine(profileId: string): Promise<GroupView[]> {
    const engine = this.engineManager.getEngine(profileId);
    if (!engine) {
      this.logger.warn(`Profile ${profileId} not connected; using stored groups`);
      return [];
    }
    return (await runGroupOp(engine, 'getAll', {})) as GroupView[];
  }

  /**
   * Fallback source: groups persisted from message history (conversations of type
   * "group"). Resilient to engine / WhatsApp-Web-version issues that break the live
   * getGroups call, so the group picker never silently empties.
   */
  private async getGroupsFromDb(profileId: string): Promise<GroupView[]> {
    const convs = await prisma.conversation.findMany({
      where: { profileId, OR: [{ type: 'group' }, { jid: { endsWith: '@g.us' } }] },
      orderBy: { updatedAt: 'desc' },
    });
    return convs.map((c) => ({
      id: c.jid,
      name: c.name || 'Group Chat',
      description: '',
      owner: '',
      createdAt: c.createdAt,
      participantsCount: 0,
    }));
  }

  async getById(profileId: string, groupId: string): Promise<GroupView> {
    const group = await this.run<GroupView | null>(profileId, 'getById', { groupId }, 'get group info');
    if (!group) throw new NotFoundException(`Group ${groupId} not found`);
    return group;
  }

  create(dto: CreateGroupDto): Promise<GroupView> {
    return this.run(dto.profileId, 'create', { name: dto.name, description: dto.description, participants: dto.participants }, 'create group');
  }

  /** Renames the group, sets its description, or both. */
  update(groupId: string, dto: UpdateGroupDto): Promise<{ success: boolean }> {
    return this.run(dto.profileId, 'update', { groupId, name: dto.name, description: dto.description }, 'update group');
  }

  addParticipants(groupId: string, dto: AddParticipantsDto): Promise<{ success: boolean; added: string[] }> {
    return this.run(dto.profileId, 'addParticipants', { groupId, participants: dto.participants }, 'add participants');
  }

  removeParticipants(groupId: string, dto: RemoveParticipantsDto): Promise<{ success: boolean; removed: string[] }> {
    return this.run(dto.profileId, 'removeParticipants', { groupId, participants: dto.participants }, 'remove participants');
  }

  promoteParticipants(groupId: string, dto: PromoteParticipantsDto): Promise<{ success: boolean }> {
    return this.run(dto.profileId, 'promoteParticipants', { groupId, participants: dto.participants }, 'promote participants');
  }

  demoteParticipants(groupId: string, dto: DemoteParticipantsDto): Promise<{ success: boolean }> {
    return this.run(dto.profileId, 'demoteParticipants', { groupId, participants: dto.participants }, 'demote participants');
  }

  leave(profileId: string, groupId: string): Promise<{ success: boolean }> {
    return this.run(profileId, 'leave', { groupId }, 'leave group');
  }

  getInviteLink(profileId: string, groupId: string): Promise<{ link: string }> {
    return this.run(profileId, 'getInviteLink', { groupId }, 'get invite link');
  }

  revokeInviteLink(profileId: string, groupId: string): Promise<{ link: string }> {
    return this.run(profileId, 'revokeInviteLink', { groupId }, 'revoke invite link');
  }

  /**
   * Runs a group operation on the profile's engine, here or in the worker. A profile with no engine: 404. WhatsApp not
   * answering in time: 504. Any other failure: 400 with its reason. Of a worker's error only the message gets here
   * (BullMQ's failedReason), so the answer goes by what it says.
   */
  private async run<T>(profileId: string, op: GroupOp, params: Record<string, unknown>, what: string): Promise<T> {
    try {
      if (isWorkerEngine()) return await this.engineCommands.groupOp(profileId, op, params);
      const engine = this.engineManager.getEngine(profileId);
      if (!engine) throw new NotFoundException(`Profile ${profileId} not found or not connected`);
      return (await runGroupOp(engine, op, params)) as T;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const reason = (error as Error)?.message ?? String(error);
      if (reason.includes('not connected')) throw new NotFoundException(`Profile ${profileId} not found or not connected`);
      this.logger.error(`Failed to ${what}: ${reason}`);
      if (reason.includes('timed out')) throw new GatewayTimeoutException(`Failed to ${what}: WhatsApp did not answer in time`);
      throw new BadRequestException(`Failed to ${what}: ${reason}`);
    }
  }
}
