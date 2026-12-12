import { describe, expect, it, vi } from 'vitest';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Registry } from 'prom-client';
import { AppEvents } from '@multiwa/core';
import { countSends, messagesFailedTotal, messagesSentTotal } from './send-metrics';

describe('countSends', () => {
  it("counts the worker's sent and failed events by type, for its /metrics", async () => {
    // As WorkerEngineModule configures its bus.
    const events = new EventEmitter2({ wildcard: true, delimiter: '.' });
    countSends(events);
    const registry = new Registry();
    registry.registerMetric(messagesSentTotal);
    registry.registerMetric(messagesFailedTotal);

    events.emit(AppEvents.MESSAGE.SENT, { profileId: 'p1', type: 'text' });
    events.emit(AppEvents.MESSAGE.SENT, { profileId: 'p1', type: 'text' });
    events.emit(AppEvents.MESSAGE.FAILED, { profileId: 'p1' });

    const out = await registry.metrics();
    expect(out).toMatch(/^multiwa_messages_sent_total\{type="text"\} 2$/m);
    expect(out).toMatch(/^multiwa_messages_failed_total\{type="unknown"\} 1$/m);
  });

  it('never throws into the send that emitted the event', () => {
    const events = new EventEmitter2();
    countSends(events);
    const inc = vi.spyOn(messagesSentTotal, 'inc').mockImplementation(() => {
      throw new Error('broken metric');
    });
    expect(() => events.emit(AppEvents.MESSAGE.SENT, { type: 'text' })).not.toThrow();
    expect(inc).toHaveBeenCalled();
    inc.mockRestore();
  });
});
