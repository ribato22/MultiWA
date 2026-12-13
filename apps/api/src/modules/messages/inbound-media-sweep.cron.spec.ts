// The daily sweep of the media of deleted profiles (inbound-media-sweep.cron.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: { profile: { findMany: vi.fn() } } }));

import { prisma } from '@multiwa/database';
import { LocalInboundMediaStore, resetInboundMediaStore } from '@multiwa/engine-runtime';
import { InboundMediaSweepCron } from './inbound-media-sweep.cron';

describe('InboundMediaSweepCron', () => {
  let profiles: ReturnType<typeof vi.spyOn>;
  let removeProfile: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetInboundMediaStore();
    vi.mocked(prisma.profile.findMany).mockReset();
    profiles = vi.spyOn(LocalInboundMediaStore.prototype, 'profiles');
    removeProfile = vi.spyOn(LocalInboundMediaStore.prototype, 'removeProfile').mockResolvedValue();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetInboundMediaStore();
  });

  it('deletes the media of the profiles that are gone, and keeps the others', async () => {
    profiles.mockResolvedValue(['p1', 'p2', 'p3']);
    vi.mocked(prisma.profile.findMany).mockResolvedValue([{ id: 'p2' }] as any);

    await new InboundMediaSweepCron().sweep();

    expect(prisma.profile.findMany).toHaveBeenCalledWith({ where: { id: { in: ['p1', 'p2', 'p3'] } }, select: { id: true } });
    expect(removeProfile.mock.calls).toEqual([['p1'], ['p3']]);
  });

  it('asks the database nothing when no profile has media, or there is no store', async () => {
    profiles.mockResolvedValue([]);
    await new InboundMediaSweepCron().sweep();

    resetInboundMediaStore();
    vi.stubEnv('STORAGE_TYPE', 's3'); // no endpoint, no keys: no store
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await new InboundMediaSweepCron().sweep();

    expect(profiles).toHaveBeenCalledTimes(1);
    expect(prisma.profile.findMany).not.toHaveBeenCalled();
  });

  it('logs a failure and throws nothing', async () => {
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    profiles.mockRejectedValue(new Error('EACCES'));

    await expect(new InboundMediaSweepCron().sweep()).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith('Inbound media sweep failed: EACCES');
    expect(removeProfile).not.toHaveBeenCalled();
  });
});
