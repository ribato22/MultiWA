// MultiWA Gateway API - Domain metrics event listener
// apps/api/src/metrics/metrics-events.listener.ts
//
// Bridges the in-process EventEmitter bus to Prometheus counters. Runs off
// the send hot path (event handlers) and every handler is guarded, so a metrics
// error can never affect message delivery or connection handling. The connected
// profiles are read from the database at each scrape instead (ProfileMetrics).

import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AppEvents } from '@multiwa/core';
import { inboundNotSaved, sendGateRejections } from '@multiwa/engine-runtime';
import { MetricsService } from './metrics.service';
import {
  InternalEvents,
  type CallRecorderPayload,
  type CallRecordingsPrivacyPayload,
  type CallsMediaWorkerDiedPayload,
  type CallsSessionPayload,
  type EngineAckDroppedPayload,
  type EngineGroupFetchPayload,
} from './internal-events';

@Injectable()
export class MetricsEventsListener implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MetricsEventsListener.name);

  constructor(private readonly metrics: MetricsService) {}

  // The send gate reports on a plain emitter of its own, so it needs nothing injected in the API or in the worker.
  private readonly onSendGateRejected = (reason: string): void => {
    try {
      this.metrics.sendGateRejectionsTotal.inc({ reason });
    } catch (err) {
      this.logger.debug(`sendGateRejections metric failed: ${(err as Error).message}`);
    }
  };

  // The inbound queue too: it runs here when the API hosts the engines.
  private readonly onInboundNotSaved = (): void => {
    try {
      this.metrics.inboundNotSavedTotal.inc();
    } catch (err) {
      this.logger.debug(`inboundNotSaved metric failed: ${(err as Error).message}`);
    }
  };

  onModuleInit(): void {
    sendGateRejections.on('rejected', this.onSendGateRejected);
    inboundNotSaved.on('notSaved', this.onInboundNotSaved);
  }

  onModuleDestroy(): void {
    sendGateRejections.off('rejected', this.onSendGateRejected);
    inboundNotSaved.off('notSaved', this.onInboundNotSaved);
  }

  @OnEvent(AppEvents.MESSAGE.SENT)
  onMessageSent(payload: { type?: string }): void {
    try {
      this.metrics.messagesSentTotal.inc({ type: payload?.type ?? 'unknown' });
    } catch (err) {
      this.logger.debug(`messagesSent metric failed: ${(err as Error).message}`);
    }
  }

  @OnEvent(AppEvents.MESSAGE.FAILED)
  onMessageFailed(payload: { type?: string }): void {
    try {
      this.metrics.messagesFailedTotal.inc({ type: payload?.type ?? 'unknown' });
    } catch (err) {
      this.logger.debug(`messagesFailed metric failed: ${(err as Error).message}`);
    }
  }

  // Engine-degradation probes (internal events — never delivered to webhooks).
  @OnEvent(InternalEvents.ENGINE_GROUP_FETCH)
  onEngineGroupFetch(payload: EngineGroupFetchPayload): void {
    try {
      this.metrics.engineGroupFetchTotal.inc({ source: payload?.source ?? 'unknown' });
    } catch (err) {
      this.logger.debug(`engineGroupFetch metric failed: ${(err as Error).message}`);
    }
  }

  @OnEvent(InternalEvents.ENGINE_ACK_DROPPED)
  onEngineAckDropped(_payload: EngineAckDroppedPayload): void {
    try {
      this.metrics.engineAckDroppedTotal.inc();
    } catch (err) {
      this.logger.debug(`engineAckDropped metric failed: ${(err as Error).message}`);
    }
  }

  @OnEvent(InternalEvents.CALLS_MEDIA_WORKER_DIED)
  onCallsMediaWorkerDied(_payload: CallsMediaWorkerDiedPayload): void {
    try {
      this.metrics.callsMediaWorkerDeathsTotal.inc();
    } catch (err) {
      this.logger.debug(`callsMediaWorkerDied metric failed: ${(err as Error).message}`);
    }
  }

  @OnEvent(InternalEvents.CALLS_SESSION)
  onCallsSession(payload: CallsSessionPayload): void {
    try {
      switch (payload.kind) {
        case 'rung':
          this.metrics.callsDashboardRingsTotal.inc();
          break;
        case 'answered':
          this.metrics.callsDashboardAnswersTotal.inc();
          this.metrics.callsDashboardAnswerSeconds.observe(payload.answerSeconds);
          break;
        case 'media_failed':
          this.metrics.callsMediaFailuresTotal.inc({ reason: payload.reason });
          break;
        case 'ended':
          this.metrics.callsDashboardEndedTotal.inc({ reason: payload.endReason });
          break;
      }
    } catch (err) {
      this.logger.debug(`callsSession metric failed: ${(err as Error).message}`);
    }
  }

  @OnEvent(InternalEvents.CALL_RECORDINGS_PRIVACY)
  onCallRecordingsPrivacy(payload: CallRecordingsPrivacyPayload): void {
    try {
      this.metrics.callsRecordingsPrivacyChecksTotal.inc({ result: payload.result });
    } catch (err) {
      this.logger.debug(`callRecordingsPrivacy metric failed: ${(err as Error).message}`);
    }
  }

  @OnEvent(InternalEvents.CALL_RECORDER)
  onCallRecorder(payload: CallRecorderPayload): void {
    try {
      if (payload.kind === 'upload') this.metrics.callsRecordingUploadsTotal.inc({ result: payload.result });
      else this.metrics.callsRecorderFailuresTotal.inc({ stage: payload.stage });
    } catch (err) {
      this.logger.debug(`callRecorder metric failed: ${(err as Error).message}`);
    }
  }
}
