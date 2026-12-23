---
sidebar_position: 1
title: "Messaging"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/10-messaging.md
---

# Messaging

## Overview

Send and receive all types of WhatsApp messages.

---

## Message Types

All paths use the global `/api/v1` prefix (Docker default base URL: `http://localhost:3333/api/v1`).

| Type | Endpoint | Description |
|------|----------|-------------|
| Text | `POST /api/v1/messages/text` | Plain text messages |
| Image | `POST /api/v1/messages/image` | Images with caption |
| Video | `POST /api/v1/messages/video` | Videos with caption |
| Audio | `POST /api/v1/messages/audio` | Voice/audio files |
| Document | `POST /api/v1/messages/document` | Files/PDFs |
| Location | `POST /api/v1/messages/location` | Map locations |
| Contact | `POST /api/v1/messages/contact` | Contact cards |
| Poll | `POST /api/v1/messages/poll` | Interactive polls |

---

## Send Text

```bash
curl -X POST http://localhost:3333/api/v1/messages/text \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_KEY" \
  -d '{
    "profileId": "profile-123",
    "to": "628123456789",
    "text": "Hello from MultiWA!"
  }'
```

---

## Send Image

```bash
curl -X POST http://localhost:3333/api/v1/messages/image \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_KEY" \
  -d '{
    "profileId": "profile-123",
    "to": "628123456789",
    "url": "https://example.com/image.jpg",
    "caption": "Check this out!"
  }'
```

---

## Send Poll

```bash
curl -X POST http://localhost:3333/api/v1/messages/poll \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_KEY" \
  -d '{
    "profileId": "profile-123",
    "to": "628123456789",
    "question": "What is your favorite color?",
    "options": ["Red", "Blue", "Green"],
    "allowMultipleAnswers": false
  }'
```

---

## Phone Number Format

Both formats are accepted:

| Format | Example |
|--------|---------|
| Without suffix | `628123456789` |
| With suffix | `628123456789@c.us` |

For groups, use the full JID: `123456789-123456@g.us`

---

## Response

A send answers `201`:

```json
{
  "success": true,
  "messageId": "message-uuid",
  "conversationId": "conversation-uuid",
  "waMessageId": "true_628123456789@c.us_3EB0ABC",
  "status": "sent"
}
```

