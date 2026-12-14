/**
 * The BullMQ queues MultiWA uses, which the worker's multiwa_bullmq_jobs gauge counts:
 * - webhooks: webhook deliveries, added by the api and the worker, delivered by the worker;
 * - outbound-send: queued sends (DURABLE_SEND), drained by the process that hosts the WhatsApp engines;
 * - engine-commands: the api's engine work for a worker that hosts the engines (ENGINE_HOST=worker);
 * - inbound: a copy of each incoming message, saved from it when the first save fails, where the engines run;
 * - scheduled: the worker's tick every minute.
 * queues.spec.ts checks that no code in apps/ or packages/ names another queue.
 */
export const QUEUES = ['webhooks', 'outbound-send', 'engine-commands', 'inbound', 'scheduled'] as const;
