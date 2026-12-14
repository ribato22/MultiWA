// The nightly prune of the bell notifications: the rows older than NOTIFICATION_RETENTION_DAYS go, a batch at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: { notification: { findMany: vi.fn(), deleteMany: vi.fn() } },
}));

import { prisma } from '@multiwa/database';
import { NotificationRetentionCron } from './notification-retention.cron';

const db = prisma as any;
const NOW = new Date('2026-12-12T03:30:00Z');
const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `n${from + i}` }));
const cutoffAsked = () => db.notification.findMany.mock.calls[0][0].where.createdAt.lt;

describe('NotificationRetentionCron', () => {
  let cron: NotificationRetentionCron;

  beforeEach(() => {
    cron = new NotificationRetentionCron();
    db.notification.findMany.mockReset().mockResolvedValue([]);
    db.notification.deleteMany.mockReset().mockImplementation(({ where }: any) => Promise.resolve({ count: where.id.in.length }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('deletes the rows older than 30 days by default, 5000 at a time', async () => {
    db.notification.findMany.mockResolvedValueOnce(rows(5000)).mockResolvedValueOnce(rows(1200, 5000));

    expect(await cron.run(NOW)).toBe(6200);
    expect(db.notification.findMany).toHaveBeenCalledTimes(2);
    expect(db.notification.findMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date('2026-11-12T03:30:00Z') } },
      select: { id: true },
      take: 5000,
    });
    expect(db.notification.deleteMany).toHaveBeenLastCalledWith({ where: { id: { in: rows(1200, 5000).map((r) => r.id) } } });
  });

  it('keeps NOTIFICATION_RETENTION_DAYS days', async () => {
    vi.stubEnv('NOTIFICATION_RETENTION_DAYS', '7');
    expect(await cron.run(NOW)).toBe(0);
    expect(cutoffAsked()).toEqual(new Date('2026-12-05T03:30:00Z'));
    expect(db.notification.deleteMany).not.toHaveBeenCalled();
  });

  it('keeps every row with 0', async () => {
    vi.stubEnv('NOTIFICATION_RETENTION_DAYS', '0');
    expect(await cron.run(NOW)).toBe(0);
    expect(db.notification.findMany).not.toHaveBeenCalled();
  });

  it('keeps 30 days, and says so, for a value that is not a whole number of days', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('NOTIFICATION_RETENTION_DAYS', '7.5');
    await cron.run(NOW);
    expect(cutoffAsked()).toEqual(new Date('2026-11-12T03:30:00Z'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('NOTIFICATION_RETENTION_DAYS'));
  });

  // The cron library calls the job with its onComplete as the first argument: a night's cutoff comes from the clock.
  it('prunes on the clock of the night, whatever argument the cron library passes', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    try {
      await (cron.nightly as (onComplete: unknown) => Promise<void>)(() => undefined);
      expect(cutoffAsked()).toEqual(new Date('2026-11-12T03:30:00Z'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a thrown value that is not an Error, on one line', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db.notification.findMany.mockRejectedValue('connection reset\r\nFAKE entry');
    await cron.nightly();
    expect(error).toHaveBeenCalledWith('The nightly prune of the notifications failed: connection resetFAKE entry');
  });

  it('logs a failed night instead of throwing it', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db.notification.findMany.mockRejectedValue(new Error('db down'));
    await expect(cron.nightly()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });
});
