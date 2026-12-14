---
sidebar_position: 8
title: "Monitoring"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/monitoring/README.md
---

# Monitoring

MultiWA exposes Prometheus metrics for scraping and includes a starter Grafana
dashboard.

## Endpoints

| Process | Metrics endpoint | Notes |
|---|---|---|
| API | `http://<api>:3333/metrics` | Default Node/process metrics + HTTP RED series + whether PostgreSQL and Redis answer |
| Worker | `http://<worker>:3002/metrics` | Default metrics + jobs per queue (`multiwa_bullmq_jobs`) + webhook deliveries |

Both are public like `/health` — **restrict `/metrics` at your proxy/firewall.**

## HTTP RED metrics (API)

Recorded by a global interceptor for every matched route, labelled by the
**route pattern** (e.g. `/api/v1/messages/:id`) so cardinality stays bounded.
The `/metrics` and `/health` endpoints are excluded.

| Metric | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status` |
| `http_request_duration_seconds` | histogram | `method`, `route`, `status` |

Useful queries:

```promql
# Request rate by route
sum by (route) (rate(http_requests_total[5m]))

# 5xx error rate
sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))

# p95 latency by route
histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket[5m])))
```

## Domain metrics (API)

The send counters come off the internal event bus (never on the send hot path), in the process that hosts the engine: the API, or the worker with `ENGINE_HOST=worker`. The profile gauges read each profile's status from the database at each scrape, so they hold wherever the engine runs.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `multiwa_messages_sent_total` | counter | `type` | messages sent OK, by message type |
| `multiwa_messages_failed_total` | counter | `type` | message sends that failed, by type |
| `multiwa_connected_profiles` | gauge | — | connected WhatsApp profiles |
| `multiwa_profile_connected` | gauge | `profile` | each profile, by id: 1 while it is connected, 0 while it is not |

```promql
# Send failure ratio
sum(rate(multiwa_messages_failed_total[5m]))
  / sum(rate(multiwa_messages_sent_total[5m]) + rate(multiwa_messages_failed_total[5m]))
```

## Disk metrics (API)

Read at each scrape, for the filesystem of each directory the API writes to, when it is set and exists. The `dir`
label names it:

- `sessions`: `SESSIONS_DIR`, with a Chrome profile per WhatsApp profile;
- `media`: `STORAGE_PATH`, with local storage;
- `call_recordings`: `CALL_RECORDINGS_PATH`;
- `call_recordings_tmp`: `CALL_RECORDINGS_TMP`.

Directories on one filesystem show the same numbers.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `multiwa_disk_available_bytes` | gauge | `dir` | bytes free to the API on the directory's filesystem |
| `multiwa_disk_size_bytes` | gauge | `dir` | the size of that filesystem |

```promql
# Share of each disk that is free
multiwa_disk_available_bytes / multiwa_disk_size_bytes
```

On one Docker host, the named volumes share the host's disk, so these also show the database's room. A database on
another disk or host needs a watch of its own, such as node_exporter's `node_filesystem_avail_bytes`.

## Backup metric (API)

[`scripts/backup.sh`](<database-backup.md>) writes the time of each complete set to `.last-backup` in the api's
sessions directory, and the API reads it at each scrape.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `multiwa_backup_last_success_timestamp_seconds` | gauge | — | Unix time at which the newest complete set was finished; 0 before the first |

```promql
# Hours since the newest complete backup
(time() - (multiwa_backup_last_success_timestamp_seconds > 0)) / 3600
```

## PostgreSQL, Redis and queue metrics

| Metric | Process | Type | Labels | Meaning |
|---|---|---|---|---|
| `multiwa_dependency_up` | API | gauge | `dependency` | 1 when `postgres` or `redis` answered the API's check at this scrape, within 2 seconds; 0 when not. `GET /api/v1/health/ready` runs the same checks |
| `multiwa_redis_memory_bytes` | API | gauge | `kind` | the memory Redis uses (`used`), and its `maxmemory` (`max`, 0 for none). Absent while Redis does not answer |
| `multiwa_bullmq_jobs` | worker | gauge | `queue`, `state` | the jobs of each queue by `state`: `waiting`, `active`, `delayed`, `completed` and `failed`, the last two as many as Redis keeps. The queues: `webhooks`, `outbound-send` (queued sends), `engine-commands` (the API's commands to the engines with `ENGINE_HOST=worker`), `inbound` (a copy of each incoming message, saved from it when the first save fails) and `scheduled` |
| `multiwa_inbound_not_saved_total` | API, or the worker with `ENGINE_HOST=worker` | counter | | incoming messages not saved after the 10 tries from their copy in the `inbound` queue: messages the inbox lacks |

The queue counts come from Redis, so every worker reports the same numbers.

```promql
# Share of its memory limit Redis uses
multiwa_redis_memory_bytes{kind="used"} / ignoring(kind) (multiwa_redis_memory_bytes{kind="max"} > 0)
# Jobs waiting, by queue
max by (queue) (multiwa_bullmq_jobs{state="waiting"})
```

## Send gate and webhook metrics

| Metric | Process | Type | Labels | Meaning |
|---|---|---|---|---|
| `multiwa_send_gate_rejections_total` | API (the worker with `ENGINE_HOST=worker`) | counter | `reason` | sends the send gate stopped: `DAILY_LIMIT_REACHED` (the profile's daily cap, replies too), `COLD_DAILY_LIMIT_REACHED` (the cap on sends to contacts outside the service window), `COLD_CIRCUIT_OPEN` (those sends paused while their delivery fails), `REPEAT_SUPPRESSED` (the same text to the same chat again within the repeat window), `SEND_TIMEOUT` (the engine did not finish the send in `SEND_TIMEOUT_MS`: a 504) |
| `multiwa_webhook_deliveries_total` | worker | counter | `outcome` | webhook delivery attempts: `delivered` (a 2xx), `failed` (no answer, or not a 2xx: tried again, up to `WEBHOOK_RETRY_ATTEMPTS`), `skipped` (the webhook no longer subscribes to the event, or was deleted or switched off since the event was queued) |
| `multiwa_webhook_events_dropped_total` | worker | counter | | webhook events given up on: the last attempt failed, so the URL never got them |

Every series starts at 0, so an `increase(...) > 0` alert also fires on the first one.

```promql
# Sends refused in the last hour, by reason
sum by (reason) (increase(multiwa_send_gate_rejections_total[1h]))
# Share of webhook attempts that failed
sum(rate(multiwa_webhook_deliveries_total{outcome="failed"}[10m]))
  / sum(rate(multiwa_webhook_deliveries_total{outcome=~"delivered|failed"}[10m]))
