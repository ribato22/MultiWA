// One engine host per database. Two processes that run the WhatsApp engines connect the same sessions, and WhatsApp
// logs them out. The process that runs them holds a Postgres advisory lock, on a connection of its own, for as long as
// it runs them; Postgres frees it when that connection closes, a crash included. Another process starts no engine
// while it waits. See "One instance" in docs/16-deployment-docker.md.

import { Client } from 'pg';

/** The lock's name: its key is hashtext() of it, the same in every process on the database. */
export const ENGINE_HOST_LOCK_NAME = 'multiwa:engine-host';
/** A waiting process says so at its first try and about once a minute after (every 12th try, 5 s apart). */
const SAY_EVERY = 12;

interface Log {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** What the lock uses of a pg Client. */
export type LockClient = Pick<Client, 'connect' | 'query' | 'end' | 'on'>;

const newClient = (): LockClient =>
  new Client({
    connectionString: process.env.DATABASE_URL,
    application_name: 'multiwa-engine-host',
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
  });

export class EngineHostLock {
  private client?: LockClient;
  private stopped = false;
  /** Set while this process runs the engines without the lock, after its connection dropped. */
  private lost = false;
  private wake?: () => void;

  constructor(
    private readonly log: Log,
    private readonly connect: () => LockClient = newClient,
    private readonly retryMs = 5_000,
  ) {}

  /** One try: true when this process holds the lock. When it does not, it says why, if `say`. */
  async tryTake(say = true): Promise<boolean> {
    if (this.client) return true;
    const client = this.connect();
    client.on('error', () => undefined); // a connection that drops also ends: the 'end' below
    try {
      await client.connect();
      const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS held', [ENGINE_HOST_LOCK_NAME]);
      if (rows[0]?.held !== true || this.stopped) {
        await client.end().catch(() => undefined);
        if (say && !this.stopped) {
          this.log.warn(this.lost
            ? 'Another process holds the engine host lock that this one lost with its connection to Postgres. If it runs the WhatsApp engines too, two processes run the same sessions: stop one of them'
            : 'Another process runs the WhatsApp engines (it holds the engine host lock): this one starts none until it stops. Run one engine host only: see "One instance" in docs/16-deployment-docker.md');
        }
        return false;
      }
    } catch (error) {
      await client.end().catch(() => undefined);
      if (say) this.log.warn(`Could not take the engine host lock: ${String((error as Error)?.message ?? error).replace(/[\r\n]/g, '')}`);
      return false;
    }
    this.client = client;
    client.on('end', () => {
      if (this.client !== client) return; // release() ended it
      this.client = undefined;
      this.lost = true;
      this.log.error('The engine host lock went with its connection to Postgres: taking it again');
      // ponytail: the engines keep running while it is retaken, even if another process takes it first. Stopping them
      // could take a lone instance down for the old session of its own that Postgres has not closed yet. The log says
      // so; stop the engines here if two engine hosts ever become a supported set-up.
      void this.take().then((held) => held && this.log.log('This process holds the engine host lock again'));
    });
    this.lost = false;
    return true;
  }

  /** Tries until this process holds the lock: true then, false once release() stopped it. */
  async take(): Promise<boolean> {
    for (let tries = 1; ; tries++) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.retryMs);
        timer.unref?.();
        this.wake = () => { clearTimeout(timer); resolve(); };
      });
      if (this.stopped) return false;
      if (await this.tryTake(tries % SAY_EVERY === 0)) return true;
    }
  }

  /** Frees the lock and stops a take() that waits. Call it once the engines are stopped. */
  async release(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    const client = this.client;
    this.client = undefined;
    await client?.end().catch(() => undefined);
  }
}
