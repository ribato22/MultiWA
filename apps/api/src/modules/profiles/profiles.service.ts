// MultiWA Gateway API - Profiles Service
// apps/api/src/modules/profiles/profiles.service.ts

import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { rm } from 'fs/promises';
import { join } from 'path';
import { prisma } from '@multiwa/database';
import { sessionsDir } from '@multiwa/engine-runtime';
import { CreateProfileDto, UpdateProfileDto } from './dto';
import { EngineManagerService } from './engine-manager.service';
import { EngineCommandsService } from '../engine-commands/engine-commands.service';
import { isWorkerEngine } from '../../common/engine-host';
import { mergeProfileSettings, publicProfile } from './profile-settings';
import { CallRecordingsService } from '../calls/recordings/call-recordings.service';

/** The keys of the settings JSON a profile update sets (the call recording keys have routes of their own). */
const SETTINGS_KEYS = ['autoRejectCalls', 'autoRejectCallMessage', 'callReplyMessage', 'quietAlarmHours', 'quietAlarmNotify'] as const;

@Injectable()
export class ProfilesService {
  private readonly logger = new Logger(ProfilesService.name);

  constructor(
    private readonly engineManager: EngineManagerService,
    // Engine commands client — used to drive the worker-hosted engine when
    // ENGINE_HOST=worker; unused (idle) when ENGINE_HOST=api.
    private readonly engineCommands: EngineCommandsService,
    // A profile's recording rows go with it (the cascade): their files, and the announcement, are deleted first.
    private readonly recordings: CallRecordingsService,
  ) {}