```

## Calls metrics (API)

Calls answered in the dashboard ([Calls answered in the dashboard](<../features/calls.md>)). The privacy checks, the
recording uploads and the recorder failures start every label at 0 when the API starts, so an `increase(...) > 0`
alert on them fires on the first event too. The media failures and the ended calls show a `reason` only from its
first event on, which `increase()` does not count.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `multiwa_calls_dashboard_rings_total` | counter | — | incoming calls offered to agents in the dashboard |
| `multiwa_calls_dashboard_answers_total` | counter | — | calls answered in the dashboard |
| `multiwa_calls_dashboard_answer_seconds` | histogram | — | speed of answer: from the first ring to WhatsApp connecting the agent (buckets 1 to 90 s) |
| `multiwa_calls_media_failures_total` | counter | `reason` | answered calls whose audio did not connect or broke (`page_start_failed`, `connect_timeout`, `answer_failed`, `attach_failed`, `agent_connect_failed`, `worker_died`, `engine_lost`); the call rang again, or ended |
| `multiwa_calls_dashboard_ended_total` | counter | `reason` | answered calls that ended, by end reason (`hangup`, `caller_hangup`, `agent_lost`, `media_failed`, `time_limit`, `server_restart`) |
| `multiwa_calls_media_worker_deaths_total` | counter | — | deaths of the media server's worker; each one cut the audio of every call it carried, and the API restarts it |
| `multiwa_calls_recordings_privacy_checks_total` | counter | `result` | checks that the recordings storage refuses reads without credentials: `ok`, `not_private` (anyone can read the recordings), `check_failed` |
| `multiwa_calls_recording_uploads_total` | counter | `result` | recordings stored (`ok`), and not stored after their tries (`failed`: kept on the server for the next try) |
| `multiwa_calls_recorder_failures_total` | counter | `stage` | calls with recording on that went on unrecorded: the recorder did not `start`, or the `announcement` did not play |

```promql
# Share of the calls offered in the dashboard that agents answered (1 h)
sum(increase(multiwa_calls_dashboard_answers_total[1h])) / clamp_min(sum(increase(multiwa_calls_dashboard_rings_total[1h])), 1)

