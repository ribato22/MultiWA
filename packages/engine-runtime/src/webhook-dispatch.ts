// The bridge from the app event bus to the durable BullMQ `webhooks` queue, for the API and for a worker that hosts the
// engines (ENGINE_HOST=worker). Each app event that carries a profileId becomes one delivery job per webhook of that
// profile subscribed to it; the worker's WebhookProcessor makes the signed POST, and BullMQ retries it. See
// architecture/webhook-durable-sop.md.

import { Logger } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { APP_EVENT_SET } from '@multiwa/core';

/**
 * A positive integer from the environment, else the fallback. `parseInt(...) || fallback` was wrong twice: it swallowed
 * a deliberate 0, and it let a negative through, either of which hands BullMQ a retry policy it cannot use.
 */
export function positiveIntEnv(name: string, fallback: number): number {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** The default retry policy of a webhook delivery: 10 attempts, waiting 1, 2, 4 … 256 minutes between them. */
export const WEBHOOK_RETRY_ATTEMPTS = 10;
export const WEBHOOK_RETRY_DELAY_MS = 60_000;

type EventBus = { onAny(listener: (event: string | string[], payload: unknown) => void): unknown };
type WebhookQueue = { add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<unknown> };

export class WebhookDispatch {
  protected readonly logger = new Logger(this.constructor.name);

  constructor(
    private readonly events: EventBus,
    private readonly queue: WebhookQueue,
  ) {}

  /** Listens to every event on the bus (onAny gives the event's name); `accepts` picks those this process dispatches. */
  protected subscribe(accepts: (event: string) => boolean = () => true): void {
    this.events.onAny((event, payload) => {
      const name = Array.isArray(event) ? event.join('.') : String(event);
      if (accepts(name)) void this.dispatch(name, payload);
    });
  }

  /** Queues one delivery of the event per webhook of its profile subscribed to it. It never throws into the producer. */
  async dispatch(event: string, payload: any): Promise<void> {
    try {
      // Only the canonical app events drive webhooks (skips plugin-only noise).
      if (!APP_EVENT_SET.has(event)) return;
      const profileId: string | undefined = payload?.profileId;
      if (!profileId) return;

      const webhooks = await prisma.webhook.findMany({
        where: { profileId, enabled: true, events: { has: event } },
        select: { id: true },
      });
      if (webhooks.length === 0) return;

      const messageId: string | undefined = payload?.id ?? payload?.messageId;
      await Promise.all(
        webhooks.map((webhook) =>
          this.queue.add(
            'deliver',
            { webhookId: webhook.id, event, payload },
            {
              // Idempotency: the same message to the same webhook is one job. A connection event has no message id,
              // so it gets a fresh job id.
              jobId: messageId ? `${webhook.id}-${event}-${messageId}` : undefined,
              // WEBHOOK_RETRY_ATTEMPTS and WEBHOOK_RETRY_DELAY_MS; by default 10 attempts, from 60 s apart, doubling:
              // the last one about 8.5 hours after the first, so a target down for a night still gets the event.
              attempts: positiveIntEnv('WEBHOOK_RETRY_ATTEMPTS', WEBHOOK_RETRY_ATTEMPTS),
              backoff: { type: 'exponential', delay: positiveIntEnv('WEBHOOK_RETRY_DELAY_MS', WEBHOOK_RETRY_DELAY_MS) },
              removeOnComplete: 200,
              removeOnFail: 100,
            },
          ),
        ),
      );
    } catch (err) {
      // A dispatch failure never reaches the producer (the engine's callbacks).
      this.logger.warn(`Webhook dispatch failed for '${event}': ${(err as Error).message}`);
    }
  }
}
