---
sidebar_position: 1
title: "API Specification"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/07-api-specification.md
---

# API Specification

> The tables below follow the controllers in `apps/api/src/**/*.controller.ts`: `pnpm check:api-contract` fails when a route is missing from them. For interactive exploration, use Swagger UI at `<API base host>:<API port>/api/docs`. The same OpenAPI 3 document, for code generators and API tools, is published at [ribato22.github.io/MultiWA/docs/openapi.json](https://ribato22.github.io/MultiWA/docs/openapi.json): change its server to yours.

## 7.1 Overview

| Property | Value |
|----------|-------|
| Base URL (Docker) | `http://localhost:3333/api/v1` |
| Base URL (local dev) | `http://localhost:3000/api/v1` |
| Swagger UI | `<API host>:<port>/api/docs` |
| OpenAPI document | `<API host>:<port>/api/docs-json`, or [the published copy](https://ribato22.github.io/MultiWA/docs/openapi.json) of the latest `main` |
| Global prefix | `api/v1` (from `app.setGlobalPrefix('api/v1')` in `apps/api/src/main.ts`) |
| Format | JSON |
| Auth | Bearer Token or `x-api-key` header |

All endpoint paths in this document are relative to the base URL. For example, `POST /messages/text` resolves to `POST http://localhost:3333/api/v1/messages/text` under the Docker default.

---

## 7.2 Authentication

### Bearer Token

```
Authorization: Bearer YOUR_JWT_TOKEN
```

Issued by `POST /auth/register` and `POST /auth/login`. Refresh with `POST /auth/refresh`.

### API Key

```
x-api-key: YOUR_API_KEY
```

The Swagger UI registers the API key under the `api-key` security scheme; the header name is lowercase `x-api-key`. Create keys in the dashboard, or with `POST /api-keys` while signed in: an API key cannot create another.

### API-key scopes

A key can carry a list of scopes. It then reaches only the routes that ask for one of them: a route that asks for a scope answers `403` to a key whose list lacks it, and a route that asks for none answers `403` to every key with a scope list. A key with no scope list, or with `*`, keeps full access. A scope only narrows a key: it still acts with its user's role (see Roles below), so `messages:write` on a viewer's key sends nothing.

| Scope (its name in the dashboard) | Routes it guards |
|---|---|
| `messages:read` (Read Messages) | `GET /conversations`, `GET /conversations/unread-count`, `GET /conversations/:id`, `GET /conversations/:id/messages`, `GET /messages/:id`, `GET /messages/profile/:profileId`, `GET /messages/conversation/:conversationId` and its `/load-older`, `GET /messages/schedule/:profileId` |
| `messages:write` (Send Messages) | every `POST /messages/...` (the sends, `schedule` and `otp` included), `DELETE /messages/:id`, `DELETE /messages/schedule/:id`; `PATCH /conversations/:id`, `PUT /conversations/:id/read`, `/archive`, `/unarchive`, `/mute` and `/pin`, `DELETE /conversations/:id`, `DELETE /conversations/:id/messages`; `POST /calls/:id/reply` and `POST /calls/:id/call-link` |
| `contacts:read` (Read Contacts) | `GET /contacts`, `GET /contacts/:id`, `GET /contacts/tags`, `GET /contacts/export/csv`, and the number checks `GET /contacts/profile/:profileId/validate/:phone` and `POST /contacts/profile/:profileId/validate`; a profile's groups: `GET /groups/profile/:profileId` and `GET /groups/:groupId` |
| `contacts:write` (Manage Contacts) | the other contact routes: `POST /contacts`, `PUT` and `DELETE /contacts/:id`, `POST` and `DELETE /contacts/:id/tags`, `POST /contacts/import`, `/contacts/import/csv` and `/contacts/sync/whatsapp`, `POST /contacts/profile/:profileId/save-to-whatsapp`, `DELETE /contacts/profile/:profileId/whatsapp/:phone`; and the other group routes: `POST /groups`, `PATCH /groups/:groupId`, its participants (`add`, `remove`, `promote`, `demote`), `leave`, and its invite link, read or revoked (the link lets anyone join) |
| `customers:read` (Read Customers) | every `GET /customers/...`: the search, a customer, a number's customers, the lookup and its preview, the history, the notes and the lookup settings |
| `customers:write` (Manage Customers) | the other customer routes: `POST /customers/links`, `POST /customers/links/:linkId/use`, `DELETE /customers/links/:linkId`, `PATCH` and `DELETE /customers/:id`, `POST /customers/:id/notes`, `PATCH` and `DELETE /customers/:id/notes/:noteId`, `PUT /customers/config` and `POST /customers/config/test` |
| `profiles:read` (Read Profiles) | `GET /profiles`, `GET /profiles/:id`, `GET /profiles/:id/status`, `GET /accounts/:accountId/profiles`, `GET /accounts/:accountId/profiles/:profileId`; and, together with `messages:read`, a `GET /conversations` without `profileId` and the `byProfile` of `GET /conversations/unread-count` |
| `profiles:write` (Manage Profiles) | `POST /profiles`, `PUT` and `DELETE /profiles/:id`, `POST /profiles/:id/connect` and `/disconnect`, `PUT /profiles/:id/calls-settings`, `POST`, `GET` and `DELETE /profiles/:id/calls-announcement`; under `/accounts/:accountId/profiles`: the create, the delete, `connect`, `disconnect` and `GET .../:profileId/qr`; and the pairing QR on the socket |
| `webhooks:read` (Read Webhooks) | `GET /webhooks`, `GET /webhooks/:id` (they show each webhook's signing secret and custom headers), `GET /webhooks/:id/deliveries` |
| `webhooks:write` (Manage Webhooks) | `POST /webhooks`, `PUT` and `DELETE /webhooks/:id`, `POST /webhooks/:id/test`, `POST /webhooks/:id/deliveries/:deliveryId/redeliver` |
| `broadcast:write` (Send Broadcasts) | `POST /broadcast`, `PUT` and `DELETE /broadcast/:id`, `POST /broadcast/:id/schedule`, `/start`, `/pause`, `/resume` and `/cancel`; `POST /bulk/send` and `POST /bulk/batch/:batchId/cancel`; and their reads: `GET /broadcast`, `GET /broadcast/:id` and its `/stats` and `/recipients`, `GET /bulk/batches`, `GET /bulk/batch/:batchId` |
| `recordings:read` (Read Recordings) | `GET /calls/:id/recording` |
| `recordings:delete` (Delete Recordings) | `DELETE /calls/:id/recording`, and, together with `profiles:write`, a `PUT /profiles/:id/calls-settings` that carries `retentionDays` |

`messages:write` also guards `POST /uploads/media`, the media to send.

Every other route asks for no scope, so a key with a scope list gets `403` on it: accounts (`/accounts` itself), API keys, AI, audit, automation, auto-replies and quick replies, the calls list, a call, the open count, the follow-up, Reject and the media status, statistics and templates. Use a key with no scope list for those. `scripts/api-key-scopes.snapshot.json` lists every route a key can call with what it asks for. On the socket, the pairing QR (`qr:update`) needs `profiles:write` too; the rest of the events need none ([WebSocket API](<websocket-api.md>)).

### Roles

Each organization member has one role. An API key acts with its user's role, at the time of each request.

| Role | May |
|---|---|
| `viewer` | read; their own account: sign-in and sign-out, password, preferences, sessions, 2FA, notifications, API keys, and deleting the account |
| `member` | as a viewer, plus send messages one at a time, upload media, work the chats (read, archive, pin, mute), schedule messages, handle calls (answer, follow-up, assign, reject, reply, call link), add and edit contacts and their tags, link numbers to customers and write their notes and tags, use the AI routes |
| `admin` | as a member, plus configure the organization, accounts, profiles, workspaces, broadcasts, automation, auto-replies, webhooks, templates, the knowledge base, groups, contact import and sync, send and cancel bulk batches, delete chats, delete customers and set the customer lookup, read webhooks and audit logs, export contacts, and manage members and viewers |
| `owner` | as an admin, plus manage admins |

A viewer's reads include the lookups that are `POST`s: a template preview, an automation test, a number check and a knowledge-base search. A few reads are for owners and admins only (webhooks, audit logs, the exports, a group's invite link, the auto-reply hooks' settings, call recordings, the calls media status, a profile's call announcement and the QR route): the notes under each section below say which.

The server-wide settings (`/settings/*`) are for the server's owner: the owner of the oldest organization. A role that may not call a route gets `403`. `scripts/api-roles.snapshot.json` lists each route's class; the CI checks it against the code.

---

## 7.3 Response Format

### Success Response

A response is the JSON of what was asked for, with no envelope around it: an object, or a list.

```json
{ "id": "0b6c1e1a-3f5a-4c1e-9a52-7d1f5c3e8b41", "displayName": "Sales", "status": "connected" }
```

A list that takes `limit` and `offset` answers a page at a time, skipping `offset` rows: a whole number from 0. A fraction is cut to its whole number, and a negative offset or one that is not a number reads as 0.

### Error Response

An error has its HTTP status, and a body with the status, a message and the status's name:

```json
{ "statusCode": 403, "message": "Resource not found in your organization", "error": "Forbidden" }
```

- On the routes of your workspaces' resources (profiles, contacts, conversations, calls and the like), an id outside your organization, or of nothing at all, is this `403`: the API does not say which.
- The customer routes (`/customers/...`) answer `404` instead, for an id outside your organization as for an id of nothing.
- A validation error (`400`) lists every problem in `message`.
- Some errors carry a code of their own in `error`: a send through a disconnected profile is `409` `PROFILE_DISCONNECTED`, and the send gate's `429` is `{ "error": "DAILY_LIMIT_REACHED", … }` without `statusCode`, with a `Retry-After` header in seconds (see [Messaging](<../features/messaging.md>)).
- A refusal with reasons is `409` `{ "message": "…", "reasons": ["…"] }`, from the call settings and the announcement (see [Calls](#calls-calls)).

---

## 7.4 Endpoints

The tables below mirror the `@Controller(...)` decorators in `apps/api/src/`. Use them as the authoritative endpoint list; if Swagger and this document diverge, Swagger wins.

### Auth (`/auth`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/auth/register` | Register an account, with its organization, and receive tokens. An optional `timezone`, the browser's IANA zone, becomes the organization's; one the server does not know leaves `Asia/Jakarta`. Open to the first user of a new server; after that it answers `403` unless [`ALLOW_REGISTRATION`](<../operations/configuration-reference.md#allow_registration>) is `true` |
| `GET` | `/auth/registration` | Whether registration is open: `{ "open": boolean }` (public) |
| `POST` | `/auth/login` | Log in and receive tokens. With 2FA on, it answers `{ "requires2FA": true, "twoFactorToken": "…" }` instead. After 20 wrong passwords for one email within 15 minutes, from any address, that email gets `429` `TOO_MANY_FAILED_SIGN_INS` until the 15 minutes are over; the right password clears the count |
| `POST` | `/auth/2fa/verify` | Finish a 2FA login: `{ "twoFactorToken", "token" }`, where `token` is an authenticator or backup code. An authenticator code is taken from the 30 seconds before or after too, and only once. The `twoFactorToken` lasts 5 minutes, allows 5 wrong codes and is spent by the right one; after that, `401` until the password is entered again. After 10 wrong codes for one user within 15 minutes, over any number of sign-ins, their codes get `429` `TOO_MANY_FAILED_SIGN_INS` until the 15 minutes are over |
| `POST` | `/auth/refresh` | Exchange refresh token for a new access token |
| `POST` | `/auth/logout` | Sign this device out, as `DELETE /auth/sessions/:id` does; your other devices stay signed in |
| `GET` | `/auth/me` | Get the current user |
| `PATCH` | `/auth/me` | Change your own name: `{ "name": "Ada Lovelace" }`, 1 to 100 characters, trimmed; an empty one gets `400`. Answers the user as `GET /auth/me` does |
| `GET` | `/auth/preferences` | Get user preferences |
| `PATCH` | `/auth/preferences` | Update notification preferences: the keys sent change, the others keep their values. Notification emails go only to a user whose `emailNotifications` is `true` |
| `POST` | `/auth/change-password` | Change the current user's password. Every other session is signed out, refresh tokens included |
| `POST` | `/auth/forgot-password` | Email a password reset link: `{ "email" }` (public). It answers `{ "email": true }` whether or not the address has an account, and sends an account one email a minute at most. `{ "email": false }`: the server sends no email (no SMTP) |
| `POST` | `/auth/reset-password` | Set a new password with a reset link: `{ "token", "password" }`, the token after `#token=` in the link and at least 12 characters (public). The link works once, for an hour, and every session of the user is signed out, refresh tokens included. A used, expired or unknown token answers `400` |
| `DELETE` | `/auth/account` | Delete the current user account (an owner's deletes their organization, and its profiles as `DELETE /profiles/:id` does: their sessions stop and their session files go; the server's owner gets `403` while other organizations use the server) |
| `POST` | `/auth/2fa/setup` | Begin 2FA enrollment |
| `POST` | `/auth/2fa/enable` | Confirm and enable 2FA |
| `POST` | `/auth/2fa/disable` | Disable 2FA: `{ "password" }`, the user's current password |
| `POST` | `/auth/2fa/backup-codes` | Generate new 2FA backup codes: `{ "password" }`, the user's current password |
| `GET` | `/auth/sessions` | List active sessions |
| `DELETE` | `/auth/sessions/:id` | Sign a device out: the session, the sessions its sign-in refreshed before, and its refresh tokens |
| `DELETE` | `/auth/sessions` | Revoke all sessions except current, with their refresh tokens |

**A forgotten password.** The dashboard's "Forgot password?" calls `POST /auth/forgot-password`, and the email links to `<ADMIN_URL>/auth/reset-password#token=…` ([`ADMIN_URL`](<../operations/configuration-reference.md#admin_url>)). Only the token's SHA-256 is stored, and the token rides in the link's fragment, which the browser sends to no server. A server without SMTP sends no email: an owner or admin makes the link in Settings → Team (`POST /organizations/members/:id/password-reset`) and sends it to the person. An owner locked out of such a server makes one on it: see [Troubleshooting](<../operations/deployment-docker.md#troubleshooting>).

### Health (`/health`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/health` | Liveness probe |
| `GET` | `/health/ready` | Readiness probe |

### Accounts (`/accounts`)

Every role reads, except the QR route, which is for owners and admins and also needs `profiles:write` on an API key with a scope list ([scopes](#api-key-scopes)). Owners and admins create, change and delete accounts, and create, delete, connect and disconnect their profiles.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/accounts` | List accounts |
| `POST` | `/accounts` | Create account |
| `GET` | `/accounts/:id` | Get account |
| `PUT` | `/accounts/:id` | Update account |
| `DELETE` | `/accounts/:id` | Delete account. From then on its routes answer `403`, as for an id that never was. Its profiles stay, in its workspace |
| `GET` | `/accounts/:accountId/profiles` | List profiles inside an account |
| `POST` | `/accounts/:accountId/profiles` | Create a profile in an account |
| `GET` | `/accounts/:accountId/profiles/:profileId` | Get profile (account-scoped) |
| `DELETE` | `/accounts/:accountId/profiles/:profileId` | Delete profile (account-scoped) |
| `POST` | `/accounts/:accountId/profiles/:profileId/connect` | Start WhatsApp connection |
| `POST` | `/accounts/:accountId/profiles/:profileId/disconnect` | Disconnect |
| `GET` | `/accounts/:accountId/profiles/:profileId/qr` | The QR to scan after Connect: `{ "qr": "data:image/png;base64,…", "status": "connecting" }`. `qr` is `null` until the engine has one, once the profile is connected, and when no connection is running. WhatsApp replaces the QR about every 20 seconds, so read it again or follow `qr:update` on the WebSocket ([WebSocket API](<websocket-api.md>)). The dashboard shows it on the profile's page |

### Profiles (`/profiles`) — flat alternative to the account-scoped routes

Every role lists and reads profiles, and their status. Owners and admins create, change, delete, connect and disconnect profiles, set their call settings, and upload, listen to or remove their announcement.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/profiles` | List profiles |
| `POST` | `/profiles` | Create profile |
| `GET` | `/profiles/:id` | Get profile |
| `PUT` | `/profiles/:id` | Update profile |
| `PUT` | `/profiles/:id/calls-settings` | The profile's call settings: `answerInDashboard`, `recording`, `retentionDays` (1-3650); 409 with `reasons` when one cannot be turned on |
| `POST` | `/profiles/:id/calls-announcement` | Upload the announcement callers hear before a recorded call (multipart `file`: mp3, wav, ogg, webm or m4a, at most 2 MB and 30 seconds; half a second more is allowed for encoders' padding) |
| `GET` | `/profiles/:id/calls-announcement` | The profile's announcement, to listen to |
| `DELETE` | `/profiles/:id/calls-announcement` | Remove the announcement (409 while recording is on; its file goes at a nightly sweep once it is an hour old) |
| `DELETE` | `/profiles/:id` | Delete profile |
| `POST` | `/profiles/:id/connect` | Start WhatsApp connection |
| `POST` | `/profiles/:id/disconnect` | Disconnect |
| `GET` | `/profiles/:id/status` | Get connection status |

> No `/profiles` route returns the QR either: after `POST /profiles/:id/connect` it arrives over the WebSocket as `qr:update` ([WebSocket API](<websocket-api.md>)), to the owners and admins that joined the profile.

A disconnected profile stays disconnected until it is connected again, across a restart of the API or the worker (a deploy too).

With `ENGINE_HOST=worker` the engine runs in the worker, and the API waits for its answer: 60 seconds to connect, 15 to disconnect, 5 for the status, and 60 for `POST /contacts/sync/whatsapp`. A worker that does not answer in time is a `504`, here and under `/accounts/:accountId/profiles/:profileId`.

### Messages (`/messages`)

Owners, admins and members send; deleting a stored message (`DELETE /messages/:id`) is for owners and admins.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/messages/text` | Send text message |
| `POST` | `/messages/otp` | Send an OTP with delivery-confirmed failover to a secondary channel |
| `POST` | `/messages/image` | Send image |
| `POST` | `/messages/video` | Send video |
| `POST` | `/messages/audio` | Send audio/voice |
| `POST` | `/messages/document` | Send document |
| `POST` | `/messages/location` | Send location |
| `POST` | `/messages/contact` | Send a contact card: the first of `contacts`, which holds at least one |
| `POST` | `/messages/reaction` | Send a reaction |
| `POST` | `/messages/reply` | Send a quoted reply |
| `POST` | `/messages/poll` | Send poll |
| `POST` | `/messages/typing` | Set typing presence: `state` is `composing` (the default), `recording`, or `available`, which clears it |
| `POST` | `/messages/mark-read` | Mark messages read |
| `POST` | `/messages/delete-for-everyone` | Delete message for everyone |
| `POST` | `/messages/schedule` | Schedule a message: a `type` of `text`, `image`, `video`, `audio` or `document`, its `content`, and a `scheduledAt` date in the future |
| `GET` | `/messages/schedule/:profileId` | List scheduled messages for a profile |
| `DELETE` | `/messages/schedule/:id` | Cancel a scheduled message |
| `GET` | `/messages/profile/:profileId` | List messages for a profile |
| `GET` | `/messages/conversation/:conversationId` | List messages in a conversation |
| `GET` | `/messages/media/:profileId/:file` | The file of a received photo, video, voice note or document, at the URL in its message's `content.url`. It needs a login or an API key with `messages:read`. Files received before this was added are in `content.url` itself, as a `data:` URL |
| `GET` | `/messages/conversation/:conversationId/load-older` | Fetch older messages from WhatsApp and persist them |
| `GET` | `/messages/:id` | Get a single message |
| `DELETE` | `/messages/:id` | Delete a message locally |

Message lists answer at most 500 rows per request (`limit`).

A scheduled message's `content` is, for a `text`, the text or `{ "text": "..." }`, and for media `{ "url" or "base64", "caption", "mimetype" }`, with a document's `filename`. Content its type cannot send, such as a text without its text or an image without its `url` or `base64`, is a `400`.

A scheduled message is `pending` until it is due, `sending` while it goes out, then `sent` or `failed`, and `cancelled` once cancelled. Only a `pending` one can be cancelled: `DELETE /messages/schedule/:id` answers `400` once it is `sending`. It is sent once even when two API servers run. A message still `sending` after 10 minutes (or twice `SEND_TIMEOUT_MS`, if that is longer) was left by a server that stopped in the middle of the send. It becomes `failed`, and it is not sent again, because it may already have gone out.

> **Disconnected profile.** The endpoints that deliver a message (`text`, `image`, `video`, `audio`, `document`, `location`, `contact`, `reaction`, `reply`, `poll`) answer **`409 Conflict`** when the profile has no live WhatsApp connection, instead of reporting success:
>
> ```json
> { "statusCode": 409, "error": "PROFILE_DISCONNECTED", "message": "Profile is not connected; the message was not sent" }
> ```
>
> The message is stored with `status: "failed"` and a `message.failed` event is emitted. Nothing is retried automatically, so reconnect the profile and send again. `POST /messages/otp` does not return the 409: it fails over to its secondary channel, or answers `502 OTP_DELIVERY_FAILED` when no channel delivers. Bulk batches, broadcasts and scheduled messages record the message as `failed` instead of returning an error. With `DURABLE_SEND=true` a send is enqueued instead and retried a bounded number of times before it ends `failed` (see [Durable Sending](<../features/messaging.md#durable-sending-optional>)).

> **Idempotency-Key.** The same endpoints take an optional `Idempotency-Key` header: a key of your own for the message, such as a UUID, of 1 to 255 printable ASCII characters (bare, or quoted as the IETF draft writes it). Sent again with a key the same caller used within 24 hours, a request sends nothing and gets the first request's answer, with the header `Idempotent-Replayed: true`. The caller is the API key the request came with, or the user signed in to the dashboard, within the organization: another caller's key of the same name is another key. Use a new key for each message, and the same one to retry a send whose answer you did not get, after a timeout or a dropped connection: the message goes out once.
>
> - The key with a different request, another body or another endpoint, is refused with **`422 Unprocessable Entity`** and `"error": "IDEMPOTENCY_KEY_REUSED"`. Such a request is no retry but a mistake in the client, and a retry would not fix it; 422 is the status the IETF Idempotency-Key draft gives it, and keeps 409 for the next case.
> - While the first request with the key has not finished, another one is refused with **`409 Conflict`** and `"error": "IDEMPOTENCY_KEY_IN_USE"`: send it again later.
> - A `4xx` answer to the first request, such as a validation error, `409 PROFILE_DISCONNECTED` or a `429`, is not kept: nothing was sent, so the key can be used again. A `5xx` answer, such as `504 SEND_TIMEOUT`, is kept, as the message may have gone out: to send it anyway, use a new key.
> - A request without the header is handled as before. `POST /messages/otp` does not take the header.

> **Wait bound.** The same endpoints answer **`429 Too Many Requests`** with `"error": "SEND_QUEUE_FULL"` at once when the profile's earlier sends would hold the send longer than `SEND_WAIT_MAX_MS` (`SEND_TIMEOUT_MS`, 60 s, by default), or when its turn comes, if they did hold it longer. Nothing was sent, and the message is stored as `failed`. Send it again after the `Retry-After` header's seconds. See [Send Gate](<../features/messaging.md#send-gate-pacing--daily-limit>).

> **Send timeout.** The same endpoints answer **`504 Gateway Timeout`** with `"error": "SEND_TIMEOUT"` when the WhatsApp engine has not finished the send after `SEND_TIMEOUT_MS` (60 s by default). The message is stored as `failed` and `message.failed` is emitted, but WhatsApp may still deliver it, so a retry can send it twice. See [Send Gate](<../features/messaging.md#send-gate-pacing--daily-limit>).

> **Why a message failed.** A failed message keeps the reason in `metadata.failure`, which `GET /messages/:id` and the message lists return:
>
> ```json
> { "failure": { "code": "DAILY_LIMIT_REACHED", "reason": "The profile's daily message limit was reached", "at": "2026-12-12T08:00:00.000Z" } }
> ```
>
> `code` is one of: a send-gate code (`DAILY_LIMIT_REACHED`, `COLD_DAILY_LIMIT_REACHED`, `COLD_CIRCUIT_OPEN`, `REPEAT_SUPPRESSED`, `SEND_QUEUE_FULL`, `SEND_TIMEOUT`); `MEDIA_URL_REFUSED` or `MEDIA_URL_UNAVAILABLE` (a media URL MultiWA would not fetch, or could not); `PROFILE_DISCONNECTED`; `INVALID_REQUEST`; `ENGINE_ERROR` (the engine refused the send or threw, and `reason` is its error); `SEND_INTERRUPTED` (a send whose server stopped during it: it may have gone out, so it is not sent again; see [Send Gate](<../features/messaging.md#send-gate-pacing--daily-limit>)); or `ACK_ERROR` (WhatsApp reported the message failed after it was sent). The message's other metadata is kept. A message that went out after all, such as a timed-out send that WhatsApp delivered later, keeps its `failure` but has the newer status. Messages that failed before this was added have no `failure`.

### Bulk Messaging (`/bulk`)

Every role reads batches. Sending a batch and cancelling one are for owners and admins. An API key with a scope list needs `broadcast:write` for every bulk route, the reads included. A member sends one message at a time ([Messages](#messages-messages)).

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/bulk/send` | Send bulk messages with variables |
| `GET` | `/bulk/batches` | List batches |
| `GET` | `/bulk/batch/:batchId` | Get batch status |
| `POST` | `/bulk/batch/:batchId/cancel` | Cancel batch |

A batch's `batchId` is yours to choose, at most 100 characters, or made for you. Each profile keeps its own batches, so another profile's batch of the same id is neither read nor cancelled; a batch whose id is still running gets `409`. `POST /bulk/send` answers `404` unless the profile is connected.

A batch is stored with the profile and sent one message after another, so a restart does not lose it: it goes on from the next message. The message a restart cut off as it was sent is not sent again, since it may have gone out, and the batch lists it as `cancelled`. A finished batch is dropped after 24 hours.

A failed message carries the code of its failure, as a message's `metadata.failure` does ([why a message failed](#messages-messages)). A daily limit or the cold circuit of the send gate (`DAILY_LIMIT_REACHED`, `COLD_DAILY_LIMIT_REACHED` or `COLD_CIRCUIT_OPEN`) stops the batch, as `stopOnError` does after any failure. A finished batch is not cancelled (`400`).

### Broadcast (`/broadcast`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/broadcast` | Create a broadcast campaign |
| `GET` | `/broadcast` | List a profile's broadcasts (`?profileId=`), the newest first: `?status=`, and `?limit=` (1 to 100) with `?offset=` to page; without `limit`, every one |
| `GET` | `/broadcast/:id` | Get broadcast |
| `PUT` | `/broadcast/:id` | Update broadcast |
| `DELETE` | `/broadcast/:id` | Delete broadcast |
| `POST` | `/broadcast/:id/schedule` | Schedule broadcast |
| `POST` | `/broadcast/:id/start` | Start broadcast immediately |
| `POST` | `/broadcast/:id/pause` | Pause broadcast |
| `POST` | `/broadcast/:id/resume` | Resume broadcast |
| `POST` | `/broadcast/:id/cancel` | Cancel broadcast |
| `GET` | `/broadcast/:id/stats` | Broadcast delivery stats |
| `GET` | `/broadcast/:id/recipients` | Broadcast recipient list, in the broadcast's order with each one's status: `?status=`, `?limit=` (1 to 500, default 50) and `?offset=`. Answers `{ recipients, total, limit, offset }` |

A broadcast's `message` is `{ "type": "text", "text": "..." }`, or an `image`, `video`, `audio` or `document` `type` with its `url`, a `text` caption and a document's `filename`. `{{name}}` and `{{phone}}` in the text are filled in for each recipient: the contact's name (else its WhatsApp name, else the number) and the number; any other `{{variable}}` is sent as it is. `POST /broadcast/:id/schedule` takes a `scheduledAt` date in the future: another gets `400`.

A broadcast's answers carry its definition (`recipients` as sent), `status`, `settings` and `stats`, not the list of numbers it sends to once started: read that, page by page, with `GET /broadcast/:id/recipients`.

A broadcast's `stats` count its recipients: `total`, `pending`, `sent` and `failed` as the broadcast tried them, and `delivered` and `read` from WhatsApp's receipts for the messages it sent. A queued send that fails later counts as failed. `sent` includes the delivered ones, and `delivered` the read ones. Each recipient is sent the message at most once, even when two API servers resume a running broadcast: a restart during a send skips that recipient rather than send it again.

A daily limit or the cold circuit of the send gate (`DAILY_LIMIT_REACHED`, `COLD_DAILY_LIMIT_REACHED` or `COLD_CIRCUIT_OPEN`) pauses a broadcast instead of failing the recipients it has left. It becomes `paused`, with the gate's code in `pauseReason` and, in `resumeAt`, when the gate opens again: the next midnight in the organization's time zone after a daily limit, the circuit's `retryAt` after the cold circuit. It then goes on by itself from the recipient the gate refused, which counts as neither sent nor failed, and pauses again if the gate still refuses. `POST /broadcast/:id/resume` goes on sooner and `/cancel` ends it. A broadcast a person paused has neither field and waits for a resume.

`GET /broadcast/:id/recipients` lists the recipients in the broadcast's order, 50 at a time by default and at most 500 (`limit`, `offset`). Each one has `index`, `phone`, `messageId`, `attemptedAt` and a `status`:

| `status` | Meaning |
|---|---|
| `pending` | Still to come. For a broadcast not started, the list is the recipients it would send to now |
| `sent`, `delivered`, `read` | Sent, then delivered and read as WhatsApp's receipts say |
| `failed` | Not sent. `failure` says why: `{ code, reason }`, as a failed message keeps it |
| `unknown` | None will come: the broadcast ended before it, a restart cut its send, or it ran before recipients were recorded |

`?status=` returns only the recipients with that status.

### Groups (`/groups`)

Every role lists and reads groups. Everything else is for owners and admins, the invite link included: `GET /groups/:groupId/invite-link` is a read that only they may make.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/groups/profile/:profileId` | List groups for a profile |
| `GET` | `/groups/:groupId` | Get group info |
| `POST` | `/groups` | Create group |
| `PATCH` | `/groups/:groupId` | Update group |
| `POST` | `/groups/:groupId/participants/add` | Add participants |
| `POST` | `/groups/:groupId/participants/remove` | Remove participants |
| `POST` | `/groups/:groupId/participants/promote` | Promote to admin |
| `POST` | `/groups/:groupId/participants/demote` | Demote from admin |
| `POST` | `/groups/:groupId/leave` | Leave group |
| `GET` | `/groups/:groupId/invite-link` | Get invite link |
| `POST` | `/groups/:groupId/invite-link/revoke` | Revoke invite link |

A profile that is not connected answers `404`, and so does a group it does not know. WhatsApp not answering in time gives `504`, and any other failure `400` with its reason.

### Conversations (`/conversations`)

An API key needs `messages:read` for the reads and `messages:write` for the changes.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/conversations` | List a profile's conversations (`?profileId=`), or without `profileId` those of every profile `GET /profiles` lists for you, the latest first (`limit` up to 100, `offset`; `search` keeps those whose name, contact or number holds the text; `status` and `assignee`, below, keep those of the team inbox's status or assignee) |
| `GET` | `/conversations/unread-count` | Unread messages across the org (`count`), and per profile (`byProfile`) |
| `GET` | `/conversations/:id` | Get conversation |
| `GET` | `/conversations/:id/messages` | List messages in conversation, in time order: the newest `limit` (50 by default, at most 500), with `hasMore`. `before`, the id of one of its messages, pages back from it; any other id is a `400` |
| `PATCH` | `/conversations/:id` | Set the team-inbox status (`open`, `pending`, `snoozed`, `resolved`) or the assignee |
| `PUT` | `/conversations/:id/read` | Mark the chat read: its unread count goes to 0, and the messages the customer wrote become `read`. A message sent to the customer keeps its status |
| `PUT` | `/conversations/:id/archive` | Archive |
| `PUT` | `/conversations/:id/unarchive` | Unarchive |
| `PUT` | `/conversations/:id/mute` | Mute |
| `PUT` | `/conversations/:id/pin` | Pin |
| `DELETE` | `/conversations/:id` | Delete conversation, with its messages |
| `DELETE` | `/conversations/:id/messages` | Clear messages in conversation |

A conversation's `status` is `open` (it needs an answer), `pending` (it waits for the customer), `snoozed` (it is open again at `snoozedUntil`) or `resolved`. A message from the customer opens it again, whatever its status. `PATCH /conversations/:id` takes `status`, `snoozedUntil` (with `snoozed` only, and required with it: a time in the future) and `assignedUserId`; `assignedUserId: null` unassigns the chat, and an assignee must be an active owner, admin or member of the organization, who gets a notification unless they took the chat themselves. It answers the chat's `id`, `profileId`, `status`, `snoozedUntil`, `assignedUserId` and `assignedUser` (`id`, `name`), and is for owners, admins and members; a viewer gets `403`. In the list, `assignee` is a user's id, `me` or `unassigned`.

The list without `profileId` is the dashboard's "All numbers": the chats of every number of your organization in one list, ordered by their last message across numbers, with the same filters, search and paging. Each of its rows also carries its number, `profile` (`id`, `displayName`, `phoneNumber`). It covers exactly the profiles `GET /profiles` lists for the caller, so an API key with a scope list needs `profiles:read` as well as `messages:read` for it; a key without `profiles:read` gets `403`, and still lists one profile's chats with `?profileId=`. `GET /conversations/unread-count` answers `{ count, byProfile }`, where `byProfile` maps the id of each profile that has unread messages to how many it has; a key without `profiles:read` gets `{ count }` only.

### Calls (`/calls`)

Incoming WhatsApp calls, stored per profile and published as the `call.received`, `call.answered`, `call.rejected`, `call.ended` and `call.updated` [webhook events](<webhook-events.md>); a call's recording sends `call.recording.ready` when it is stored and `call.recording.deleted` when it is deleted.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/calls` | List calls of a profile, newest first (`profileId` required; filters `outcome`, `followUp`, `from` (caller JID or phone number, e.g. `628111000111`), `since` (ISO 8601 date); paging `limit` 1-100, `cursor`) |
| `GET` | `/calls/open-count` | Open call follow-ups across the org |
| `GET` | `/calls/media/status` | Readiness of answering calls in the dashboard and of recording them: the media server, the recordings storage and every profile of the organization (owner or admin) |
| `GET` | `/calls/:id` | Get a call |
| `PATCH` | `/calls/:id` | Update the follow-up status (`open`, `in_progress`, `done`) or the assignee |
| `POST` | `/calls/:id/reject` | Reject a call that is still ringing |
| `POST` | `/calls/:id/reply` | Send a text to the caller (default: the profile's `callReplyMessage`) |
| `POST` | `/calls/:id/call-link` | Create a WhatsApp call link (`voice` / `video`) and send it to the caller |
| `GET` | `/calls/:id/recording` | The call's recording, `audio/webm` (owner or admin; HTTP Range; `?download=1` as an attachment; audited) |
| `DELETE` | `/calls/:id/recording` | Delete the call's recording (owner or admin) |

`reply` and `call-link` send a WhatsApp message to the caller, so they behave like a send from `/messages`:

- **API-key scope.** An API key with an explicit scope list needs `messages:write` (*Send Messages*) for them, and gets `403` without it. Keys with no scopes or with `*`, and JWT logins, skip this check. The reads, `PATCH` and `reject` ask for no scope, so a key with a scope list gets `403` on them.
- **Send gate.** The text goes through the profile's send gate (see [Messaging](<../features/messaging.md>)): it waits out the pacing delay and can be refused with `429` and a code in the body. `DAILY_LIMIT_REACHED` and `REPEAT_SUPPRESSED` (the same text to the same caller within a minute, by default) can happen at any time; `COLD_DAILY_LIMIT_REACHED` and `COLD_CIRCUIT_OPEN` only once the service window has closed. An incoming call opens the service window (`serviceWindowHours`, 24 hours by default) the way an incoming message does, so answering a recent call is a reply, not cold outreach. With `DURABLE_SEND=true` or `ENGINE_HOST=worker` the text is queued instead (the `message` in the response has `status: "queued"`), and a delivery failure arrives as a `message.failed` webhook.

Other errors of the call actions:

| Status | When |
|--------|------|
| `409` | `reject`: the call is not ringing any more. Any action: the profile is not connected. `call-link`: the engine cannot create call links (Baileys) |
| `422` | `reply` or `call-link` for a group call |
| `502` | The text to the caller was not sent, or WhatsApp returned no call link |
| `504` | `reject` or the creation of the call link: WhatsApp did not answer in time (about 30 seconds) |

**Auto-reject.** A profile with `autoRejectCalls` on (set with `PUT /profiles/:id`) rejects a ringing call at once (`rejectedBy` is `auto`). A non-blank `autoRejectCallMessage` is then sent to the caller, also when the reject failed because the caller had already hung up. That reply goes through the same send gate and is sent at most once per caller per 24 hours; it is never sent for a group call or for a call known only from its call log. A reply the gate refuses or the engine fails to send is not retried and does not use up the 24 hours, so the caller's next call can try again.

**Recordings.** A call answered in the dashboard on a profile with `recording` on is recorded from before the profile's announcement, in stereo: left the caller, right what the caller heard. A call answered with video is recorded with its pictures too: the caller full frame, the agent's camera in a corner while it is on. When the recorder does not start or the announcement does not play, the call goes on unrecorded. A recording is stored when its call ends ([`call.recording.ready`](<webhook-events.md#call-recording-events>)). Each call in `GET /calls` and `GET /calls/:id` has `recording`: `null`, or the recording's facts:

- `id`, `mimeType` (`audio/webm`, or `video/webm` for a call answered with video), `durationSec`, `bytes`, `announcementPlayed`, `createdAt`;
- `partial`: it may end before its call did (cut short by a restart, a recorder that did not stop cleanly, or a write that failed);
- once its file is deleted, `deletedAt` and `deleteReason` (`admin` or `retention`). The row stays as evidence.

The audio itself:

- **Owner or admin only**, on a call of their organization. An API key with an explicit scope list needs `recordings:read` to play or download and `recordings:delete` to delete. Such a key also needs `profiles:write` for `PUT /profiles/:id/calls-settings`, the announcement routes and deleting a profile (`DELETE /profiles/:id`, `DELETE /accounts/:accountId/profiles/:profileId`, which delete its recordings too), and `recordings:delete` as well to change `retentionDays` (a shorter period deletes recordings). Keys with no scopes or with `*` skip these checks.
- **`GET /calls/:id/recording`** answers `200`, or `206` for a `Range: bytes=…` request, with `Accept-Ranges: bytes` and `Cache-Control: private, no-store`.
  - Only one range is served: a list is answered whole. A range past the end is `416`.
  - `?download=1` adds `Content-Disposition: attachment`.
  - Every read is audited (`call.recording.play`, `call.recording.download`, with the IP and user agent) before its first byte: once every 10 minutes per user, address, user agent, recording and action, whatever range it asks for, so a player's seeks do not flood the audit log and no range escapes it. A request that cannot be audited is refused with `503`.
  - A `HEAD` answers the same headers without the audio, and is audited as a read.
  - `404` when the call has no recording, it was deleted, its file is missing, or it is stored in another location than this server uses now (see [Call recordings](<../operations/configuration-reference.md#call-recordings>)). `503` while the recordings storage is not configured, or when it does not answer (try again).
- **`DELETE /calls/:id/recording`** deletes the file and answers `{ callId, recordingId, deletedAt }`. It is audited as `call.recording.delete` and sends the `call.recording.deleted` webhook. A recording already deleted is `404`, and one stored in another location `409`; while the recordings storage is not configured, the answer is `503`.
- **A browser player** cannot point an `<audio>` element at this route: the route needs the `Authorization` (or `x-api-key`) header. Fetch the file with the header, then play what was fetched.

**The answers.** Dates are ISO 8601 strings.

| Route | Answer |
|-------|--------|
| `GET /calls` | `{ calls, nextCursor }`: a page of calls, newest first. Pass `nextCursor` as `cursor` for the next page; it is `null` on the last one |
| `GET /calls/open-count` | `{ count }` |
| `GET /calls/:id`, `PATCH /calls/:id`, `POST /calls/:id/reject` | the call |
| `POST /calls/:id/reply` | `{ call, message }`: the call, and the message sent (`success`, `messageId`, `conversationId`, `status`, and `waMessageId` once it went out) |
| `POST /calls/:id/call-link` | `{ call, message, link }` |
| `GET /calls/media/status` | the readiness (below) |
| `GET /calls/:id/recording` | the audio (above) |
| `DELETE /calls/:id/recording` | `{ callId, recordingId, deletedAt }` |
| `PUT /profiles/:id/calls-settings` | `{ profileId, answerInDashboard, recording, retentionDays, announcement }`, the settings as stored |
| `POST /profiles/:id/calls-announcement` | `{ profileId, announcement: { mimeType, durationSec } }` |
| `GET /profiles/:id/calls-announcement` | the audio, with its stored `Content-Type` |
| `DELETE /profiles/:id/calls-announcement` | `{ profileId, announcement: null }` |

A call:

| Field | Meaning |
|-------|---------|
| `id`, `profileId`, `waCallId` | MultiWA's id of the call, its profile, and WhatsApp's id of the call |
| `fromJid` | The caller: `628111000111@s.whatsapp.net`, or an `@lid` id when WhatsApp hides the number |
| `isVideo`, `isGroup`, `direction` | `direction` is `incoming` |
| `outcome` | `ringing`, `answered` (in the dashboard), `missed`, `rejected`, `answered_elsewhere` or `unknown` |
| `rejectedBy` | `auto`, `agent` or `device`, for a rejected call |
| `startedAt`, `endedAt` | When it started ringing, and when it stopped; for an answered call, when the conversation ended |
| `followUp`, `assignedUserId`, `assignedUser` | The follow-up (`open`, `in_progress` or `done`), and who it is assigned to (`{ id, name }`) |
| `answeredByUserId`, `answeredBy`, `answeredAt` | The agent who answered it in the dashboard (`{ id, name }`), once `outcome` is `answered` |
| `endedBy`, `endReason`, `talkSeconds` | How an answered call ended: by the `agent`, the `caller` or the `server`; `hangup`, `caller_hangup`, `agent_lost`, `media_failed`, `time_limit` or `server_restart`; and the talk time in seconds (`null` when not known) |
| `autoReplySentAt` | When the auto-reject reply was sent |
| `conversationId`, `conversation` | The caller's chat (`{ id, name }`), once there is one |
| `metadata` | Details, such as the call links sent |
| `recording` | `null`, or the recording's facts (above) |
| `createdAt`, `updatedAt` | |

`PATCH /calls/:id` takes `followUp` and `assignedUserId`; `assignedUserId: null` unassigns the call, and an assignee must be an active owner, admin or member of the organization. It, `reject`, `reply` and `call-link` are for owners, admins and members; a viewer gets `403`. The media status, the recordings, the call settings and the announcement are for owners and admins.

`GET /calls/media/status` (owner or admin) answers the media server's readiness, its recordings storage, and each profile of the organization:

```json
{
  "server": {
    "enabled": true,
    "worker": "up",
    "port": 40000,
    "engineHost": "api",
    "activeSessions": 0,
    "videoCalls": { "active": 0, "max": 2 },
    "recordings": { "storage": "local", "configured": true, "problem": null, "lastCheck": { "at": "2026-11-03T02:30:00.000Z", "ok": true } }
  },
  "profiles": [
    { "profileId": "0b6c1e1a-3f5a-4c1e-9a52-7d1f5c3e8b41", "name": "Sales", "answerInDashboard": true, "recording": false, "retentionDays": 90, "announcement": null, "ready": true, "reasons": [], "video": true }
  ]
}
```

- `server.enabled` is `true` when `CALLS_MEDIA_ENABLED=true` and the engines run in the API (`ENGINE_HOST` is not `worker`); `worker` is `up` or `down`; `port` is `null` while disabled; `engineHost` must be `api` for answering in the dashboard; `activeSessions` counts the organization's calls connecting or connected in the dashboard; `videoCalls.active` counts those of them answered with video, and `videoCalls.max` is the server's cap (`CALLS_MAX_VIDEO_CALLS`), shared with every organization.
- `server.recordings`: `storage` is `local` or `s3`; `configured: false` with `problem` naming the missing or refused setting; `lastCheck` is the last check that the storage refuses reads without credentials (its `reason` when it failed: `storage_not_private`, `storage_check_failed`, or `recordings_storage_unset` from the nightly check while no storage is configured).
- Each profile has its call settings, `ready`, the `reasons` it is not ready, and `video`: whether its video calls are answered with video now (ready, and its WhatsApp Web can).

Turning `answerInDashboard` on answers `409` with `reasons` when the profile is not ready: `engine_host_worker`, `media_disabled`, `media_server_down`, `auto_reject_on`, `profile_not_connected`, `engine_not_supported`, and those of its WhatsApp Web page: `not_ready`, `web_calling_disabled`, `voip_stack_unavailable`, `module_missing`, `hooks_missing`, `not_prepared` and `page_error`. [Calls answered in the dashboard](<../features/calls.md#troubleshooting>) says what each one means.

Turning `recording` on answers `409` with `reasons` when it cannot be on:

- `no_announcement`;
- `recordings_storage_unset` (see [Call recordings](<../operations/configuration-reference.md#call-recordings>));
- `storage_not_private`: the storage serves its files without credentials, and recording is turned off on every profile;
- `storage_check_failed`: the check proved nothing; try again.

A `true` sent for a setting that is already on (`recording` or `answerInDashboard`) is left as it is, without a check, so a form may send every field. `DELETE /profiles/:id/calls-announcement` answers `409` (`recording_on`) while recording is on.

The announcement upload answers `413` past 2 MB, `415` for another format or a file that cannot be read, `422` past 30 seconds (counted from the audio itself: an mp3's frames, a wav's samples; half a second more is allowed for encoders' padding) or for a file that does not say how long it is (a browser recording, for one), and `503` while two other announcements are being read or the recordings storage does not answer (as `GET /profiles/:id/calls-announcement` does then). It answers `400` without a file, and `409` (`recordings_storage_unset`) while the recordings storage is not configured. A new announcement replaces the profile's previous one, whose file, like a removed one's, goes at a nightly sweep once it is an hour old.

### Contacts (`/contacts`)

Owners, admins and members add and edit contacts and tags; deleting, importing, syncing and exporting, and saving contacts to or deleting them from the WhatsApp address book, are for owners and admins. Every role may validate numbers.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/contacts` | List contacts |
| `GET` | `/contacts/tags` | A profile's tags (`?profileId=`), each with how many contacts carry it, the most used first (at most 500) |
| `POST` | `/contacts` | Create contact |
| `GET` | `/contacts/:id` | Get contact |
| `PUT` | `/contacts/:id` | Update contact. A number another contact of the profile has answers `409` |
| `DELETE` | `/contacts/:id` | Delete contact |
| `POST` | `/contacts/import` | Import contacts |
| `POST` | `/contacts/import/csv` | Import contacts from CSV: a header row with a `phone` column (or `nomor`, `number`, `whatsapp`, `hp`), and `name` and `tags` (separated by `;`) if wanted. A CSV with no such column answers `400`; a row whose number has no digits is counted as failed |
| `GET` | `/contacts/export/csv` | Export contacts as CSV. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return starts with `'`, so a spreadsheet shows it as text instead of running it as a formula |
| `POST` | `/contacts/:id/tags` | Add tags |
| `DELETE` | `/contacts/:id/tags` | Remove tags |
| `GET` | `/contacts/profile/:profileId/validate/:phone` | Check a phone number's format and normalize it. WhatsApp is not asked: `onWhatsApp` is always `null` |
| `POST` | `/contacts/profile/:profileId/validate` | The same check for a batch of numbers |
| `POST` | `/contacts/sync/whatsapp` | Sync contacts from WhatsApp |
| `POST` | `/contacts/profile/:profileId/save-to-whatsapp` | Save a contact into the WhatsApp account addressbook (whatsapp-web-js only) |
| `DELETE` | `/contacts/profile/:profileId/whatsapp/:phone` | Delete a contact from the WhatsApp account addressbook (whatsapp-web-js only) |

Contact lists answer at most 1000 rows per request (`limit`), and a bulk validation takes at most 1000 numbers.

### Customers (`/customers`)

The guide, with the lookup contract and an example endpoint: [Customers](<../features/customers.md>).

A customer is an ID in the organization's own system, linked to WhatsApp numbers. Every role reads, but for the preview of an ID that is not linked yet, which owners, admins and members make. Owners, admins and members link numbers, write notes and change tags; a note is changed by its author, an owner or an admin. Owners and admins delete customers and change the lookup settings. Another organization's customer, link or note answers `404`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/customers` | Search by ID (prefix), linked number or name (`q`); `page`, `pageSize` (at most 100) |
| `GET` | `/customers/config` | The lookup settings: `idLabel`, `lookupUrl`, `hasSecret`, `timeoutMs`, `configured` (the secret is never sent) |
| `PUT` | `/customers/config` | Change the lookup settings: an empty `lookupUrl` turns the lookup off, an omitted `secret` keeps it, an empty one clears it (owner or admin) |
| `POST` | `/customers/config/test` | One lookup of an `externalId` with the saved settings, bypassing the cache (owner or admin) |
| `GET` | `/customers/lookup` | Preview the lookup of an `externalId` that is not linked yet; stores nothing (owner, admin or member). At most 30 a minute for each user, or for each API key when the request came with one; past that, `429` "Too many lookups, try again shortly" |
| `GET` | `/customers/by-phone/:phone` | The customers linked to a number, its default first |
| `POST` | `/customers/links` | Link a number to a customer ID (`externalId`, `phone`): `201` with a new link, `200` with one that existed |
| `POST` | `/customers/links/:linkId/use` | Make a link its number's default |
| `DELETE` | `/customers/links/:linkId` | Remove a link; the customer, its notes and tags stay |
| `GET` | `/customers/:id` | A customer with its links, tags, manual fields and 20 newest notes |
| `PATCH` | `/customers/:id` | Change `tags`; `displayName` and `manualFields` only while no lookup is configured (else `409`) |
| `DELETE` | `/customers/:id` | Delete a customer with its links and notes (owner or admin) |
| `GET` | `/customers/:id/lookup` | The live lookup: `ok`, `not_found`, `unavailable` or `not_configured` (`refresh=true` skips the minute's cache) |
| `GET` | `/customers/:id/history` | The organization's one-to-one chats and calls with the customer's numbers, newest first (`limit` at most 50) |
| `GET` | `/customers/:id/notes` | The notes, newest first (`page`, `pageSize` at most 100) |
| `POST` | `/customers/:id/notes` | Add a note (`body`, 1 to 2000 characters) |
| `PATCH` | `/customers/:id/notes/:noteId` | Edit a note: its author, an owner or an admin |
| `DELETE` | `/customers/:id/notes/:noteId` | Delete a note: its author, an owner or an admin |

### Templates (`/templates`)

A profile's template names are unique: a create, a rename or a duplicate to a name in use answers `409`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/templates` | Create template |
| `GET` | `/templates` | List templates |
| `GET` | `/templates/:id` | Get template |
| `PUT` | `/templates/:id` | Update template |
| `DELETE` | `/templates/:id` | Delete template |
| `POST` | `/templates/:id/preview` | Render preview with variables |
| `POST` | `/templates/:id/duplicate` | Duplicate template under `name` |

### Webhooks (`/webhooks`)

Owner and admin only, reads included (they carry the signing secret). A key with `webhooks:read` reads each webhook's signing secret and custom headers.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/webhooks` | Create webhook: `profileId`, `url`, `events` (at least one) and `headers` |
| `GET` | `/webhooks` | List a profile's webhooks (`?profileId=`, required) |
| `GET` | `/webhooks/:id` | Get webhook |
| `PUT` | `/webhooks/:id` | Update webhook: `url`, `events` (at least one), `headers`, `enabled`. A field left out keeps its value; a `null` is a `400` |
| `DELETE` | `/webhooks/:id` | Delete webhook |
| `POST` | `/webhooks/:id/test` | Send a test event, as a delivery is sent: signed, through the same checks, and logged. Answers `{ success, message }` |
| `GET` | `/webhooks/:id/deliveries` | The webhook's delivery attempts, the latest first, as long as the log keeps them ([`WEBHOOK_LOG_RETENTION_DAYS`](<../operations/configuration-reference.md#webhook_log_retention_days>)): `?limit=` (1 to 100, default 50) and `?cursor=` (the `nextCursor` of the previous page). Answers `{ deliveries, nextCursor }`; a delivery has `id`, `event`, `statusCode` (`null` when no answer came), `success`, `response` (the first 1,000 characters of the answer, or the error), `payload` as logged, `redeliverable` and `createdAt` |
| `POST` | `/webhooks/:id/deliveries/:deliveryId/redeliver` | Send a delivery's event and payload again, once, to the webhook's URL and headers as they are now: signed, and logged as a new attempt. Answers `{ success, statusCode, response }`. A `409` when the log did not keep the payload in full ([`WEBHOOK_LOG_PAYLOAD_MAX_BYTES`](<../operations/configuration-reference.md#webhook_log_payload_max_bytes>)) |

`headers` maps header names to values a request can carry: a name of letters, digits and `-`, `_`, `.` and the like, and a value on one line in Latin-1 (no line breaks, no characters beyond `ÿ`). Anything else gets `400`, since every delivery with it would fail. A delivery logs the first 64 KB of the target's answer and reads no further.

> **Removed:** the legacy global `/hooks` registry has been retired. Use the
> organization-scoped `/webhooks` endpoints above — they sign every delivery with
> an HMAC `X-MultiWA-Signature` header and are isolated per tenant.

### Automation (`/automation`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/automation` | Create automation flow |
| `GET` | `/automation` | List automation flows |
| `GET` | `/automation/:id` | Get flow |
| `PUT` | `/automation/:id` | Update flow |
| `DELETE` | `/automation/:id` | Delete flow |
| `PUT` | `/automation/:id/toggle` | Toggle active flag |
| `POST` | `/automation/:id/test` | Test a flow with sample input |
| `GET` | `/automation/:id/stats` | Flow execution stats |
| `POST` | `/automation/reorder` | Reorder the profile's flows (an id that is not one of them: `404`, nothing changes) |

### Auto-reply (`/autoreply`)

Every role lists and reads the rules and the quick replies. Owners and admins create, change, toggle and delete them, configure the two hooks, and read the hooks' settings (`GET /autoreply/webhook-reply/:profileId` and `GET /autoreply/ai-hook/:profileId`); a profile's own settings leave the hooks out.

A message gets one answer at most: the automation rules first; a message none of them answered goes to the reply webhook, then to the AI hook, and the first reply sent ends it. Neither hook answers in a group or in a chat that has an assignee. The AI hook answers text with the server's `OPENAI_API_KEY`; a profile sets its prompt and model, and its knowledge base gives the AI its best matches for the message. The bodies, the webhook's request and answer, and the defaults are in [12 - Automation](<../features/automation.md#auto-reply>).

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/autoreply/quick-replies` | Create a quick reply (a shortcut the profile already has: `409`) |
| `GET` | `/autoreply/quick-replies` | List quick replies |
| `PUT` | `/autoreply/quick-replies/:id` | Change a quick reply's shortcut, title or message (a shortcut the profile already has: `409`) |
| `DELETE` | `/autoreply/quick-replies/:id` | Delete a quick reply |
| `POST` | `/autoreply` | Create an auto-reply rule |
| `GET` | `/autoreply` | List auto-reply rules |
| `GET` | `/autoreply/:id` | Get rule |
| `PUT` | `/autoreply/:id` | Update rule |
| `DELETE` | `/autoreply/:id` | Delete rule |
| `PUT` | `/autoreply/:id/toggle` | Toggle active flag |
| `POST` | `/autoreply/webhook-reply` | Set the profile's reply webhook |
| `GET` | `/autoreply/webhook-reply/:profileId` | Get the reply webhook |
| `POST` | `/autoreply/ai-hook` | Set the profile's AI hook: on or off, prompt, model |
| `GET` | `/autoreply/ai-hook/:profileId` | Get the AI hook |

### AI (`/ai` and `/ai/knowledge`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/ai/status` | AI provider status |
| `POST` | `/ai/complete` | Generic completion; `model` one of [`OPENAI_ALLOWED_MODELS`](<../operations/configuration-reference.md#openai_allowed_models>), `maxTokens` at most [`OPENAI_MAX_TOKENS`](<../operations/configuration-reference.md#openai_max_tokens>) |
| `POST` | `/ai/auto-reply` | Generate an auto-reply suggestion |
| `POST` | `/ai/sentiment` | Sentiment scoring |
| `POST` | `/ai/translate` | Translate text |
| `POST` | `/ai/knowledge/:profileId/text` | Ingest text into the knowledge base |
| `GET` | `/ai/knowledge/:profileId` | List knowledge documents |
| `DELETE` | `/ai/knowledge/:id` | Delete a knowledge document |
| `POST` | `/ai/knowledge/:profileId/search` | Search the knowledge base |

### API Keys (`/api-keys`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api-keys` | List API keys |
| `POST` | `/api-keys` | Create API key (signed in; a request made with an API key gets `403`): `{ "name", "permissions"?, "expiresInDays"? }`, where each permission is one of the scopes above or `*` (`400` otherwise) |
| `DELETE` | `/api-keys/:id` | Revoke API key |

### Settings (`/settings`)

The server's owner only (the owner of the oldest organization).

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/settings/storage` | Get storage settings, secrets masked, with `inEffect` (the storage in use since the API started, its `source`, `database` or `env`, and the `problem` that kept the saved one out) and `restartNeeded` |
| `PUT` | `/settings/storage` | Update storage settings: they apply when the api and the worker restart, and move no files. A storage they could not use is refused (`400`) |
| `POST` | `/settings/storage/test` | Test storage configuration |
| `GET` | `/settings/smtp` | Get SMTP settings |
| `PUT` | `/settings/smtp` | Update SMTP settings |
| `POST` | `/settings/smtp/test` | Test SMTP configuration |

### Uploads (`/uploads`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/uploads/media` | Upload media for use in messages |

`POST /uploads/media` takes one file as `multipart/form-data`: an image, a video or audio up to 16 MB, a document up to 20 MB. A larger file gets `413`. Any other type, a body that is not multipart, or a malformed one gets `400`.

### Statistics (`/statistics`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/statistics/dashboard` | Dashboard summary: the organization's profiles (`total`, `connected`), messages (`total`, `today`, from midnight in the organization's time zone), contacts and broadcasts; with `profileId`, those of that profile only |
| `GET` | `/statistics/messages` | Message totals |
| `GET` | `/statistics/messages/trend` | Message volume trend |
| `GET` | `/statistics/contacts` | Contact stats |
| `GET` | `/statistics/broadcasts` | Broadcast stats, over every broadcast of the profile: `total`, `byStatus`, the `messages` sent, delivered and failed, `deliveryRate`, and the 5 most recent |
| `GET` | `/statistics/automations` | Automation stats |
| `GET` | `/statistics/response-time` | How long customers wait for an answer, in seconds: `averageResponseTime`, `medianResponseTime`, `percentile95`, and `byHour` (hours in UTC). A customer's turn starts with their message after one of yours, in a chat that is not a group, and your next message that did not fail answers it. `answered` counts the turns timed, `unanswered` those still waiting. Each figure is `null` when there is nothing to time |

`startDate` and `endDate` take an ISO 8601 date or date and time; one that is not a date gets `400`, as does a `granularity` other than `hour`, `day` or `week`. The dashboard counts the profiles of the caller's organization and their messages, contacts and broadcasts; a `profileId` of another organization gets `403`.

### Audit (`/audit`)

Owners and admins only.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/audit/logs` | List the organization's audit log entries, newest first, filtered by `userId`, `resourceType`, `resourceId`, `startDate`, `endDate`, and `action`, a prefix such as `auth` or `profile.` |
| `GET` | `/audit/summary` | The organization's entries over the last `days` (1 to 3650, 30 by default), counted by action, by category and by day |
| `GET` | `/audit/actions` | Audit action catalog |

Every read is of the caller's organization, which comes from the token, never from the request. `startDate` and `endDate` take an ISO 8601 date or date and time; one that is not a date gets `400`. `/audit/logs` answers `limit` entries (1 to 1000, 50 by default) from `offset` (a whole number from 0).

The API writes an entry for each request that changes something, and for the two exports that hand out data in bulk: `GET /contacts/export/csv` (`contact.export`) and `GET /account/export` (`auth.account_export`). Other reads write none.

### Notifications (`/notifications`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/notifications` | List notifications, kept for [`NOTIFICATION_RETENTION_DAYS`](<../operations/configuration-reference.md#notification_retention_days>) (30 days) |
| `GET` | `/notifications/unread-count` | Unread count |
| `PATCH` | `/notifications/:id/read` | Mark a notification read |
| `PATCH` | `/notifications/read-all` | Mark all read |
| `DELETE` | `/notifications/:id` | Delete one |
| `DELETE` | `/notifications` | Delete all |
| `GET` | `/notifications/push/vapid-key` | Web Push VAPID public key |
| `GET` | `/notifications/push/subscriptions` | List push subscriptions |
| `POST` | `/notifications/push/subscribe` | Register a push subscription; its endpoint must be an `https` URL on a public host (400 otherwise) |
| `POST` | `/notifications/push/unsubscribe` | Remove a push subscription |
| `POST` | `/notifications/push/test` | Send a test push notification |

### Organizations (`/organizations`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/organizations/current` | Get current organization |
| `PUT` | `/organizations/current` | Update current organization (owner or admin). `timezone`, an IANA name (`400` for one the server does not know), sets when its profiles' daily limits reset and the hours its automation rules see. It keeps `settings.customers` whatever `settings` it is sent: only `PUT /customers/config` changes it |
| `GET` | `/organizations/members` | List members |
| `POST` | `/organizations/members` | Add a member: `{ email, name, role? }`, with `role` one of `admin` (the owner only), `member` (the default) or `viewer`. Answers the member with a `temporaryPassword` to sign in with. An email already in use gets `400` |
| `PUT` | `/organizations/members/:id/role` | Change member role |
| `DELETE` | `/organizations/members/:id` | Remove member |
| `POST` | `/organizations/members/:id/password-reset` | Make a member's password reset link: `{ "token", "expiresAt" }`. The link, `<dashboard>/auth/reset-password#token=<token>`, works once, for an hour, and replaces the member's previous one. The team rules hold: an admin makes a member's or a viewer's, the owner an admin's too; nobody makes the owner's or their own |

### Workspaces (`/workspaces`)

Every role reads. Owners and admins create, change and delete workspaces.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/workspaces` | List workspaces |
| `POST` | `/workspaces` | Create workspace: `name`, and a `slug`, made from the name when omitted (`409` when the organization uses it) |
| `GET` | `/workspaces/:id` | Get workspace |
| `PUT` | `/workspaces/:id` | Update workspace: `name`, `slug` (`409` when the organization uses it) and `description`, each when given; an empty `name` or `slug` gets `400` |
| `DELETE` | `/workspaces/:id` | Delete workspace, and its profiles as `DELETE /profiles/:id` does: their sessions stop and their session files go |

### GDPR (`/account`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/account/export` | Export the caller's own data (user, sessions, notifications, push subscriptions, audit log) and the organization's profiles, messages (the newest 10000), contacts, automations and customers (with their links, notes and tags). Owners and admins only |
| `DELETE` | `/account/delete` | Delete account and personal data. The body is `{ "password": "..." }`, the user's current password; a wrong one gets `400`. The organization stays, so an owner gets `403`: an owner deletes their account with `DELETE /auth/account`, which deletes the organization too. The organization's audit log keeps the user's rows, no longer linked to them, and records the erasure |

---

## 7.5 Example: Send Bulk with Variables

Bulk sends are for owners and admins: the key must be an owner's or an admin's, and, with a scope list, carry `broadcast:write`.

```bash
curl -X POST http://localhost:3333/api/v1/bulk/send \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{
    "profileId": "profile-123",
    "messages": [
      {
        "chatId": "628123456789@c.us",
        "type": "text",
        "content": { "text": "Hello {name}!" },
        "variables": { "name": "John" }
      },
      {
        "chatId": "628987654321@c.us",
        "type": "text",
        "content": { "text": "Hello {name}!" },
        "variables": { "name": "Jane" }
      }
    ],
    "options": {
      "delayBetweenMessages": 5000,
      "randomizeDelay": true
    }
  }'
```

---

[← Engine Abstraction](<../architecture/engine-abstraction.md>) · [Documentation Index](<../intro.md>) · [WebSocket API →](<websocket-api.md>)