# Median speed of answer
histogram_quantile(0.5, sum by (le) (rate(multiwa_calls_dashboard_answer_seconds_bucket[1h])))
```

## Setup

1. Point Prometheus at the endpoints — see [`prometheus.yml`](https://github.com/ribato22/MultiWA/blob/main/docs/monitoring/prometheus.yml)
   (adjust the targets to your network/host:port).
2. Import [`grafana-dashboard.json`](https://github.com/ribato22/MultiWA/blob/main/docs/monitoring/grafana-dashboard.json) into Grafana
   (Dashboards → New → Import) and select your Prometheus data source.
3. `prometheus.yml` already loads [`alert-rules.yml`](https://github.com/ribato22/MultiWA/blob/main/docs/monitoring/alert-rules.yml) and points
   at an Alertmanager — run Alertmanager with [`alertmanager.yml`](https://github.com/ribato22/MultiWA/blob/main/docs/monitoring/alertmanager.yml)
   and replace the placeholder receiver with your sink (Slack, PagerDuty, a MultiWA
   webhook, …). Comment out the `alerting:` block if you only want rule evaluation.

## Alerting & SLOs

[`alert-rules.yml`](https://github.com/ribato22/MultiWA/blob/main/docs/monitoring/alert-rules.yml) ships rules for the failure modes that
actually took MultiWA down and were invisible until a human noticed:

| Alert | Fires when | Severity |
|---|---|---|
| `MultiWAApiDown` / `MultiWAWorkerDown` | scrape target unreachable | critical |
| `MultiWADiskAlmostFull` | under 10% of the filesystem of a directory the API writes to is free, for 5m | warning |
| `MultiWABackupStale` | the newest complete set of `scripts/backup.sh` is over 26 hours old, for 15m; quiet before the first backup | warning |
| `MultiWADependencyDown` | PostgreSQL or Redis has not answered the API for 2m | critical |
| `MultiWARedisMemoryAlmostFull` | Redis uses over 90% of its `maxmemory` for 5m; at the limit it refuses writes | warning |
| `MultiWAQueueStalled` | jobs have waited in a queue for 15m and none ran | critical |
| `WhatsAppAllProfilesDisconnected` | `multiwa_connected_profiles == 0` for 3m | critical |
| `WhatsAppProfileDisconnected` | a profile connected in the last 6 hours has been disconnected for 10m; it clears when the profile reconnects, or 6 hours after the drop. The sample Alertmanager config holds it back while every profile is down | warning |
| `WhatsAppSendingStalled` | a profile is connected, and for 15m every send tried **fails or times out** while none goes out (the "sending dead" incident); a quiet spell with nothing to send does not fire it | critical |
| `WhatsAppHighSendFailureRate` | send failure ratio > 20% for 10m (3 failures, below 10 sends in 10m) | warning |
| `WhatsAppSendsRefused` | the send gate refused a send for a daily cap or the cold circuit (any, in 15m) | warning |
| `WhatsAppSendTimeouts` | more than 2 sends ran past `SEND_TIMEOUT_MS` in 15m | warning |
| `WhatsAppIncomingNotSaved` | an incoming message was not saved after the 10 tries from its copy in the `inbound` queue (any, in 1h) | warning |
| `WebhookDeliveriesFailing` | webhook attempt failure ratio > 20% for 10m (3 failures, below 10 attempts in 10m) | warning |
| `WebhookEventsDropped` | a webhook event was given up on after its last attempt (any, in 1h) | warning |
| `HighHttpErrorRate` | 5xx ratio > 5% for 5m | warning |
| `HighHttpLatencyP95` | p95 latency > 1s for 10m | warning |
| `MultiWAGroupListDegraded` | the group list is served from the database fallback for 15m | warning |
| `MultiWAAcksDropped` | more than 10 delivery acks dropped in 15m, for 15m (outbound status frozen) | warning |
| `CallsMediaWorkerDied` | the call media server's worker died (any, in 15m) | critical |
| `CallRecordingsStoragePublic` | a privacy check found the recordings storage readable without credentials (any, in 1h) | critical |
| `CallRecordingUploadFailed` | a recording was not stored after its tries (any, in 1h) | warning |
| `CallRecorderFailed` | a call with recording on went on unrecorded (any, in 1h) | warning |

[`alert-rules.test.yml`](https://github.com/ribato22/MultiWA/blob/main/docs/monitoring/alert-rules.test.yml) tests the rules on made-up series:
`promtool test rules docs/monitoring/alert-rules.test.yml`. The release gate runs it.

Target **SLOs** (tune to your traffic): availability — < 1 % of requests return 5xx;
latency — p95 < 500 ms; WhatsApp — at least one profile connected and outbound sends
non-zero during business hours. The alert thresholds above are set to page on a burn,
not at the SLO boundary itself.

## Logs

The API and the worker log to stdout. `LOG_LEVEL`, and `LOG_FORMAT=json` for one
JSON object per line (Loki, Elasticsearch), are in
[docs/18](<configuration-reference.md#logging>). Every API response carries an
`X-Request-Id`, which is also the `reqId` of Fastify's log lines for that request.
With `SENTRY_DSN` set, errors also go to Sentry.

## Roadmap

Remaining observability follow-up: OpenTelemetry tracing.
