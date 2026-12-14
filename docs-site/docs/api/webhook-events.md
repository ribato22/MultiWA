---
sidebar_position: 3
title: "Webhook Events"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/09-webhook-events.md
---

# Webhook Events

## Overview

MultiWA delivers real-time events to your HTTP endpoints via webhooks.

---

## Configuration

All paths use the API base URL described in [API Specification](<api-specification.md#71-overview>): Docker default is `http://localhost:3333/api/v1`.

### Create a Webhook

A webhook belongs to one profile. Create it with `POST /api/v1/webhooks`:

```bash
curl -X POST http://localhost:3333/api/v1/webhooks \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{
    "profileId": "profile-123",
    "url": "https://your-server.example.com/webhook",
    "events": ["message.received", "connection.ready"]
  }'
```

`events` lists event names; there is no wildcard. Subscribe to each event you need (see [Event Types](#event-types)). A name that is not on that list is refused with `400 Bad Request`.

The URL must reach a public address. A loopback, private or reserved address is refused with `400`: `Webhook target address is not allowed` for an IP address, or `Webhook target resolves to a blocked address` for a host name. A server that delivers to services on its own network (n8n, Chatwoot, a LAN host) sets [`WEBHOOK_ALLOW_PRIVATE_TARGETS`](<../operations/configuration-reference.md#webhook_allow_private_targets>) to `true`; link-local and cloud metadata addresses stay refused.

MultiWA generates the signing secret itself; a `secret` field in the request is ignored. The response is the created webhook, and its `secret` field is the key for [HMAC Verification](#hmac-verification). `GET /api/v1/webhooks/:id` returns it again.

---

## Event Types

| Event | Trigger |
|-------|---------|
| `message.received` | Incoming message |
| `message.sent` | Outgoing message confirmed |
| `message.delivered` | Message delivered (✓✓) |
| `message.read` | Message read (blue ✓✓) |
| `message.failed` | Message delivery failed |
| `connection.qr` | New QR code generated |
| `connection.ready` | WhatsApp connected |
| `connection.disconnected` | WhatsApp disconnected |
| `call.received` | An incoming call started ringing |
| `call.answered` | An agent answered a ringing call in the dashboard |
| `call.rejected` | A ringing call was rejected: automatically, by an agent, or on the phone |
| `call.ended` | A ringing call stopped ringing without being rejected (missed, answered on another device, or unknown), or a call answered in the dashboard ended |
| `call.updated` | The call changed after that: its outcome was settled later, or its follow-up status or assignee changed |
| `call.recording.ready` | A call's recording is stored, after its call ended |
| `call.recording.deleted` | A call's recording was deleted: by an admin, or at the end of its profile's retention period |

---

## Payload Format

```json
{
  "event": "message.received",
  "profileId": "profile-123",
  "timestamp": "2026-02-05T10:00:00.000Z",
  "data": {
    "profileId": "profile-123",
    "id": "5f0c9a2e-8a4b-4c1e-9d3f-2b7e6a1c0d94",
    "from": "628123456789@s.whatsapp.net",
    "body": "Hello!",
    "type": "text",
    "hasMedia": false,
    "timestamp": "2026-02-05T09:59:58.000Z",
    "conversationId": "c2d4e6f8-1a3b-4c5d-8e7f-9a0b1c2d3e4f"
  }
}
```

### Incoming messages

`message.received` is sent once per WhatsApp message: a message WhatsApp delivers twice is stored once, and nothing is sent for it again. A message the server could not save at once (the database was away, or the server stopped) is saved from its copy in Redis within about 43 minutes, and its `message.received` comes then ([Incoming Messages](<../features/messaging.md#incoming-messages>)). A message the number writes on the phone or another linked device sends no webhook: it is stored as outgoing, and shows in the dashboard.

### Failed messages

`message.failed` says why in `data.code`, beside the `error` text it always carried:

```json
{
  "event": "message.failed",
  "timestamp": "2026-12-12T08:00:00.000Z",
  "profileId": "profile-123",
  "data": {
    "profileId": "profile-123",
    "messageId": "5f0c6a3e-8d1b-4b7e-9a51-2f4d0c9e7b10",
    "to": "628123456789@s.whatsapp.net",
    "type": "text",
    "error": "Client not ready",
    "code": "ENGINE_ERROR"
  }
}
```

The codes are listed under [Messages](<api-specification.md#messages-messages>). The message keeps the same code, with the reason in words, in `metadata.failure`. A failure that WhatsApp reports after the send (`ACK_ERROR`) updates the message but sends no `message.failed`.

### Call events

An incoming WhatsApp call produces `call.received`, `call.answered`, `call.rejected`, `call.ended` and `call.updated`; subscribe to them by name, like any other event. All five carry the same `data`: the call as it stands when the event is sent.

```json
{
  "event": "call.ended",
  "profileId": "profile-123",
  "timestamp": "2026-10-26T03:00:31.250Z",
  "data": {
    "profileId": "profile-123",
    "callId": "0b6c1e1a-3f5a-4c1e-9a52-7d1f5c3e8b41",
    "waCallId": "3A9F1C5E7B2D4086A1C3E5F70912B4D6",
    "from": "628123456789@s.whatsapp.net",
    "isVideo": false,
    "isGroup": false,
    "direction": "incoming",
    "outcome": "missed",
    "rejectedBy": null,
    "startedAt": "2026-10-26T03:00:00.000Z",
    "endedAt": "2026-10-26T03:00:31.000Z",
    "followUp": "open",
    "assignedUserId": null,
    "answeredByUserId": null,
    "answeredAt": null,
    "endedBy": null,
    "endReason": null,
    "talkSeconds": null
  }
}
```

| Field | Meaning |
|-------|---------|
| `callId` | MultiWA's id for the call, the one `/calls/:id` takes |
| `waCallId` | The engine's id for the call |
| `from` | The caller as a chat JID, in the form MultiWA stores chats under: `<number>@s.whatsapp.net` (never `@c.us`), or `<id>@lid` when WhatsApp hides the number and it could not be resolved |
| `isVideo`, `isGroup` | Video call; group call |
| `direction` | Always `incoming` |
| `outcome` | `ringing`; `answered` (answered in the dashboard); `missed`; `rejected`; `answered_elsewhere` (answered on another device of the account); `unknown` (it stopped ringing and the engine could not tell how) |
| `rejectedBy` | Who rejected the call: `auto` (the profile's auto-reject), `agent` (the API or the Calls page), `device` (the phone). `null` unless `outcome` is `rejected` |
| `startedAt`, `endedAt` | ISO 8601; `endedAt` is `null` while the call rings |
| `followUp` | `open` (the default), `in_progress` or `done`. An `open` call becomes `done` by itself once it is answered in the dashboard or known to have been answered on another device |
| `assignedUserId` | The user the call is assigned to, or `null` |
| `answeredByUserId` | The agent who answered the call in the dashboard, or `null` |
| `answeredAt` | When WhatsApp connected that agent (ISO 8601), or `null` |
| `endedBy` | For a call answered in the dashboard: `agent`, `caller` or `server`; else `null` |
| `endReason` | For a call answered in the dashboard: `hangup`, `caller_hangup`, `agent_lost`, `media_failed`, `time_limit` or `server_restart`; else `null` |
| `talkSeconds` | For a call answered in the dashboard: its talk time in seconds; else `null` |

**When each event is sent**

- `call.received`: a call started ringing (`outcome` is `ringing`).
- `call.answered`: an agent answered the call in the dashboard (`outcome` is `answered`).
- `call.rejected`: a ringing call was rejected.
- `call.ended`: a ringing call stopped ringing without being rejected; `outcome` is `missed`, `answered_elsewhere` or `unknown`. A call still ringing after `CALL_RING_TIMEOUT_MS` (90 seconds by default) ends as `unknown`. For a call answered in the dashboard it comes when the call is over, with `endedBy`, `endReason` and `talkSeconds`.
- `call.updated`: any change after that. WhatsApp's call log settles an `unknown` outcome (to `missed`, `rejected` or `answered_elsewhere`), or the follow-up status or the assignee changes, through the API or the Calls page. An agent's reply or call link also moves `open` to `in_progress`.

What the engine reports decides which event carries the final outcome (see [Engine Abstraction](<../architecture/engine-abstraction.md#calls>)), so read `outcome` rather than the event name:

- Auto-rejected: `call.received`, then `call.rejected` with `rejectedBy: "auto"`.
- Missed on whatsapp-web.js, which cannot tell how a call ended: `call.received`, `call.ended` with `outcome: "unknown"`, and moments later `call.updated` with `outcome: "missed"`, once WhatsApp's call log arrives.
- Missed on Baileys: `call.received`, then `call.ended` with `outcome: "missed"` when the call rang out. A caller who hangs up first ends as `unknown`, and Baileys reports no call log to settle it.
- Answered in the dashboard: `call.received`, `call.answered`, then `call.ended` with `outcome: "answered"` when it is over. A restart of MultiWA ends it with `endReason: "server_restart"`: a normal stop sends its `call.ended` as it shuts down, with the talk time up to then; a crash leaves it to the next start, which sends it with `talkSeconds: null` (unknown).

A call still ringing when MultiWA restarts skips part of this: it is closed as `unknown` at the next start, without a `call.ended`, and stays `unknown`, since an engine passes on only the call log of a call it saw ringing since it last connected.

**Deduplicating.** A delivery is retried when your endpoint fails or times out, and call events carry no event id, so the same event can arrive twice. A call gets at most one `call.received`, at most one `call.answered`, and at most one of `call.rejected` and `call.ended`, so `callId` plus the event name identifies those. `call.updated` can follow several times for one call, even with the same `outcome` (a follow-up or assignee change), so do not deduplicate it on `outcome`. Every event carries the whole call: keep the newest, and read `GET /calls/:id` when the order matters, since a retried delivery can arrive after a later event of the same call.

### Call recording events

`call.recording.ready` and `call.recording.deleted` name the recording, never its audio (that is fetched through `GET /calls/:id/recording`).

`call.recording.ready` comes once a call's recording is stored: within about a minute of the call's end; after a restart, once the server is up again; or, when the storage did not take it, at a later start or night:

```json
{
  "event": "call.recording.ready",
  "profileId": "profile-123",
  "timestamp": "2026-11-01T09:12:40.512Z",
  "data": {
    "profileId": "profile-123",
    "callId": "0b6c1e1a-3f5a-4c1e-9a52-7d1f5c3e8b41",
    "recordingId": "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
    "durationSec": 184,
    "bytes": 1478201,
    "partial": false
  }
}
```

`partial: true`: the recording may end before its call did: a restart cut the call short, its recorder did not stop cleanly, or a write to its file failed. A recording is stored once, so `recordingId` identifies the event.

`call.recording.deleted`:

```json
{
  "event": "call.recording.deleted",
  "profileId": "profile-123",
  "timestamp": "2026-10-31T19:30:02.120Z",
  "data": {
    "profileId": "profile-123",
    "callId": "0b6c1e1a-3f5a-4c1e-9a52-7d1f5c3e8b41",
    "recordingId": "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
    "reason": "retention",
    "deletedAt": "2026-10-31T19:30:02.000Z"
  }
}
```

`reason` is `admin` (`DELETE /calls/:id/recording`) or `retention` (the nightly job, past the profile's `retentionDays`). A recording is deleted once, so `recordingId` identifies the event.

---

## HMAC Verification

Every delivery is signed with the webhook's `secret` (returned when you [create the webhook](#create-a-webhook)). Verify the signature over the **raw request body** (the exact bytes MultiWA sent), not a re-serialized object:

```javascript
const crypto = require('crypto');

// Capture the RAW request body so the HMAC matches byte-for-byte. MultiWA signs
// the exact bytes it sends, so verify against the raw body — a re-serialized
// object (JSON.stringify(req.body)) is NOT guaranteed to match.
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

function verifyWebhook(rawBody, signature, secret) {
  const expected =
    'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const got = signature || '';
  return expected.length === got.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got));
}

// In your handler
app.post('/webhook', (req, res) => {
  const signature = req.headers['x-multiwa-signature'];
  if (!verifyWebhook(req.rawBody, signature, 'your-secret')) {
    return res.status(401).send('Invalid signature');
  }
  // Process event...
});
```

---

## Delivery & Retry

Webhook delivery is **durable**: events are enqueued to a BullMQ queue and
delivered by the worker, so deliveries survive an API restart and a slow or failing
endpoint never blocks the WhatsApp pipeline. Each delivery is signed with
`X-MultiWA-Signature: sha256=<hmac>` and carries `X-MultiWA-Event`. A 30s per-request
timeout applies.

Failed deliveries (non-2xx, network error, or timeout) are retried with BullMQ
exponential backoff: 10 attempts, waiting 1 minute after the first failure and
twice as long after each next one, so a target that is down for a night still gets
the event when it is back:

| Attempt | Approx. time after the first |
|---------|------------------------------|
| 1 | Immediate |
| 2 | 1 minute |
| 3 | 3 minutes |
| 4 | 7 minutes |
| 5 | 15 minutes |
| 6 | 31 minutes |
| 7 | about 1 hour |
| 8 | about 2 hours |
| 9 | about 4 hours |
| 10 | about 8.5 hours |

[`WEBHOOK_RETRY_ATTEMPTS`](<../operations/configuration-reference.md#webhook_retry_attempts>) and
[`WEBHOOK_RETRY_DELAY_MS`](<../operations/configuration-reference.md#webhook_retry_delay_ms>) change
the policy; up to 2.4.0 it was 5 attempts over about 7.5 minutes. After the last failed
attempt the job enters the BullMQ failed state. A delivery that waits for its next attempt
can arrive after a later event.
Every attempt (success or failure) writes a `WebhookLog` row, so the rows for a webhook
give the full delivery history.
A row keeps the first 64 KB of the target's answer, and the attempt reads no more of it.
A test from the dashboard (`POST /webhooks/:id/test`) is signed, sent and logged as a
delivery is, as event `test`.

### Delivery log and redelivery

**Webhooks → Deliveries** in the dashboard lists a webhook's attempts, the latest first:
the event, the HTTP status or the error, and when. **Redeliver** sends an attempt's event
and payload again, once, to the webhook's URL and headers as they are now, signed and
logged as a new attempt, and says what the target answered. Use it for an event whose
last attempt failed, after the target is back. The API has the same:
`GET /webhooks/:id/deliveries` and `POST /webhooks/:id/deliveries/:deliveryId/redeliver`
([API](<api-specification.md#webhooks-webhooks>)). A redelivery has a new
`timestamp` and the same `data`, so deduplicate on the ids in `data`.

The log keeps each attempt for
[`WEBHOOK_LOG_RETENTION_DAYS`](<../operations/configuration-reference.md#webhook_log_retention_days>)
(30 by default). It can send again only a payload it kept in full: one whose message text
[`WEBHOOK_LOG_PAYLOAD_MAX_BYTES`](<../operations/configuration-reference.md#webhook_log_payload_max_bytes>)
cut (512 characters by default), or a payload it did not keep (`0`), is refused with
`409`, and the dashboard shows why.

> Payload logging: the worker honours `WEBHOOK_LOG_PAYLOAD_MAX_BYTES` (default 512;
> `0` omits the payload; `-1` keeps it in full) to control how much of each event
> body is persisted in `WebhookLog`.

---

[← WebSocket API](<websocket-api.md>) · [Documentation Index](<../intro.md>) · [Messaging →](<../features/messaging.md>)
