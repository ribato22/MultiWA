// MultiWA Gateway - Durable outbound send queue contract
// apps/api/src/modules/messages/outbound-send.ts
//
// When DURABLE_SEND=true, MessagesService enqueues outbound sends to the
// 'outbound-send' BullMQ queue and answers { status: 'queued' } at once.
// An in-API consumer (OutboundSendConsumer) drains the queue and performs the
// actual engine send through SendGateService — so the engine stays in the API
// process while sends gain durability (Redis-persisted jobs survive an API
// restart) and bounded retry. See architecture/durable-send-sop.md.

/** DI token for the BullMQ 'outbound-send' producer queue. */
export const OUTBOUND_SEND_QUEUE = 'OUTBOUND_SEND_QUEUE';

// The job, its attempts, and its delivery are @multiwa/engine-runtime's, which the worker shares.
export { OUTBOUND_SEND_MAX_ATTEMPTS, type OutboundSendJob } from '@multiwa/engine-runtime';

/** Whether outbound sends are routed through the durable queue. Default: off. */
export function isDurableSend(): boolean {
  return process.env.DURABLE_SEND === 'true';
}
