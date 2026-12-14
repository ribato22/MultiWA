// The engine host lock against a Postgres of one lock (test/engine-host-lock.e2e-spec.ts runs it against a real one).
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineHostLock, ENGINE_HOST_LOCK_NAME, type LockClient } from '@multiwa/engine-runtime';

let db: { holder?: FakeClient; down: boolean; gate?: Promise<void> };

class FakeClient extends EventEmitter {
  connect = vi.fn(async () => {
    await db.gate;
    if (db.down) throw new Error('connect ECONNREFUSED 127.0.0.1:5432\r\nforged line');
  });
  query = vi.fn(async (_sql: string, _params: unknown[]) => {
    db.holder ??= this;
    return { rows: [{ held: db.holder === this }] };
  });
  end = vi.fn(async () => {
    if (db.holder === this) db.holder = undefined;
    this.emit('end');
  });
  /** Postgres closed the connection, and freed the lock with it. */
  drop() {
    if (db.holder === this) db.holder = undefined;
    this.emit('end');
  }
}

const clients: FakeClient[] = [];
const connect = () => {
  const client = new FakeClient();
  clients.push(client);
  return client as unknown as LockClient;
};
const newLog = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });
const lock = (log = newLog()) => ({ log, lock: new EngineHostLock(log, connect, 1) });

beforeEach(() => {
  db = { down: false };
  clients.length = 0;
});

describe('EngineHostLock', () => {
  it('is held by one process: a second one says why it waits, and takes it once the first frees it', async () => {
    const a = lock();
    const b = lock();
    expect(await a.lock.tryTake()).toBe(true);
    expect(clients[0].query).toHaveBeenCalledWith('SELECT pg_try_advisory_lock(hashtext($1)) AS held', [ENGINE_HOST_LOCK_NAME]);
    expect(await a.lock.tryTake()).toBe(true); // already held: no second connection
    expect(clients).toHaveLength(1);

    expect(await b.lock.tryTake()).toBe(false);
    expect(b.log.warn).toHaveBeenCalledWith(expect.stringContaining('Another process runs the WhatsApp engines'));
    expect(clients[1].end).toHaveBeenCalled(); // a try that failed keeps no connection

    const waiting = b.lock.take();
    await a.lock.release();
    expect(await waiting).toBe(true);
    expect(db.holder).toBe(clients[clients.length - 1]);
    await b.lock.release();
    expect(db.holder).toBeUndefined();
  });

  it('is not taken while Postgres cannot be reached: it says why on one line, and takes it once Postgres answers', async () => {
    const a = lock();
    db.down = true;
    expect(await a.lock.tryTake()).toBe(false);
    expect(a.log.warn).toHaveBeenCalledWith('Could not take the engine host lock: connect ECONNREFUSED 127.0.0.1:5432forged line');
    const waiting = a.lock.take();
    await new Promise((resolve) => setTimeout(resolve, 5));
    db.down = false;
    expect(await waiting).toBe(true);
    await a.lock.release();
  });

  it('says once a minute, not at every try, that it still waits', async () => {
    const other = lock();
    await other.lock.tryTake();
    const a = lock();
    const waiting = a.lock.take();
    await vi.waitFor(() => expect(clients.length).toBeGreaterThanOrEqual(25));
    await a.lock.release();
    expect(await waiting).toBe(false);
    // 24 tries or more: the 12th and the 24th said so.
    expect(a.log.warn.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(a.log.warn.mock.calls.length).toBeLessThanOrEqual(Math.floor((clients.length - 1) / 12));
    await other.lock.release();
  });

  it('release() stops a take() that waits', async () => {
    const other = lock();
    await other.lock.tryTake();
    const a = lock();
    const waiting = a.lock.take();
    await a.lock.release();
    expect(await waiting).toBe(false);
    expect(db.holder).toBe(clients[0]);
  });

  it('a release() while the lock is being taken leaves it free', async () => {
    const a = lock();
    let open!: () => void;
    db.gate = new Promise((resolve) => (open = resolve));
    const trying = a.lock.tryTake();
    await a.lock.release();
    open();
    expect(await trying).toBe(false);
    expect(db.holder).toBeUndefined();
    expect(a.log.warn).not.toHaveBeenCalled();
  });

  it('takes it again when Postgres closes its connection', async () => {
    const a = lock();
    await a.lock.tryTake();
    clients[0].drop();
    expect(a.log.error).toHaveBeenCalledWith(expect.stringContaining('went with its connection to Postgres'));
    await vi.waitFor(() => expect(a.log.log).toHaveBeenCalledWith('This process holds the engine host lock again'));
    expect(db.holder).toBe(clients[clients.length - 1]);
    await a.lock.release();
    expect(db.holder).toBeUndefined();
  });

  it('says two processes may run the sessions when another took it first', async () => {
    const a = lock();
    await a.lock.tryTake();
    clients[0].drop();
    const b = lock();
    expect(await b.lock.tryTake()).toBe(true);
    await vi.waitFor(() => expect(a.log.warn).toHaveBeenCalledWith(expect.stringContaining('two processes run the same sessions')));
    await b.lock.release(); // the first one takes it back
    await vi.waitFor(() => expect(a.log.log).toHaveBeenCalledWith('This process holds the engine host lock again'));
    await a.lock.release();
  });

  it('does not take it again once released', async () => {
    const a = lock();
    await a.lock.tryTake();
    await a.lock.release();
    expect(clients[0].end).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(clients).toHaveLength(1);
    expect(a.log.error).not.toHaveBeenCalled();
  });
});
