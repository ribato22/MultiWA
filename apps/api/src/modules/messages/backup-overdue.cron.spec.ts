// BackupOverdueCron: whoever runs the server hears that its backups stopped, once a day, and hears nothing otherwise.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    organization: { findFirst: vi.fn() },
    notification: { findFirst: vi.fn() },
    profile: { findMany: vi.fn() },
  },
}));

import { prisma } from '@multiwa/database';
import { BackupOverdueCron } from './backup-overdue.cron';

const db = prisma as any;
const LAST = Date.parse('2026-12-23T02:05:00Z'); // 09:05 WIB
const after = (hours: number) => new Date(LAST + hours * 3_600_000);

let dir: string;
let messages: { sendText: ReturnType<typeof vi.fn> };
let notifications: { createForOrg: ReturnType<typeof vi.fn> };
const start = () => new BackupOverdueCron(messages as any, notifications as any);
const backupAt = (ms: number) => writeFile(join(dir, '.last-backup'), `${ms / 1000}\n`);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'multiwa-backup-'));
  vi.stubEnv('SESSIONS_DIR', dir);
  db.organization.findFirst.mockReset().mockResolvedValue({ id: 'o1', timezone: 'Asia/Jakarta' });
  db.notification.findFirst.mockReset().mockResolvedValue(null);
  // The cron reads every profile's numbers; the alert then asks for the profiles that are connected.
  db.profile.findMany.mockReset().mockImplementation(async (q: any) => q.where.status ? [{ id: 'p2' }] : [
    { settings: { quietAlarmNotify: ['628111000111'] } },
    { settings: { quietAlarmNotify: ['+62 811-1000-111', '628222000222'] } },
    { settings: null },
  ]);
  messages = { sendText: vi.fn().mockResolvedValue({ success: true }) };
  notifications = { createForOrg: vi.fn().mockResolvedValue([{ id: 'n1' }]) };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('BackupOverdueCron', () => {
  it('says nothing on a server that never completed a backup, or while the newest one is 26 hours old at most', async () => {
    const cron = start();
    await cron.check(after(1000));
    await writeFile(join(dir, '.last-backup'), ''); // cut short
    await cron.check(after(1000));
    await backupAt(LAST);
    await cron.check(after(26));

    expect(notifications.createForOrg).not.toHaveBeenCalled();
    expect(messages.sendText).not.toHaveBeenCalled();
  });

  it("tells the owners and admins of the server's organization, and the alarm numbers of its profiles, each once", async () => {
    await backupAt(LAST);
    await start().check(after(27));

    const text =
      'MultiWA alert: the newest backup of this server finished at 23 Dec 09:05 (Asia/Jakarta), 1d 3h ago. ' +
      "Every backup since then failed or did not run: check the backup job's log on the server.";
    expect(db.organization.findFirst).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }));
    expect(notifications.createForOrg).toHaveBeenCalledExactlyOnceWith('o1', 'system', 'Backup overdue', text, { kind: 'backup_overdue' }, ['owner', 'admin']);
    expect(db.profile.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { workspace: { organizationId: 'o1' } } }));
    expect(messages.sendText.mock.calls.map(([m]) => m)).toEqual([
      { profileId: 'p2', to: '628111000111', text },
      { profileId: 'p2', to: '628222000222', text },
    ]);
  });

  it('repeats it once a day until a backup completes', async () => {
    await backupAt(LAST);
    const cron = start();
    for (const hours of [27, 27.25, 50.75, 51.25, 74]) await cron.check(after(hours));
    expect(notifications.createForOrg).toHaveBeenCalledTimes(2); // 27 and 51.25

    await backupAt(LAST + 75 * 3_600_000);
    await cron.check(after(76));
    expect(notifications.createForOrg).toHaveBeenCalledTimes(2);
  });

  it('does not repeat it after a restart: the bell it wrote remembers', async () => {
    await backupAt(LAST);
    db.notification.findFirst.mockResolvedValue({ createdAt: after(27) });
    const cron = start();
    await cron.check(after(28));
    await cron.check(after(28.25));

    expect(notifications.createForOrg).not.toHaveBeenCalled();
    expect(messages.sendText).not.toHaveBeenCalled();
    expect(db.notification.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { type: 'system', createdAt: { gt: after(4) }, metadata: { path: ['kind'], equals: 'backup_overdue' } },
      select: { createdAt: true },
    });
  });

  it('an alert about an older backup does not silence the next one', async () => {
    vi.stubEnv('BACKUP_ALERT_HOURS', '6');
    await backupAt(LAST);
    const cron = start();
    await cron.check(after(7));
    await backupAt(LAST + 8 * 3_600_000);
    await cron.check(after(15));

    expect(notifications.createForOrg).toHaveBeenCalledTimes(2);
    expect(db.notification.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ createdAt: { gt: after(8) } }) }));
  });

  it('is not sent every quarter of an hour when nobody can get the bell', async () => {
    notifications.createForOrg.mockResolvedValue([]);
    await backupAt(LAST);
    const cron = start();
    await cron.check(after(27));
    await cron.check(after(27.25));
    expect(messages.sendText).toHaveBeenCalledTimes(2); // one to each number
  });

  it('tries again at the next check when the database does not answer', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await backupAt(LAST);
    const cron = start();
    db.organization.findFirst.mockRejectedValueOnce(new Error('db\ndown'));
    await expect(cron.check(after(27))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('Overdue-backup check failed: dbdown');

    notifications.createForOrg.mockRejectedValueOnce(new Error('db down'));
    await cron.check(after(27.25));
    expect(messages.sendText).not.toHaveBeenCalled();

    await cron.check(after(27.5));
    expect(messages.sendText).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['0', 1000, false], // off
    ['170', 169, false], // a weekly backup
    ['170', 171, true],
    ['daily', 25, false], // not a number: the default, 26
    ['-1', 27, true],
  ])('BACKUP_ALERT_HOURS=%s, %i hours after the last backup: told %s', async (value, hours, told) => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('BACKUP_ALERT_HOURS', value);
    await backupAt(LAST);
    await start().check(after(hours));
    expect(notifications.createForOrg).toHaveBeenCalledTimes(told ? 1 : 0);
  });
});
