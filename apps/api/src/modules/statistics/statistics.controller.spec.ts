// The statistics routes: the dashboard is of the signed-in user's organization, a range is the dates asked for or the
// last days up to now, and a date or a granularity that is not one is a 400. The tenant check of each profile is held
// by tenant-route-coverage.spec.ts.
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { HttpException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
vi.mock('./statistics.service', () => ({ StatisticsService: class {} }));

import { StatisticsController } from './statistics.controller';
import type { StatisticsService } from './statistics.service';

const NOW = new Date('2026-12-13T10:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpException) => [e.getStatus(), e.message]);

function setup() {
  const service = {
    getDashboard: vi.fn().mockResolvedValue('dashboard'),
    getMessageStats: vi.fn().mockResolvedValue('messages'),
    getMessageTrend: vi.fn().mockResolvedValue('trend'),
    getContactStats: vi.fn().mockResolvedValue('contacts'),
    getBroadcastStats: vi.fn().mockResolvedValue('broadcasts'),
    getAutomationStats: vi.fn().mockResolvedValue('automations'),
    getResponseTimeStats: vi.fn().mockResolvedValue('response-time'),
  };
  return { service, controller: new StatisticsController(service as unknown as StatisticsService) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('StatisticsController', () => {
  it("the dashboard is of the signed-in user's organization, or of the profile asked for", async () => {
    const { service, controller } = setup();
    expect(await controller.getDashboard({ user: { organizationId: 'org-1' } })).toBe('dashboard');
    expect(service.getDashboard).toHaveBeenLastCalledWith('org-1', undefined);
    await controller.getDashboard({ user: { organizationId: 'org-1' } }, 'p1');
    expect(service.getDashboard).toHaveBeenLastCalledWith('org-1', 'p1');
  });

  it('a range is the dates asked for, or the last 30 days (7 for response times) up to now', async () => {
    vi.useFakeTimers({ now: NOW });
    const { service, controller } = setup();
    await controller.getMessageStats('p1', '2026-12-01', '2026-12-02T12:00:00Z');
    expect(service.getMessageStats).toHaveBeenCalledWith('p1', { startDate: new Date('2026-12-01'), endDate: new Date('2026-12-02T12:00:00Z') });
    await controller.getMessageStats('p1');
    expect(service.getMessageStats).toHaveBeenLastCalledWith('p1', { startDate: new Date(NOW.getTime() - 30 * DAY), endDate: NOW });
    await controller.getMessageStats('p1', '', ''); // `?startDate=&endDate=`: as if not asked
    expect(service.getMessageStats).toHaveBeenLastCalledWith('p1', { startDate: new Date(NOW.getTime() - 30 * DAY), endDate: NOW });
    await controller.getResponseTimeStats('p1');
    expect(service.getResponseTimeStats).toHaveBeenCalledWith('p1', { startDate: new Date(NOW.getTime() - 7 * DAY), endDate: NOW });
    await controller.getMessageTrend('p1', 'week');
    expect(service.getMessageTrend).toHaveBeenCalledWith('p1', { startDate: new Date(NOW.getTime() - 30 * DAY), endDate: NOW }, 'week');
    await controller.getMessageTrend('p1');
    expect(service.getMessageTrend).toHaveBeenLastCalledWith('p1', expect.any(Object), 'day');
  });

  it('a date that is not one: 400, and nothing is read', async () => {
    const { service, controller } = setup();
    const notADate = 'startDate must be a date, such as 2026-12-01 or 2026-12-01T09:00:00Z';
    expect(await failure(controller.getMessageStats('p1', 'yesterday'))).toEqual([400, notADate]);
    expect(await failure(controller.getMessageTrend('p1', 'day', '2026-13-45'))).toEqual([400, notADate]);
    expect(await failure(controller.getResponseTimeStats('p1', undefined, 'soon'))).toEqual([400, notADate.replace('startDate', 'endDate')]);
    expect([service.getMessageStats, service.getMessageTrend, service.getResponseTimeStats].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it('a granularity other than hour, day or week: 400', async () => {
    const { service, controller } = setup();
    expect(await failure(controller.getMessageTrend('p1', 'month' as never))).toEqual([400, 'granularity must be hour, day or week']);
    expect(service.getMessageTrend).not.toHaveBeenCalled();
  });

  it.each([
    ['getContactStats', 'contacts'],
    ['getBroadcastStats', 'broadcasts'],
    ['getAutomationStats', 'automations'],
  ] as const)('%s is of the profile asked for', async (route, answer) => {
    const { service, controller } = setup();
    expect(await controller[route]('p1')).toBe(answer);
    expect(service[route]).toHaveBeenCalledWith('p1');
  });
});
