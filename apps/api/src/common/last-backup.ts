// MultiWA Gateway API - when the newest backup was finished
// apps/api/src/common/last-backup.ts
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionsDir } from '@multiwa/engine-runtime';

/**
 * When scripts/backup.sh finished its newest complete set, which it writes to the sessions directory as Unix seconds
 * (docs/19). Null before the first one, and for a file cut short: no time rather than a wrong one.
 */
export async function lastBackupAt(): Promise<Date | null> {
  const seconds = Number((await readFile(join(sessionsDir(), '.last-backup'), 'utf8').catch(() => '')).trim());
  return seconds > 0 ? new Date(seconds * 1000) : null;
}
