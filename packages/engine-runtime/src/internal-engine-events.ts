// MultiWA Gateway - The engine manager's internal events
// packages/engine-runtime/src/internal-engine-events.ts
//
// Internal diagnostic events the engine manager publishes on the app bus. Like the rest of the API's InternalEvents
// (apps/api/src/metrics/internal-events.ts, which spreads these in), they are not AppEvents, so the webhook dispatcher
// never delivers them to a customer webhook.

import type { CallState } from '@multiwa/engines';

export const InternalEngineEvents = {
  /**
   * Emitted when a delivery ack could not be applied because it carried no
   * resolvable message id — the signature of a WhatsApp Web key rename.
   */
  ENGINE_ACK_DROPPED: 'internal.engine.ack_dropped',

  /**
   * Emitted once when the engine-manager destroyed a profile's engine for a temporary disconnect (a crashed page, a
   * dead browser, the memory limit, or one of WhatsApp's own transient drops) and retries it. Anything that held its
   * page is gone with it: the call coordinator ends that profile's calls at once. `connection.disconnected` comes only
   * once the retries fail.
   */
  ENGINE_LOST: 'internal.engine.lost',

  /**
   * Every call signal of an engine hosted in this process (`state` 'ringing' for an offer), for the call coordinator:
   * whatsapp-web.js reports a call answered in the dashboard as `ended` when it is over, which no longer moves the
   * stored outcome (answered is final), so nothing else would tell the coordinator the caller hung up.
   */
  CALL_ENGINE_SIGNAL: 'internal.calls.engine_signal',
} as const;

export interface EngineAckDroppedPayload {
  profileId: string;
  status: string;
}

export interface EngineLostPayload {
  profileId: string;
  /** The disconnect reason the engine reported (e.g. PAGE_CRASHED, MEMORY_LIMIT). */
  reason: string;
}

export interface CallEngineSignalPayload {
  profileId: string;
  /** The engine's call id (calls.waCallId). */
  waCallId: string;
  state: CallState;
}
