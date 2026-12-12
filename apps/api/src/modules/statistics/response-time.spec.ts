// The response-time figures from the turns Postgres finds (test/statistics.e2e-spec.ts runs the SQL itself).
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: { $queryRaw: vi.fn() } }));

import { prisma } from '@multiwa/database';
import { StatisticsService } from './statistics.service';

const range = { startDate: new Date('2026-12-01T00:00:00Z'), endDate: new Date('2026-12-02T00:00:00Z') };
const stats = async (turns: Array<{ hour: number; seconds: number | null }>) => {
  vi.mocked(prisma.$queryRaw).mockResolvedValueOnce(turns as any);
  return new StatisticsService().getResponseTimeStats('p1', range);
};

describe('getResponseTimeStats', () => {
  it('the mean, the nearest-rank median and 95th percentile, and the mean of each hour', async () => {
    const seconds = [5, 10, 20, 40, 80, 160, 320, 640, 1280, 2560];
    const result = await stats([...seconds.map((s, i) => ({ hour: i % 2 ? 14 : 9, seconds: s })), { hour: 14, seconds: null }]);
    expect(result).toMatchObject({ averageResponseTime: 512, medianResponseTime: 80, percentile95: 2560, answered: 10, unanswered: 1 });
    expect(result.byHour[9]).toEqual({ hour: 9, avgResponseTime: Math.round((5 + 20 + 80 + 320 + 1280) / 5) });
    expect(result.byHour[14]).toEqual({ hour: 14, avgResponseTime: Math.round((10 + 40 + 160 + 640 + 2560) / 5) });
    expect(result.byHour[0]).toEqual({ hour: 0, avgResponseTime: null });
  });

  it('one answered turn is its own median and percentile', async () => {
    expect(await stats([{ hour: 3, seconds: 42.4 }])).toMatchObject({ averageResponseTime: 42, medianResponseTime: 42, percentile95: 42, answered: 1 });
  });

  it('no answered turn: no figures, and no made-up ones', async () => {
    const result = await stats([{ hour: 8, seconds: null }]);
    expect(result).toMatchObject({ averageResponseTime: null, medianResponseTime: null, percentile95: null, answered: 0, unanswered: 1 });
    expect(result.byHour.every((h) => h.avgResponseTime === null)).toBe(true);
  });
});
