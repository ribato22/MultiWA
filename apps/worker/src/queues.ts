/**
 * The BullMQ queues MultiWA uses, which the worker's multiwa_bullmq_jobs gauge counts:
 * - webhooks: webhook deliveries, added by the api and the worker, delivered by the worker;
 * - outbound-send: queued sends (DURABLE_SEND), drained by the process that hosts the WhatsApp engines;
 * - engine-commands: the api's engine work for a worker that hosts the engines (ENGINE_HOST=worker);
 * - scheduled: the worker's tick every minute.
 * queues.spec.ts checks that no code names another queue.
 */
export const QUEUES = ['webhooks', 'outbound-send', 'engine-commands', 'scheduled'] as const;
