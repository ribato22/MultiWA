// The sends of the engine this worker hosts (ENGINE_HOST=worker), for its /metrics: the API sends nothing itself then,
// so its counters stay at 0. Same names as the API's, so the alerts' sum() adds both. main.ts registers them.
import { Counter } from 'prom-client';
import { AppEvents } from '@multiwa/core';

export const messagesSentTotal = new Counter({
  name: 'multiwa_messages_sent_total',
  help: 'WhatsApp messages sent successfully, by message type',
  labelNames: ['type'] as const,
  registers: [],
});
export const messagesFailedTotal = new Counter({
  name: 'multiwa_messages_failed_total',
  help: 'WhatsApp message sends that failed, by message type',
  labelNames: ['type'] as const,
  registers: [],
});

type Listener = (payload?: { type?: string }) => void;

/** Counts the sent and failed events of the worker's event bus. */
export function countSends(events: { on(event: string, listener: Listener): unknown }): void {
  const count = (counter: Counter<'type'>): Listener => (payload) => {
    try {
      counter.inc({ type: payload?.type ?? 'unknown' });
    } catch {
      // a metric never fails the send that emitted the event
    }
  };
  events.on(AppEvents.MESSAGE.SENT, count(messagesSentTotal));
  events.on(AppEvents.MESSAGE.FAILED, count(messagesFailedTotal));
}
