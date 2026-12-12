import { afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ prisma: { $queryRawUnsafe: vi.fn() } }));
vi.mock('@multiwa/database', () => db);
const redis = vi.hoisted(() => ({ connect: vi.fn(), ping: vi.fn(), info: vi.fn(), disconnect: vi.fn(), on: vi.fn() }));
vi.mock('ioredis', () => ({ default: vi.fn(() => redis) }));

import { postgresUp, redisCheck, redisMemory } from './dependency-checks';

const INFO = '# Memory\r\nused_memory:1048576\r\nused_memory_human:1.00M\r\nmaxmemory:536870912\r\nmaxmemory_policy:noeviction\r\n';

describe('dependency checks', () => {
  afterEach(() => {
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it("reads Redis's memory and its limit from INFO memory", () => {
    expect(redisMemory(INFO)).toEqual({ usedBytes: 1048576, maxBytes: 536870912 });
    expect(redisMemory('# Memory\r\nused_memory:5\r\n')).toBeUndefined();
  });

  it('takes PostgreSQL for down when SELECT 1 fails, or has no answer in 2 s', async () => {
    db.prisma.$queryRawUnsafe.mockResolvedValueOnce([{ '?column?': 1 }]);
    expect(await postgresUp()).toBe(true);

    db.prisma.$queryRawUnsafe.mockRejectedValueOnce(new Error('connection refused'));
    expect(await postgresUp()).toBe(false);

    vi.useFakeTimers();
    db.prisma.$queryRawUnsafe.mockReturnValueOnce(new Promise(() => {}));
    const hung = postgresUp();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await hung).toBe(false);
  });

  it('takes Redis for up on a PONG, reads its memory on request, and closes the connection every time', async () => {
    redis.connect.mockResolvedValue(undefined);
    redis.ping.mockResolvedValue('PONG');
    redis.info.mockResolvedValue(INFO);
    expect(await redisCheck(true)).toEqual({ up: true, memory: { usedBytes: 1048576, maxBytes: 536870912 } });
    expect(await redisCheck()).toEqual({ up: true, memory: undefined });

    redis.info.mockRejectedValueOnce(new Error('NOPERM'));
    expect(await redisCheck(true)).toEqual({ up: true }); // up, its memory unknown

    redis.connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await redisCheck(true)).toEqual({ up: false });
    expect(redis.disconnect).toHaveBeenCalledTimes(4);
  });
});