`messageId` is the message's id in MultiWA, and `waMessageId` its id in WhatsApp.
When the engine refuses the send, the answer is still `201`, with
`"success": false`, `"status": "failed"` and the reason in `error`. A profile
that is not connected answers `409` with `"error": "PROFILE_DISCONNECTED"`. A
queued send ([Durable Sending](#durable-sending-optional)) answers
`"status": "queued"` and has no `waMessageId` yet.

### Retrying a send safely

A send with no answer (a timeout, a dropped connection) may still have gone
out. Give each message an `Idempotency-Key` header of your own, such as a UUID,
and retry with the same key: within 24 hours, the retry sends nothing and gets
the first answer, with `Idempotent-Replayed: true`. The same key with a
different message is refused with `422`, and while the first request still runs
with `409`. See [Messages](<../api/api-specification.md#messages-messages>) for the
details.

```bash
KEY=$(uuidgen)   # one key per message: a retry sends the same one
curl -X POST http://localhost:3333/api/v1/messages/text \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_KEY" \
  -H "Idempotency-Key: $KEY" \
  -d '{
    "profileId": "profile-123",
    "to": "628123456789",
    "text": "Hello from MultiWA!"
  }'
```

---

## Send Gate (pacing & daily limit)

Every outbound send — direct API, automation, broadcast, scheduled, and bulk —
passes through a **per-profile send gate** that enforces anti-ban pacing:

| Profile field | Meaning | Default |
|---------------|---------|---------|
| `messageDelayMs` | Minimum delay between consecutive messages for the profile. The gate serializes sends per profile and waits out the remaining delay (block-and-wait). | `1500` |
| `dailyMessageLimit` | Daily outbound cap for the profile. `null` = unlimited. | `null` (unlimited) |
| `dailyMessageCount` | Messages sent so far in the current window (read-only). | `0` |
| `dailyResetAt` | When the counter next resets: midnight in the organization's time zone. | — |

Set `messageDelayMs` / `dailyMessageLimit` via `PUT /profiles/:id`. Each number is a whole number up to 2147483647. `null` turns a limit off (`dailyMessageLimit`, `coldDailyLimit`, `warmupStartPerDay`, `warmupRampDays`); a setting that always has a value (`messageDelayMs`, `messageDelayJitterMs`, `serviceWindowHours`, `warmupEnabled`, `engine`) answers `null` with a `400`.

When a profile reaches its `dailyMessageLimit`, further sends are rejected with
**HTTP 429**:

```json
{ "error": "DAILY_LIMIT_REACHED", "limit": 1000, "count": 1000, "resetAt": "2026-06-17T00:00:00+07:00" }
```

Counters reset daily at **midnight in the organization's time zone**: `Asia/Jakarta`
unless an owner or admin sets another in **Settings → Organization** or with
`PUT /organizations/current` (`timezone`, an IANA name such as `America/New_York`).
A new zone moves the next reset to its midnight. A warm-up counts its days in the
same zone.
A broadcast that meets a daily limit or the cold circuit pauses until the gate opens
again, then goes on by itself; a bulk batch stops (see [Broadcast](<../api/api-specification.md#broadcast-broadcast>)).

A send the WhatsApp engine has not finished after **`SEND_TIMEOUT_MS`** (60 s by
default) fails with **HTTP 504**, so the profile's next sends are not held behind it:

```json
{ "error": "SEND_TIMEOUT", "message": "The WhatsApp engine did not finish this send within 60000 ms. It may still be delivered, so a retry can send it twice.", "timeoutMs": 60000 }
```

The message is stored as `failed` and `message.failed` is emitted, but the engine
cannot take the send back: WhatsApp may still deliver it, so a retry can send it
twice. The gateway never retries one itself: with `DURABLE_SEND=true` it ends
`failed` without another attempt, and a broadcast counts it failed even when
`retryFailed` is on. It counts toward the daily limit only if it does go out later.

A send through the API (`POST /messages/text` and the other single-send routes)
waits its turn behind the profile's earlier sends for at most **`SEND_WAIT_MAX_MS`**
(`SEND_TIMEOUT_MS` by default). The gate estimates the wait when the send arrives:
the pacing still owed since the profile's last send, plus `messageDelayMs` and the
most `messageDelayJitterMs` can add for each send already waiting. A send that would
wait longer is refused at once with **HTTP 429**, and its message is stored as
`failed` with the code `SEND_QUEUE_FULL`:

```json
{ "error": "SEND_QUEUE_FULL", "message": "The profile's earlier sends would hold this one for about 75 s, longer than the 60 s a send through the API may wait", "retryInMs": 15000 }
```

The estimate leaves out how long the engine takes over the earlier sends. A send they
did hold longer than the bound is refused the same way when its turn comes, before it
reaches the engine.

Without the bound, a client or a proxy could give up on a held request and send it
again while the first one still went out. Sends that no request waits for (bulk,
broadcast, scheduled, automation replies, and every send with `DURABLE_SEND=true`)
wait their turn however long it takes, and so do OTPs.

Every 429 of the send gate carries a **`Retry-After`** header: the seconds until
`resetAt` (a daily limit), `retryAt` (the cold circuit) or `retryInMs` (a repeated
reply, a full queue) has passed.

A send the server stops in the middle of (a restart, a crash) leaves its message
`pending`. The process that runs the engines (the API, or the worker with
`ENGINE_HOST=worker`) fails such a message with the code `SEND_INTERRUPTED` when it
starts and each minute, once the message is 10 minutes old (twice `SEND_TIMEOUT_MS`,
if that is longer), with `message.failed` and the `message:outgoing` event, as any
failed send. A message pending for over an hour (one a server left long before, or
before the release that fails them) is failed the same way with no event, so that
no webhook speaks of an old send. It is not sent again, since it may already have
gone out. A send that
process is still working on is never failed this way, however long it waits for
its turn, and a queued message (`status: "queued"`) is left to its queue.

## Durable Sending (optional)

By default, `POST /messages/...` sends synchronously and returns the result
(`status: "sent"`). Set **`DURABLE_SEND=true`** to make sending durable:

- The API enqueues the send to a Redis-backed queue and returns **`201`** with
  `{ "success": true, "messageId": "<id>", "conversationId": "<id>", "status": "queued" }` immediately.
- An in-process consumer drains the queue and performs the actual send through the
  send gate. Jobs survive an API restart and are retried (3 attempts, exponential
  backoff) on transient failure.
- A send goes out once. A server that stops during the send itself, after the gate's
  wait, leaves the message `pending`: it then becomes `failed` with the code
  `SEND_INTERRUPTED`, and it is not sent again, since it may already have gone out.
- The final outcome surfaces via the message's `status` (`sent` / `failed`) and
  the `message.sent` / `message.failed` webhook events.
- The daily limit is still enforced synchronously where possible: an over-limit
  send is rejected with the same **`429 DAILY_LIMIT_REACHED`** before enqueue. In
  a rare race, a queued send can instead end as `status: "failed"` with a
  `message.failed` event.

With `ENGINE_HOST=worker`, every send is queued this way, and the worker sends
it instead of the API.

> Contract note: when sends are queued, send endpoints return `201` with
> `status: "queued"` rather than a synchronous `sent` result. Consumers should
> track delivery via `message.status` or webhook events. `OUTBOUND_SEND_CONCURRENCY`
> (default 10) tunes the API's consumer; the worker sends one at a time.
> Per-profile ordering and pacing are preserved regardless.

## Incoming Messages

The process that runs the engine (the API, or the worker with `ENGINE_HOST=worker`) saves each incoming message at once, then announces it: the `message` WebSocket event, the `message.received` webhook, a notification, and the automation rules.

- **Once per profile.** A message is stored once per profile, by its WhatsApp id. One that WhatsApp delivers twice is saved once, and nothing runs for it a second time.
- **Saved later rather than lost.** Before the save, a copy goes to the Redis queue `inbound`, due in 30 seconds. A saved message takes its copy out. One that was not saved, because the database refused it or the server stopped first, is saved from the copy, with up to 10 tries over about 43 minutes; its webhook and automation run then. A copy still in Redis survives a restart.
- **Without Redis**, a message is saved as before, without the copy, and the log says so.
- **Messages written on the phone.** A message the number sends from the phone, WhatsApp Desktop or another linked device is stored too, as outgoing and sent, in its chat, about 5 seconds after it went, so the dashboard shows the whole conversation (`message:outgoing`). Nothing else runs for it: no webhook, notification or automation. A message sent through MultiWA is stored once, as its send's own row. Status posts, broadcast lists and channel posts are not stored.

## Global Rate Limit

- **API throttle**: 120 requests/minute per route for each signed-in user and each API key (global `ThrottlerGuard`); a call that carries neither, such as signing in, counts against its client address. Behind a reverse proxy, set `TRUST_PROXY` to its address, or every signed-out client shares the proxy's.
- **Bulk API**: use `POST /api/v1/bulk/send` for high-volume sends — it routes
  through the same per-profile send gate (so `messageDelayMs` and the daily limit
  apply) plus its own configurable inter-message delay. A batch is stored, so it
  goes on after a restart.

---

[← Webhook Events](<../api/webhook-events.md>) · [Documentation Index](<../intro.md>) · [Groups →](<groups.md>)
