// Whether the API reaches PostgreSQL and Redis: for GET /health/ready and the dependency metrics. Each check is bounded,
// so a dependency that hangs answers "down" instead of holding the probe or the scrape.
import IORedis from 'ioredis';
import { prisma } from '@multiwa/database';

const TIMEOUT_MS = 2000;

function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Redis's memory from `INFO memory`: what it uses, and its limit (0: none, Redis's own meaning). */
export function redisMemory(info: string): { usedBytes: number; maxBytes: number } | undefined {
  const field = (name: string) => Number(info.match(new RegExp(`^${name}:(\\d+)\\r?$`, 'm'))?.[1]);
  const usedBytes = field('used_memory');
  const maxBytes = field('maxmemory');
  return Number.isFinite(usedBytes) && Number.isFinite(maxBytes) ? { usedBytes, maxBytes } : undefined;
}

/** PostgreSQL answers `SELECT 1`. */
export async function postgresUp(): Promise<boolean> {
  try {
    await bounded(prisma.$queryRawUnsafe('SELECT 1'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Redis answers PING, on a connection of its own that is closed after, so a probe every few seconds leaks nothing.
 * With `memory`, also its memory, which a queue needs room in: at the limit with `noeviction` (the production compose
 * file), Redis refuses every write, so no job is added.
 */
export async function redisCheck(memory = false): Promise<{ up: boolean; memory?: { usedBytes: number; maxBytes: number } }> {
  const redis = new IORedis(process.env.REDIS_URL || 'redis://localhost:6379', {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: true,
    connectTimeout: 1500,
  });
  redis.on('error', () => {}); // the answer decides; a background error would only be logged
  try {
    await bounded(redis.connect());
    if ((await bounded(redis.ping())) !== 'PONG') return { up: false };
  } catch {
    redis.disconnect();
    return { up: false };
  }
  try {
    return { up: true, memory: memory ? redisMemory(await bounded(redis.info('memory'))) : undefined };
  } catch {
    return { up: true }; // up, its memory unknown
  } finally {
    redis.disconnect();
  }
}
