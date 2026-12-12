import { beforeEach, describe, expect, it, vi } from 'vitest';

const findMany = vi.hoisted(() => vi.fn());
vi.mock('@multiwa/database', () => ({ prisma: { profile: { findMany } } }));

import { MetricsService } from './metrics.service';
import { ProfileMetrics } from './profile-metrics';

/** The value of `metric` for the series whose labels include `label`, from the /metrics text; undefined without one. */
const valueOf = (out: string, metric: string, label = '') => {
  const m = out.match(new RegExp(`^${metric}\\{[^}]*${label}[^}]*\\} (\\S+)$`, 'm'));
  return m ? Number(m[1]) : undefined;
};

describe('ProfileMetrics', () => {
  let metrics: MetricsService;

  beforeEach(() => {
    findMany.mockReset();
    metrics = new MetricsService();
    new ProfileMetrics(metrics);
  });

  it('reads the connected profiles from the database at each scrape, with one query', async () => {
    findMany.mockResolvedValue([
      { id: 'p1', status: 'connected' },
      { id: 'p2', status: 'disconnected' },
      { id: 'p3', status: 'connected' },
    ]);
    let out = await metrics.metrics();
    expect(valueOf(out, 'multiwa_connected_profiles')).toBe(2);
    expect(valueOf(out, 'multiwa_profile_connected', 'profile="p1"')).toBe(1);
    expect(valueOf(out, 'multiwa_profile_connected', 'profile="p2"')).toBe(0);
    expect(findMany).toHaveBeenCalledTimes(1);

    // p1 drops and p3 is deleted, with no event: the next scrape reads it.
    findMany.mockResolvedValue([
      { id: 'p1', status: 'connecting' },
      { id: 'p2', status: 'disconnected' },
    ]);
    out = await metrics.metrics();
    expect(valueOf(out, 'multiwa_connected_profiles')).toBe(0);
    expect(valueOf(out, 'multiwa_profile_connected', 'profile="p1"')).toBe(0);
    expect(valueOf(out, 'multiwa_profile_connected', 'profile="p3"')).toBeUndefined();
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('keeps the last values while the database does not answer', async () => {
    findMany.mockResolvedValueOnce([{ id: 'p1', status: 'connected' }]).mockRejectedValueOnce(new Error('db down'));
    await metrics.metrics();
    const out = await metrics.metrics();
    expect(valueOf(out, 'multiwa_connected_profiles')).toBe(1);
    expect(valueOf(out, 'multiwa_profile_connected', 'profile="p1"')).toBe(1);
  });
});