  async findAll(organizationId: string, workspaceId?: string) {
    const workspaces = await prisma.workspace.findMany({
      where: { organizationId },
      select: { id: true },
    });

    // A workspaceId is only honoured inside the caller's organization; the route's TenantGuard
    // refuses a foreign one first, and this keeps every other caller of findAll safe as well.
    const own = workspaces.map((w) => w.id);
    const workspaceIds = workspaceId ? own.filter((id) => id === workspaceId) : own;

    const profiles = await prisma.profile.findMany({
      where: { workspaceId: { in: workspaceIds } },
      include: { 
        workspace: true,
        _count: { select: { messages: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Map fields for frontend compatibility
    return profiles.map(({ _count, ...profile }) => {
      let parsedSessionData = null;
      try {
        if (profile.sessionData) {
          parsedSessionData = typeof profile.sessionData === 'string' 
            ? JSON.parse(profile.sessionData) 
            : profile.sessionData;
        }
      } catch {}

      return publicProfile({
        ...profile,
        name: profile.displayName,
        phone: profile.phoneNumber,
        sessionData: parsedSessionData,
        messageCount: _count?.messages || 0,
      });
    });
  }

  async findOne(id: string) {
    const profile = await prisma.profile.findUnique({
      where: { id },
      include: { workspace: true },
    });

    if (!profile) {
      throw new NotFoundException('Profile not found');
    }

    return publicProfile(profile);
  }

  async create(dto: CreateProfileDto, user: any) {
    // Verify workspace belongs to user's organization
    const workspace = await prisma.workspace.findFirst({
      where: {
        id: dto.workspaceId,
        organizationId: user.organizationId,
      },
    });

    if (!workspace) {
      throw new BadRequestException('Workspace not found');
    }

    return publicProfile(await prisma.profile.create({
      data: {
        workspaceId: dto.workspaceId,
        displayName: dto.name,
        engine: dto.engine ?? 'whatsapp-web-js',
        webhookUrl: dto.webhookUrl,
        webhookSecret: dto.webhookSecret,
      },
    }));
  }

  async update(id: string, dto: UpdateProfileDto) {
    const existing = await this.findOne(id);

    // Build the update payload conditionally so a partial update never clobbers
    // existing columns with undefined/null.
    const data: Record<string, unknown> = {
      displayName: dto.name,
      webhookUrl: dto.webhookUrl,
      webhookSecret: dto.webhookSecret,
    };
    if (dto.messageDelayMs !== undefined) data.messageDelayMs = dto.messageDelayMs;
    if (dto.dailyMessageLimit !== undefined) data.dailyMessageLimit = dto.dailyMessageLimit;
    if (dto.messageDelayJitterMs !== undefined) data.messageDelayJitterMs = dto.messageDelayJitterMs;
    if (dto.warmupStartPerDay !== undefined) data.warmupStartPerDay = dto.warmupStartPerDay;
    if (dto.warmupRampDays !== undefined) data.warmupRampDays = dto.warmupRampDays;
    if (dto.serviceWindowHours !== undefined) data.serviceWindowHours = dto.serviceWindowHours;
    if (dto.coldDailyLimit !== undefined) data.coldDailyLimit = dto.coldDailyLimit;
    if (dto.warmupEnabled !== undefined) {
      data.warmupEnabled = dto.warmupEnabled;
      // Anchor the ramp at "today" each time warm-up is turned on (false -> true),
      // so the cap always starts fresh from warmupStartPerDay. Tweaking the numbers
      // while it is already on does not restart the ramp.
      const wasEnabled = (existing as any).warmupEnabled === true;
      if (dto.warmupEnabled && !wasEnabled) data.warmupStartedAt = new Date();
    }
    if (dto.engine !== undefined) data.engine = dto.engine;
    // Call and quiet-alarm config live in the settings JSON, which other routes write too (the call settings, the
    // announcement): only the keys given here are merged in, in one statement, so a key changed meanwhile is kept.
    // Merged first, so that the row the update returns carries them.
    const settings: Record<string, unknown> = {};
    for (const key of SETTINGS_KEYS) if (dto[key] !== undefined) settings[key] = dto[key];
    if (Object.keys(settings).length && !(await mergeProfileSettings(id, settings))) throw new NotFoundException('Profile not found');

    const updated = await prisma.profile.update({ where: { id }, data });

    // An engine change only takes effect on the next reconnect (we do not force a
    // disconnect here — that would risk corrupting a live session).
    if (dto.engine !== undefined && dto.engine !== (existing as any).engine) {
      return publicProfile({
        ...updated,
        warning:
          'Engine change will take effect on next reconnect. Clear the engine-specific session directory before reconnecting.',
      });
    }
    return publicProfile(updated);
  }

  async delete(id: string) {
    await this.remove(id);
    return { success: true };
  }

  /**
   * Deletes a profile, for both delete routes: its session stops first, then its recording files and the rows go,
   * and last its session files, which nothing else removes.
   */
  async remove(id: string) {
    await this.findOne(id);
    await this.disconnect(id).catch((error) =>
      this.logger.warn(`Could not stop the session of profile ${id}: ${String(error?.message ?? error).replace(/[\r\n]/g, '')}`),
    );
    await this.recordings.purgeProfile(id);
    const profile = await prisma.profile.delete({ where: { id } });
    // From the row, not the argument, as the engine managers do: only an id the database knew names a directory.
    await rm(join(sessionsDir(), profile.id), { recursive: true, force: true }).catch((error) =>
      this.logger.warn(`Could not remove the session files of profile ${profile.id}: ${String(error?.message ?? error).replace(/[\r\n]/g, '')}`),
    );
    return profile;
  }

  /**
   * Deletes, each as remove() does, the profiles of a workspace or an organization about to be deleted. Their cascade
   * only drops rows: it left the sessions running and their files on disk.
   */
  async removeAllOf(scope: { workspaceId: string } | { organizationId: string }) {
    const where =
      'workspaceId' in scope
        ? { OR: [{ workspaceId: scope.workspaceId }, { account: { workspaceId: scope.workspaceId } }] }
        : { OR: [{ workspace: { organizationId: scope.organizationId } }, { account: { workspace: { organizationId: scope.organizationId } } }] };
    const profiles = await prisma.profile.findMany({ where, select: { id: true } });
    for (const { id } of profiles) await this.remove(id);
  }

  async connect(id: string) {
    const profile = await this.findOne(id);

    if (profile.status === 'connected') {
      return { status: 'already_connected', phone: profile.phoneNumber };
    }

    // Initialize the engine (emits QR via WebSocket). When ENGINE_HOST=worker the
    // engine lives in the worker, so delegate over the engine-commands queue.
    const result = isWorkerEngine()
      ? await this.engineCommands.connectProfile(id)
      : await this.engineManager.connectProfile(id);

    return {
      status: result.status,
      message: result.message,
    };
  }

  async disconnect(id: string) {
    await this.findOne(id);

    const result = isWorkerEngine()
      ? await this.engineCommands.disconnectProfile(id)
      : await this.engineManager.disconnectProfile(id);

    return { status: result.status };
  }

  /** The QR to scan while the profile waits for one, as a PNG data URL, else null; and the profile's status. */
  async getQr(id: string) {
    const profile = await this.findOne(id);
    const qr = isWorkerEngine() ? await this.engineCommands.getQrImage(id) : await this.engineManager.getQrImage(id);
    return { qr, status: profile.status };
  }

  async getStatus(id: string) {
    const profile = await this.findOne(id);
    const engineStatus = isWorkerEngine()
      ? await this.engineCommands.getEngineStatus(id)
      : this.engineManager.getEngineStatus(id);
    
    return {
      id: profile.id,
      name: profile.displayName,
      status: profile.status,
      phone: profile.phoneNumber,
      lastConnectedAt: profile.lastConnectedAt,
      engineConnected: engineStatus.isConnected,
    };
  }
}

