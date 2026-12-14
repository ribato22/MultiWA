// MultiWA Gateway API - Metrics Service
// apps/api/src/metrics/metrics.service.ts
//
// Owns a dedicated prom-client Registry (not the global one) so tests and
// multiple instantiations stay isolated. Collects default Node/process metrics
// (CPU, memory, event-loop lag, GC, handles) plus the HTTP RED series
// (requests + latency) recorded by HttpMetricsInterceptor. Domain metrics can be
// added by injecting this service and registering on `registry` via getOrCreate.

import { Injectable } from '@nestjs/common';
import type { StatsFs } from 'fs';
import { readFile, statfs } from 'fs/promises';
import { join } from 'path';
import { collectDefaultMetrics, Registry, Counter, Histogram, Gauge, Metric } from 'prom-client';
import { SEND_GATE_REJECTIONS, sessionsDir } from '@multiwa/engine-runtime';

/**
 * The directories the API writes to, by name, with the defaults their writers use: the WhatsApp sessions (a Chrome
 * profile each, the largest), the local media storage, and the call recordings with the recordings in progress.
 * Unset ones are left out; a directory that is not there (S3 storage, recording off) is skipped at each scrape.
 */
const diskDirs = () =>
  (
    [
      ['sessions', sessionsDir()],
      ['media', process.env.STORAGE_PATH || './media'],
      ['call_recordings', process.env.CALL_RECORDINGS_PATH],
      ['call_recordings_tmp', process.env.CALL_RECORDINGS_TMP],
    ] as Array<[string, string | undefined]>
  ).filter((d): d is [string, string] => !!d[1]);

