// The engine host lock against Postgres: one process holds it, another takes it once the first frees it, and a holder
// whose connection Postgres closes takes it again. (The send-path, queues and roles suites boot the API with
// ENGINE_HOST=api, so each of them takes it at boot and frees it at close.)
import { afterAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@multiwa/database';
import { EngineHostLock } from '@multiwa/engine-runtime';

const newLog = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** The sessions that hold the lock: the lock's connections name themselves multiwa-engine-host. */
async function holders(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.granted AND s.application_name = 'multiwa-engine-host'`;
  return row.n;
}

describe('the engine host lock, against Postgres', () => {
  const aLog = newLog();
  const bLog = newLog();
  const a = new EngineHostLock(aLog, undefined, 50);
  const b = new EngineHostLock(bLog, undefined, 50);

  afterAll(async () => {
    await a.release();
    await b.release();
    expect(await holders()).toBe(0);
  });

  it('is held by one process: the other waits, and takes it once the first frees it', async () => {
    expect(await holders()).toBe(0); // the suites before this one freed theirs
    expect(await a.tryTake()).toBe(true);
    expect(await b.tryTake()).toBe(false);
    expect(bLog.warn).toHaveBeenCalledWith(expect.stringContaining('Another process runs the WhatsApp engines'));
    expect(await holders()).toBe(1);

    const waiting = b.take();
    await a.release();
    expect(await waiting).toBe(true);
    expect(await holders()).toBe(1);
  });

  it('is taken again when Postgres closes the connection that held it', async () => {
    await prisma.$queryRaw`
      SELECT pg_terminate_backend(l.pid) FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid
      WHERE l.locktype = 'advisory' AND s.application_name = 'multiwa-engine-host'`;
    await vi.waitFor(() => expect(bLog.log).toHaveBeenCalledWith('This process holds the engine host lock again'), { timeout: 10_000 });
    expect(bLog.error).toHaveBeenCalledWith(expect.stringContaining('went with its connection to Postgres'));
    expect(await holders()).toBe(1);
  });
});
