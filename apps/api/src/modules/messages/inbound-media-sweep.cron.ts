// MultiWA Gateway - deletes the stored media of profiles that are gone
// apps/api/src/modules/messages/inbound-media-sweep.cron.ts
//
// A message or a chat deleted through the API deletes the media it kept (inbound-media-store.ts) at once. A profile
// deleted, or deleted with its workspace or organization, takes its messages with it in the database's cascade, which
// leaves their files behind: this deletes them, once a day.

import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { prisma } from '@multiwa/database';
import { inboundMediaStore } from '@multiwa/engine-runtime';

@Injectable()
export class InboundMediaSweepCron {
  private readonly logger = new Logger(InboundMediaSweepCron.name);

  // 04:30, clear of the backup and the prune of a server that runs them at 02:00 and 03:00.
  @Cron('30 4 * * *')
  async sweep(): Promise<void> {
    try {
      const store = await inboundMediaStore();
      const stored = store ? await store.profiles() : [];
      if (!store || !stored.length) return;
      const live = await prisma.profile.findMany({ where: { id: { in: stored } }, select: { id: true } });
      const kept = new Set(live.map((p) => p.id));
      const gone = stored.filter((id) => !kept.has(id));
      for (const id of gone) await store.removeProfile(id);
      if (gone.length) this.logger.log(`Deleted the stored media of ${gone.length} deleted profile(s)`);
    } catch (err) {
      this.logger.error(`Inbound media sweep failed: ${(err as Error).message}`);
    }
  }
}
