// packages/engine-runtime/src/inbound-queue.ts
//
// A second chance for every incoming message. The engine's message is still saved at once, in the process that runs
// the engine; just before, a copy goes to the `inbound` BullMQ queue, due in 30 seconds. A saved message takes its
// copy out again. One that was not saved (the database refused it, or the process stopped first) is saved from the
// copy, with up to 10 tries over about 43 minutes. The unique (profileId, messageId) refuses a second save, so a copy
// that runs anyway changes nothing. See architecture/inbound-queue-sop.md.

import { Logger } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { EventEmitter } from 'events';
import { saveInboundMessage, type InboundJob, type InboundMessageDeps } from './inbound-message';

/** How long a copy waits: well past the time a save takes. */
const DUE_MS = 30_000;
/** Tries from the copy, 5 s apart at first and twice as long each time: the last ~21 minutes after the one before. */
export const INBOUND_ATTEMPTS = 10;

/** Emits `notSaved` for each incoming message the queue gave up on, for the process running the engines to count. */
export const inboundNotSaved = new EventEmitter();

export class InboundQueue {
  private readonly logger = new Logger('InboundQueue');
  private readonly queue: Queue<InboundJob>;
  private readonly worker: Worker<InboundJob>;

  /** deps gives what saving a message of the profile needs, in the process that runs its engine. */
  constructor(deps: (profileId: string) => InboundMessageDeps, url = process.env.REDIS_URL || 'redis://localhost:6379') {
    // An add fails at once while Redis is away, also when it was away at the start (no offline queue, nothing read
    // from Redis before the first add): the message is still saved, without a copy. The worker checks the version.
    this.queue = new Queue<InboundJob>('inbound', {
      connection: { url, enableOfflineQueue: false },
      skipWaitingForReady: true,
      skipVersionCheck: true,
    });
    this.worker = new Worker<InboundJob>('inbound', (job) => saveInboundMessage(job.data, deps(job.data.profileId)), {
      connection: { url },
      concurrency: 5,
    });
    this.queue.on('error', (err) => this.logger.warn(`Inbound queue: ${err.message}`));
    this.worker.on('error', (err) => this.logger.warn(`Inbound queue worker: ${err.message}`));
    this.worker.on('failed', (job, err) => {
      if (!job || job.attemptsMade < INBOUND_ATTEMPTS) return; // tried again later
      const id = job.data.messageId.replace(/[\r\n]/g, '');
      this.logger.error(`Incoming message ${id} was not saved after ${job.attemptsMade} tries: ${err.message}`);
      try {
        inboundNotSaved.emit('notSaved');
      } catch {
        // A failing listener changes nothing here.
      }
    });
  }

  /** Puts a copy of the message in the queue. The function it returns takes the copy out, once the message is saved. */
  hold(job: InboundJob): () => void {
    const id = `${job.profileId}_${job.messageId}`.replace(/:/g, '_'); // a BullMQ job id has no ':'
    const added = this.queue
      .add('message', job, {
        jobId: id,
        delay: DUE_MS,
        attempts: INBOUND_ATTEMPTS,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: true,
        removeOnFail: { age: 7 * 24 * 3600, count: 1000 }, // for a look at what failed
      })
      .then(
        () => true,
        (err: Error) => {
          const messageId = job.messageId.replace(/[\r\n]/g, '');
          this.logger.warn(`Incoming message ${messageId} has no copy in the inbound queue: ${err.message}`);
          return false;
        },
      );
    return () => {
      // A copy that is being saved already is not taken out; it finds the message saved.
      added.then((ok) => ok && this.queue.remove(id)).catch(() => undefined);
    };
  }

  /** Waits for the copies being saved, then lets go of Redis. */
  async close(): Promise<void> {
    await this.worker.close();
    await this.queue.close();
  }
}