@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  // HTTP RED (Rate / Errors / Duration). Labelled by the matched ROUTE PATTERN
  // (e.g. /api/v1/messages/:id), never the raw URL, so cardinality stays bounded.
  readonly httpRequestsTotal: Counter<'method' | 'route' | 'status'>;
  readonly httpRequestDuration: Histogram<'method' | 'route' | 'status'>;

  // Domain metrics. Incremented by MetricsEventsListener off the EventEmitter bus
  // (never on the send hot path). `type` = message type (text/image/…).
  readonly messagesSentTotal: Counter<'type'>;
  readonly messagesFailedTotal: Counter<'type'>;
  // Sends the send gate stopped, by its error code (SEND_GATE_REJECTIONS): a daily cap, the cold circuit, a repeated
  // reply, or SEND_TIMEOUT. Counted where the gate runs: here when the API hosts the engine.
  readonly sendGateRejectionsTotal: Counter<'reason'>;
  // Incoming messages the inbound queue gave up on after its last try: not in the inbox. Counted where the engines run.
  readonly inboundNotSavedTotal: Counter;

  // Engine-degradation probes. Both failures behind the 2026-07-30 incident were
  // silent — the group Store broke (list quietly served from the DB fallback) and
  // acks lost their message id (every outbound row froze at `pending`) — so
  // monitoring saw nothing for ~10 days. These make the next occurrence alertable.
  // `source="fallback"` on any sustained rate means the live chat Store is broken.
  readonly engineGroupFetchTotal: Counter<'source'>;
  readonly engineAckDroppedTotal: Counter;
  // The call media server's mediasoup worker died: every call it carried lost its media. Any non-zero rate needs attention.
  readonly callsMediaWorkerDeathsTotal: Counter;
  // Calls answered in the dashboard: offered to agents, answered (with the speed of answer), media failures by reason
  // (a call whose audio did not connect, or broke), and how the answered calls ended.
  readonly callsDashboardRingsTotal: Counter;
  readonly callsDashboardAnswersTotal: Counter;
  readonly callsDashboardAnswerSeconds: Histogram;
  readonly callsMediaFailuresTotal: Counter<'reason'>;
  readonly callsDashboardEndedTotal: Counter<'reason'>;
  // The recordings storage's privacy check, by result: any not_private means anyone can read the recordings.
  readonly callsRecordingsPrivacyChecksTotal: Counter<'result'>;
  readonly callsRecordingUploadsTotal: Counter<'result'>;
  readonly callsRecorderFailuresTotal: Counter<'stage'>;

  constructor() {
    this.registry.setDefaultLabels({ app: 'multiwa-api' });
    collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = this.getOrCreate(
      'http_requests_total',
      () =>
        new Counter({
          name: 'http_requests_total',
          help: 'Total HTTP requests by method, matched route pattern, and status code',
          labelNames: ['method', 'route', 'status'] as const,
          registers: [this.registry],
        }),
    );

    this.httpRequestDuration = this.getOrCreate(
      'http_request_duration_seconds',
      () =>
        new Histogram({
          name: 'http_request_duration_seconds',
          help: 'HTTP request latency (seconds) by method, matched route pattern, and status code',
          labelNames: ['method', 'route', 'status'] as const,
          buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
          registers: [this.registry],
        }),
    );

    this.messagesSentTotal = this.getOrCreate(
      'multiwa_messages_sent_total',
      () =>
        new Counter({
          name: 'multiwa_messages_sent_total',
          help: 'WhatsApp messages sent successfully, by message type',
          labelNames: ['type'] as const,
          registers: [this.registry],
        }),
    );

    this.messagesFailedTotal = this.getOrCreate(
      'multiwa_messages_failed_total',
      () =>
        new Counter({
          name: 'multiwa_messages_failed_total',
          help: 'WhatsApp message sends that failed, by message type',
          labelNames: ['type'] as const,
          registers: [this.registry],
        }),
    );

    this.sendGateRejectionsTotal = this.getOrCreate(
      'multiwa_send_gate_rejections_total',
      () =>
        new Counter({
          name: 'multiwa_send_gate_rejections_total',
          help: 'Sends the send gate stopped, by error code: a daily cap, the cold circuit, a repeated reply, or SEND_TIMEOUT',
          labelNames: ['reason'] as const,
          registers: [this.registry],
        }),
    );
    this.inboundNotSavedTotal = this.getOrCreate(
      'multiwa_inbound_not_saved_total',
      () =>
        new Counter({
          name: 'multiwa_inbound_not_saved_total',
          help: 'Incoming messages not saved after the last try from their copy in the inbound queue',
          registers: [this.registry],
        }),
    );

    this.engineGroupFetchTotal = this.getOrCreate(
      'multiwa_engine_group_fetch_total',
      () =>
        new Counter({
          name: 'multiwa_engine_group_fetch_total',
          help:
            'Group-list fetches by source. source="fallback" means the live engine ' +
            'call failed and stored groups were served — the engine chat Store is degraded.',
          labelNames: ['source'] as const,
          registers: [this.registry],
        }),
    );

    this.engineAckDroppedTotal = this.getOrCreate(
      'multiwa_engine_ack_dropped_total',
      () =>
        new Counter({
          name: 'multiwa_engine_ack_dropped_total',
          help:
            'Delivery acks discarded because they carried no resolvable message id — ' +
            'the signature of a WhatsApp Web message-key rename. Sustained non-zero ' +
            'means outbound message status is frozen.',
          registers: [this.registry],
        }),
    );

    this.callsMediaWorkerDeathsTotal = this.getOrCreate(
      'multiwa_calls_media_worker_deaths_total',
      () =>
        new Counter({
          name: 'multiwa_calls_media_worker_deaths_total',
          help: "Deaths of the call media server's mediasoup worker. Each one cut the media of every call it carried; the server restarts it.",
          registers: [this.registry],
        }),
    );
    this.callsDashboardRingsTotal = this.getOrCreate(
      'multiwa_calls_dashboard_rings_total',
      () => new Counter({ name: 'multiwa_calls_dashboard_rings_total', help: 'Incoming calls offered to agents in the dashboard.', registers: [this.registry] }),
    );
    this.callsDashboardAnswersTotal = this.getOrCreate(
      'multiwa_calls_dashboard_answers_total',
      () => new Counter({ name: 'multiwa_calls_dashboard_answers_total', help: 'Incoming calls answered in the dashboard.', registers: [this.registry] }),
    );
    this.callsDashboardAnswerSeconds = this.getOrCreate(
      'multiwa_calls_dashboard_answer_seconds',
      () =>
        new Histogram({
          name: 'multiwa_calls_dashboard_answer_seconds',
          help: 'Speed of answer of the calls answered in the dashboard: from the first ring to WhatsApp connecting the agent.',
          buckets: [1, 2, 5, 10, 15, 20, 30, 45, 60, 90],
          registers: [this.registry],
        }),
    );
    this.callsMediaFailuresTotal = this.getOrCreate(
      'multiwa_calls_media_failures_total',
      () =>
        new Counter({
          name: 'multiwa_calls_media_failures_total',
          help: "Calls answered in the dashboard whose audio did not connect or broke, by reason (the call rang again, or was ended).",
          labelNames: ['reason'] as const,
          registers: [this.registry],
        }),
    );
    this.callsDashboardEndedTotal = this.getOrCreate(
      'multiwa_calls_dashboard_ended_total',
      () =>
        new Counter({
          name: 'multiwa_calls_dashboard_ended_total',
          help: 'Calls answered in the dashboard that ended, by end reason.',
          labelNames: ['reason'] as const,
          registers: [this.registry],
        }),
    );
    this.callsRecordingsPrivacyChecksTotal = this.getOrCreate(
      'multiwa_calls_recordings_privacy_checks_total',
      () =>
        new Counter({
          name: 'multiwa_calls_recordings_privacy_checks_total',
          help: 'Checks that the call recordings storage refuses reads without credentials, by result (not_private: anyone can read the recordings).',
          labelNames: ['result'] as const,
          registers: [this.registry],
        }),
    );
    // Every result from 0: a nightly check would otherwise create not_private already at 1, and an increase(...) > 0
    // alert never fires on that first, most important, one.
    for (const result of ['ok', 'not_private', 'check_failed'] as const) this.callsRecordingsPrivacyChecksTotal.inc({ result }, 0);
    this.callsRecordingUploadsTotal = this.getOrCreate(
      'multiwa_calls_recording_uploads_total',
      () =>
        new Counter({
          name: 'multiwa_calls_recording_uploads_total',
          help: 'Call recordings stored (ok), and not stored after their tries (failed: kept on the server for the next try).',
          labelNames: ['result'] as const,
          registers: [this.registry],
        }),
    );
    this.callsRecorderFailuresTotal = this.getOrCreate(
      'multiwa_calls_recorder_failures_total',
      () =>
        new Counter({
          name: 'multiwa_calls_recorder_failures_total',
          help: 'Calls with recording on that went on unrecorded, by why: the recorder did not start, or the announcement did not play.',
          labelNames: ['stage'] as const,
          registers: [this.registry],
        }),
    );
    // From 0, like the privacy checks: an increase(...) > 0 alert never fires on a series' first count.
    for (const result of ['ok', 'failed'] as const) this.callsRecordingUploadsTotal.inc({ result }, 0);
    for (const stage of ['start', 'announcement'] as const) this.callsRecorderFailuresTotal.inc({ stage }, 0);
    for (const reason of SEND_GATE_REJECTIONS) this.sendGateRejectionsTotal.inc({ reason }, 0);
    // The free space and the size of the filesystem of each directory the API writes to, read at each scrape: a full
    // disk stops the sessions, the uploads and the recordings at once, and the database too when it shares the disk.
    const disk = (name: string, help: string, bytes: (s: StatsFs) => number) =>
      this.getOrCreate(name, () =>
        new Gauge({
          name,
          help,
          labelNames: ['dir'] as const,
          registers: [this.registry],
          async collect() {
            this.reset(); // a directory gone since the last scrape leaves no stale series
            for (const [dir, path] of diskDirs()) {
              try { this.set({ dir }, bytes(await statfs(path))); } catch { /* not there: no series */ }
            }
          },
        }),
      );
    disk('multiwa_disk_available_bytes', 'Bytes free to the API on the filesystem of each directory it writes to.', (s) => s.bavail * s.bsize);
    disk('multiwa_disk_size_bytes', 'Size in bytes of the filesystem of each directory the API writes to.', (s) => s.blocks * s.bsize);
    // The time of the newest complete backup, which scripts/backup.sh writes to the sessions directory after each set
    // (docs/19), read at each scrape. 0 before the first backup (or for a file cut short); the alert ignores 0.
    this.getOrCreate('multiwa_backup_last_success_timestamp_seconds', () =>
      new Gauge({
        name: 'multiwa_backup_last_success_timestamp_seconds',
        help: 'Unix time at which scripts/backup.sh finished its newest complete set.',
        registers: [this.registry],
        async collect() {
          this.reset();
          const seconds = Number((await readFile(join(sessionsDir(), '.last-backup'), 'utf8').catch(() => '')).trim());
          if (seconds > 0) this.set(seconds);
        },
      }),
    );
  }

  metrics(): Promise<string> {
    return this.registry.metrics();
  }

  // Reuse an existing series on re-instantiation (Vitest re-import, Nest HMR)
  // instead of throwing "A metric with the name ... has already been registered".
  private getOrCreate<T extends Metric>(name: string, factory: () => T): T {
    return (this.registry.getSingleMetric(name) as T | undefined) ?? factory();
  }
}
