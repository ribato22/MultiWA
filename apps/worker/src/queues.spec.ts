// The queue gauge counted two queues nothing added a job to ('messages', 'automation'), and none of the queues that
// carry work. Every queue a Queue, Worker or QueueEvents names in the api or the worker is in QUEUES, and the reverse.
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { QUEUES } from './queues';

const APPS = path.join(__dirname, '..', '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|test)\.ts$/.test(entry.name) ? [full] : [];
  });
}

const named = new Set(
  ['api', 'worker'].flatMap((app) =>
    sources(path.join(APPS, app, 'src')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/new (?:Queue|Worker|QueueEvents)(?:<[^>]*>)?\(\s*'([\w-]+)'/g)].map((m) => m[1]),
    ),
  ),
);

describe('the queues the worker counts', () => {
  it('finds the queues the code names (otherwise this guard is vacuous)', () => {
    expect(named.size).toBeGreaterThanOrEqual(3);
  });

  it('are the queues the code names, no more and no fewer', () => {
    expect([...named].sort()).toEqual([...QUEUES].sort());
  });
});
