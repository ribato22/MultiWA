import { beforeEach, describe, expect, it, vi } from 'vitest';

const checks = vi.hoisted(() => ({ postgresUp: vi.fn(), redisCheck: vi.fn() }));
vi.mock('../dependency-checks', () => checks);

import { DependencyMetrics } from './dependency-metrics';
import { MetricsService } from './metrics.service';

/** The value of `metric` for the series whose labels include `label`, from the /metrics text; undefined without one. */
const valueOf = (out: string, metric: string, label = '') => {
  const m = out.match(new RegExp(`^${metric}\\{[^}]*${label}[^}]*\\} (\\S+)$`, 'm'));
  return m ? Number(m[1]) : undefined;
};

async function scrape() {
  const metrics = new MetricsService();
  new DependencyMetrics(metrics);
  return { metrics, out: await metrics.metrics() };
}

describe('DependencyMetrics', () => {
  beforeEach(() => vi.resetAllMocks());

  it('reports that PostgreSQL and Redis answer, and Redis memory, with one check per scrape', async () => {
    checks.postgresUp.mockResolvedValue(true);
    checks.redisCheck.mockResolvedValue({ up: true, memory: { usedBytes: 1000, maxBytes: 4000 } });
    const { metrics, out } = await scrape();

    expect(valueOf(out, 'multiwa_dependency_up', 'dependency="postgres"')).toBe(1);
    expect(valueOf(out, 'multiwa_dependency_up', 'dependency="redis"')).toBe(1);
    expect(valueOf(out, 'multiwa_redis_memory_bytes', 'kind="used"')).toBe(1000);
    expect(valueOf(out, 'multiwa_redis_memory_bytes', 'kind="max"')).toBe(4000);
    expect(checks.postgresUp).toHaveBeenCalledTimes(1);
    expect(checks.redisCheck).toHaveBeenCalledTimes(1);
    expect(checks.redisCheck).toHaveBeenCalledWith(true);

    await metrics.metrics();
    expect(checks.redisCheck).toHaveBeenCalledTimes(2); // checked again at the next scrape
  });

  it('reports a dependency that does not answer as 0, and no Redis memory then', async () => {
    checks.postgresUp.mockResolvedValue(false);
    checks.redisCheck.mockResolvedValue({ up: false });
    const { out } = await scrape();

    expect(valueOf(out, 'multiwa_dependency_up', 'dependency="postgres"')).toBe(0);
    expect(valueOf(out, 'multiwa_dependency_up', 'dependency="redis"')).toBe(0);
    expect(out).not.toContain('multiwa_redis_memory_bytes{');
  });
});
