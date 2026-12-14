// The queue gauge counted two queues nothing added a job to ('messages', 'automation'), and none of the queues that
// carry work; later it missed 'inbound', which a package opens. Every queue a Queue, Worker or QueueEvents names in the
// api, the worker or a package is in QUEUES, and the reverse.
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { QUEUES } from './queues';

const ROOT = path.join(__dirname, '..', '..', '..');
const PACKAGES = path.join(ROOT, 'packages');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|test)\.ts$/.test(entry.name) ? [full] : [];
  });
}

const named = new Set(
  [
    path.join(ROOT, 'apps', 'api', 'src'),
    path.join(ROOT, 'apps', 'worker', 'src'),
    ...readdirSync(PACKAGES).map((pkg) => path.join(PACKAGES, pkg, 'src')),
  ]
    .filter((dir) => existsSync(dir))
    .flatMap((dir) =>
      sources(dir).flatMap((file) =>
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
