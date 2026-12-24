---
sidebar_position: 3
title: "Configuration Reference"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/18-configuration-reference.md
---

# Configuration Reference

Complete documentation of environment variables for MultiWA Gateway.

Under Docker Compose, the API and the worker read every variable in the `.env` next to the compose file. Where the compose file sets a variable itself under `environment:`, such as `DATABASE_URL` built from `DB_PASSWORD`, its value wins. The dashboard reads none: its settings are baked in when its image is built ([Admin UI](#admin-ui-nextjs)). The sections say which process reads a variable where that matters: the API, the worker, or both.

## Quick Reference

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DATABASE_URL` | ✅ | - | PostgreSQL connection string |
| `REDIS_URL` | ✅ | - | Redis connection string |
| `JWT_SECRET` | ✅ | - | Secret key for JWT access tokens |
| `JWT_REFRESH_SECRET` | ✅ | - | Secret key for JWT refresh tokens |
| `JWT_REFRESH_EXPIRES_IN` | ❌ | `30d` | How long a refresh token is valid |
| `ALLOW_REGISTRATION` | ❌ | `false` | Anyone may register (create an organization) after the first owner |
| `SESSIONS_DIR` | ❌ | `./sessions` (`/data/sessions` in Docker) | WhatsApp session storage path (env name in compose is `SESSIONS_DIR`) |
| `API_PORT` | ❌ | `3000` (code) / `3333` (Docker compose) | API server port |
| `API_HOST` | ❌ | `0.0.0.0` | API bind address |
| `API_BASE_URL` | ❌ | `http://localhost:<API_PORT>/api/v1` | This API's own base URL, `/api/v1` included. Uploaded files are linked under it, and MultiWA fetches such a link itself when it is sent, so it must reach the API from the server. With `ENGINE_HOST=worker`, give the api and the worker one both reach, such as `http://api:3333/api/v1` |
| `NODE_ENV` | ❌ | `development` | Environment mode |
| `DEMO_MODE` | ❌ | `false` | Read-only API for a public demo: every write except signing in answers `403` |
| `CORS_ORIGINS` | ❌ | `http://localhost:3001,http://localhost:3333` (Docker) | Comma-separated allowed origins |
| `ADMIN_URL` | ❌ | `http://localhost:3001` | The dashboard's address, as people open it: password reset links point at it |
| `TRUST_PROXY` | ❌ | - (`172.16.0.0/12` in both compose files) | Address of the reverse proxy in front of the API, so rate limits and logins see the client's address |
| `NEXT_PUBLIC_API_URL` | ❌ | `http://localhost:3333` | Where a dashboard opened on `localhost` opens its realtime connection. **Build-time**: only for an admin image you build |
| `DEFAULT_ENGINE` | ❌ | `whatsapp-web-js` | WhatsApp engine (`whatsapp-web-js` or `baileys`) |
| `DEFAULT_COUNTRY_CODE` | ❌ | `62` | Country code a phone number's local `0` prefix stands for |
| `ENGINE_HOST` | ❌ | `api` | Where the engine runs: `api` or `worker` |
| `ENGINE_HOST_LOCK` | ❌ | on | `off` lets a second engine host start its engines: see [`ENGINE_HOST_LOCK`](#engine_host_lock) |
| `DURABLE_SEND` | ❌ | `false` | Enqueue outbound sends in Redis (BullMQ) with retry |
| `OUTBOUND_SEND_CONCURRENCY` | ❌ | `10` | Max concurrent durable send deliveries |
| `SEND_TIMEOUT_MS` | ❌ | `60000` | The longest one WhatsApp send may take before it fails with `504 SEND_TIMEOUT` |
| `SEND_WAIT_MAX_MS` | ❌ | `SEND_TIMEOUT_MS` | The longest a send through the API may wait for its profile's earlier sends; past it, `429 SEND_QUEUE_FULL` at once |
| `SEND_REPEAT_SUPPRESS_MS` | ❌ | `60000` | A text identical to one sent to the same recipient within this long is refused with `429`; `0` = off |
| `OTP_FALLBACK_URL` | ❌ | - | The second channel of `POST /messages/otp`; unset, there is none |
| `WWEBJS_MEMORY_LIMIT_MB` | ❌ | `2500` | Memory (MB) above which a profile's Chromium is restarted from its session; `0` = off |
| `HISTORY_SYNC_ON_CONNECT` | ❌ | `true` | Load a profile's recent chats into the dashboard when it comes online |
| `AUTO_READ_ON_RECEIVE` | ❌ | `false` | Mark each incoming message read on WhatsApp |
| `MAX_INBOUND_MEDIA_BYTES` | ❌ | `67108864` (64 MB) | The largest incoming file kept, in the media storage |
| `WEBHOOK_TIMEOUT_MS` | ❌ | `30000` | Webhook delivery timeout |
| `WEBHOOK_LOG_PAYLOAD_MAX_BYTES` | ❌ | `512` | Characters of message text the webhook delivery log keeps; `0` keeps no payload |
| `WEBHOOK_LOG_RETENTION_DAYS` | ❌ | `30` | Days of webhook delivery log kept; `0` keeps it all |
| `NOTIFICATION_RETENTION_DAYS` | ❌ | `30` | Days of bell notifications kept; `0` keeps them all |
| `WEBHOOK_ALLOW_PRIVATE_TARGETS` | ❌ | `false` | Allow webhook, reply webhook and customer lookup targets on private networks (SSRF guard) |
| `MEDIA_ALLOW_PRIVATE_TARGETS` | ❌ | `false` | Allow the `url` of a media send to be on a private network (SSRF guard) |
| `OPENAI_API_KEY` | for AI | - | The server's OpenAI key: AI routes, AI Reply actions and the auto-reply AI hook |
| `OPENAI_BASE_URL` | ❌ | `https://api.openai.com/v1` | An OpenAI-compatible API to use instead |
| `OPENAI_ALLOWED_MODELS` | ❌ | `gpt-4o-mini` | The models a caller of `POST /ai/complete` may pick, comma-separated |
| `OPENAI_MAX_TOKENS` | ❌ | `2000` | The longest answer a caller of `POST /ai/complete` may ask for, in tokens |
| `SMTP_HOST` | for email | - | The mail server for password reset and notification emails, with `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM` ([Email](#email-smtp)) |
| `WORKER_HEALTH_PORT` | ❌ | `3002` | The worker's health check and metrics port |
| `QUIET_ALARM_ACTIVE_HOURS` | ❌ | `07:00-22:00` | Daily window, in the time zone of the profile's organization, in which a connected profile's silence counts toward its quiet-profile alarm |
| `QUIET_ALARM_TIMEZONE` | ❌ | `Asia/Jakarta` | Time zone of the call audio server's alert, and of the window for an organization zone this server does not know |
| `BACKUP_ALERT_HOURS` | ❌ | `26` | Age in hours at which the newest backup is overdue and the server's owners are told; `0` turns the alert off |
| `CALL_RING_TIMEOUT_MS` | ❌ | `90000` | A call still ringing after this long is closed as `unknown` |
| `CALL_LOG_GRACE_MS` | ❌ | `60000` | How long a call that stopped ringing as `unknown` waits for WhatsApp's call log before the team is told about an unanswered call |
| `CALLS_MEDIA_ENABLED` | ❌ | `false` | Answering calls in the dashboard: the media server's switch |
| `CALLS_MEDIA_ANNOUNCED_ADDRESS` | with `CALLS_MEDIA_ENABLED` | - | The address agents' browsers reach the media port on |
| `CALLS_MAX_TALK_MINUTES` | ❌ | `120` | A call answered in the dashboard is hung up after this long |
| `CALLS_MAX_VIDEO_CALLS` | ❌ | `2` | How many calls the server answers with video at once; past it, and with `0`, video calls are answered as voice |
| `CALL_RECORDINGS_STORAGE` | ❌ | The media storage's type | Where call recordings go: `local` or `s3` |
| `CALL_RECORDINGS_PATH` | for local recordings | - (Docker: `/data/call-recordings`) | The directory of local call recordings |
| `CALL_RECORDINGS_TMP` | for recording | - (Docker: `/data/call-recordings-tmp`) | The directory of recordings in progress |

---

## Database

### `DATABASE_URL`
**Required** | String

PostgreSQL connection string in the following format:
```
postgresql://[user]:[password]@[host]:[port]/[database]?sslmode=[mode]
```

**Example:**
```env
# Development
DATABASE_URL=postgresql://multiwa:multiwa_password@localhost:5432/multiwa_gateway

# Production (with SSL)
DATABASE_URL=postgresql://user:password@db.host.com:5432/multiwa?sslmode=require
```

---

## Redis

### `REDIS_URL`
**Required** | String

Redis connection string for queue and caching.

```env
# Development
REDIS_URL=redis://localhost:6379

# Production (with password)
REDIS_URL=redis://:password@redis.host.com:6379
```

---

## Authentication

### `JWT_SECRET`
**Required** | String (min 32 characters)

Secret key for signing JWT tokens. **MUST be changed in production!**

```bash
# Generate secure secret
openssl rand -base64 32
```

### `JWT_EXPIRES_IN`
**Optional** | String | Default: `7d`

JWT token validity duration. Format: `Xd` (days), `Xh` (hours), `Xm` (minutes).

```env
JWT_EXPIRES_IN=7d   # 7 days
JWT_EXPIRES_IN=24h  # 24 hours
```

### `JWT_REFRESH_EXPIRES_IN`
**Optional** | String | Default: `30d`

How long a refresh token is valid, in the same format as `JWT_EXPIRES_IN`. Each `POST /auth/refresh` uses up the refresh token it gets and returns a new pair, so a client that refreshes within this time stays signed in. Read by the API.

### `ENCRYPTION_KEY`
**Required in production** | 64 hex characters (32 bytes); any other value is hashed into a key

The key of the secrets kept in the database: the S3 and SMTP passwords set in Settings, the customer lookup secret, and each user's 2FA secret and backup codes. The Docker image generates one on first start and keeps it in the sessions volume (`/data/sessions/.multiwa-secrets.env`); outside Docker, set your own:

```bash
openssl rand -hex 32
```

Keep it for the life of the database, with its backups. Under another key the stored secrets cannot be read, and a user with 2FA on cannot finish signing in. To let such a user in, turn their 2FA off in the database, then have them turn it on again:

```sql
UPDATE users SET "twoFactorEnabled" = false, "twoFactorSecret" = NULL, "backupCodes" = '{}' WHERE email = 'user@example.com';
```

### `MULTIWA_SECRETS_FILE`
**Optional** | Path | Default: `/data/sessions/.multiwa-secrets.env` | Docker API image only

Where the API image keeps the secrets it generates. At each start, a `JWT_SECRET`, `JWT_REFRESH_SECRET` or `ENCRYPTION_KEY` that is unset, or a known placeholder such as `CHANGE_ME`, is read from this file, or generated (48 random bytes in base64 for the JWT secrets, 32 bytes in hex for the key) and written to it. A strong value you set yourself always wins. Keep the file on a persistent volume, and back it up with the database: it holds the encryption key.

### `ALLOW_REGISTRATION`

Whether anyone may create an account, and with it a new organization. The first person on a new server always may: they become its owner, and the owner of the server's settings (SMTP, storage). Until that first account exists, anyone who reaches the server can claim it, so create it before you expose the server. After that, registration is closed unless `ALLOW_REGISTRATION=true`, and owners and admins add people in Settings → Team. The value must be exactly `true`: any other value (`TRUE`, `1`, `yes`) keeps registration closed. Set it to `true` only for a server that hosts many organizations on purpose.

---

## API Server

### `API_PORT`
**Optional** | Number | Default: `3000` (when running locally with `pnpm --filter api dev`) or `3333` (Docker compose default)

Port for the NestJS API server. The Docker Compose file overrides this to `3333` so the in-container port and the host port mapping line up (`"${API_PORT:-3333}:3333"`). Public docs and examples use `3333` because that is the Docker default.

### `API_HOST`
**Optional** | String | Default: `0.0.0.0`

Host binding for the API server.

### `PORT`
**Optional** | Number

The port the API listens on when `API_PORT` is unset, as a hosting platform such as Render sets it. It also gives the port of the default `API_BASE_URL`. The Docker images set `API_PORT=3333`, so `PORT` changes nothing there.

### `ADMIN_URL`
**Optional** | URL | Default: `http://localhost:3001`

The dashboard's address, as people open it, such as `https://wa.example.com`. A password reset link sent by email opens `<ADMIN_URL>/auth/reset-password`, so set it wherever the dashboard is not on `http://localhost:3001`. `docker-compose.production.yml` passes it to the API.

### `CORS_ORIGINS`
**Optional** | String (comma-separated)

Allowed origins for CORS. Separate multiple origins with commas.

```env
# Development
CORS_ORIGINS=http://localhost:3000,http://localhost:3001

# Production
CORS_ORIGINS=https://admin.yourdomain.com,https://app.yourdomain.com
```

### `TRUST_PROXY`
**Optional** | String (comma-separated IP addresses or CIDRs) | Default: unset (`172.16.0.0/12` in `docker-compose.yml` and `docker-compose.production.yml`, whose Caddy is the only way in)

The address of the reverse proxy in front of the API. Without it, behind a proxy every request comes from the proxy's address: every signed-out client shares one rate limit, wrong passwords from any client count as the proxy's, and logins record the proxy's address. With it, the API takes the client address that proxy appended to `X-Forwarded-For`.

Only the hop that connects to the API is trusted, and only from a listed address, so a client cannot choose its address by sending its own `X-Forwarded-For`. Keep client networks out of the list: a client that connects to the API port directly from a listed address is taken for the proxy. A value that is not an address list, such as `1` or `true`, stops the API at boot.

```env
# Caddy, or another proxy, on the Docker network of the stock compose files
TRUST_PROXY=172.16.0.0/12
```

### `SWAGGER_SERVER_URL`
**Optional** | URL | Default: `/`

The server the API reference (Swagger UI, `/api/docs`) sends its "Try it out" requests to. By default that is the address the page was opened on. Set it to the API's origin, without `/api/v1`, such as `https://api.example.com`, when people read the reference through another address than the one that reaches the API.

### `DEMO_MODE`
**Optional** | `true` / `false` | Default: `false`

Makes the API read-only, for a public demo. With `true` (in any case), every `POST`, `PUT`, `PATCH` and `DELETE` answers `403` with `"error": "Demo Mode"` and `"demoMode": true`, except signing in: `POST /auth/login`, `/auth/2fa/verify` and `/auth/refresh`. Reads still work. The dashboard's demo banner is a separate switch, `NEXT_PUBLIC_DEMO_MODE=true`, read when the dashboard is built. Read by the API.

### `PLUGINS_DIR`
**Optional** | Path | Default: `plugins` in the API's working directory (`/app/apps/api/plugins` in the Docker image, not on a volume)

Where the API loads plugins from when it starts. Each subdirectory with an entry file (the `main` of its `package.json`, else `index.ts`, `index.js` or `index.mjs`) is imported into the API process; a plugin is skipped when it exports no `name`, when its `events` is not a list of event names, or when a plugin loaded before it has the same `name`. A missing directory is created. A plugin runs inside the API with all of its access, so load only code you trust. `plugins/example-logger` in the repository is an example.

---

## WhatsApp Sessions

### `SESSIONS_DIR`
**Optional** | String | Default: `./sessions` (`/data/sessions` in the Docker images and compose files)

Directory for storing WhatsApp session data (whatsapp-web.js auth files and Baileys keystore). The Docker compose file maps this to the `sessions_data` named volume.

```env
# Local development
SESSIONS_DIR=./sessions

# Docker (matches compose default)
SESSIONS_DIR=/data/sessions
```

> ⚠️ **Important**: This path must be persistent (a named Docker volume or a host bind mount) so sessions are not lost when the container restarts. Treat session files like a credential: anyone with the files can impersonate the connected WhatsApp number. Deleting a profile stops its session and removes its directory here.

---

## Phone Numbers

### `DEFAULT_COUNTRY_CODE`
**Optional** | Digits | Default: `62`

The country code a phone number's leading `0`, its local trunk prefix, stands for.
With `62`, `0812-3456-7890` is sent to and stored as `6281234567890`. A number
written with its country code (`+44 7700 900123`, `447700900123`) keeps it. A send,
a contact, a customer link and a call filter all read numbers this way. Set it on
the API and the worker; a `+` is ignored.

```env
DEFAULT_COUNTRY_CODE=62
```

---

## Rate Limiting

The API allows **120 requests per minute per route** to each signed-in user and to each
API key (the global `ThrottlerGuard`), wherever the calls come from: users behind one
proxy or office network do not share a limit. A call that carries neither, such as signing
up or signing in, counts against its client address, and so does a token or key the API
did not accept: a made-up one cannot get round the limit. A new API key's first call
counts against the address too. Signing up, signing in and every route that checks a
password allow 5: `POST /auth/register`, `/auth/login`, `/auth/2fa/verify`,
`/auth/change-password`, `/auth/2fa/disable` and `/auth/2fa/backup-codes`,
`DELETE /auth/account` and `DELETE /account/delete`. `POST /auth/refresh` allows 10. The
limits are not set by environment variables. Behind a reverse proxy, set
[`TRUST_PROXY`](#trust_proxy) so the client address is the caller's, not the proxy's.

Wrong passwords lock an account's sign-in in two ways, neither of which locks its owner out
of an address they signed in from before:

- **20 from one address in 15 minutes** stop sign-ins to that account from that address
  until the 15 minutes end, the right password too.
- **100 from addresses new to the account in an hour** (OWASP ASVS 2.2.1) stop sign-ins to
  it from every address it has not signed in from lately (its last 5), until the hour ends.

The API answers `429` with `TOO_MANY_FAILED_SIGN_INS`. Both counts, and the addresses an
account signed in from, are kept in memory: a restart clears them.

`GET /metrics` has no limit. `GET /api/v1/uploads/file/...`, the route that serves uploaded files, allows 1200 a
minute: MultiWA fetches an upload from it when it sends one, and the dashboard's chat shows uploads through it.

---

## Worker

How many jobs of each queue the worker runs at once is set in code, not by an environment variable: messages 10, automation 5, webhook deliveries 20 and scheduled messages 1, plus, with `ENGINE_HOST=worker`, engine commands 20 and queued sends 1. (`WORKER_CONCURRENCY`, which this page used to list, is not read.)

### `WORKER_HEALTH_PORT`
**Optional** | Port | Default: `3002`

The worker's only HTTP port. `GET /` answers `200` with `{"status":"ok","redis":"ready"}` while the worker's Redis connection is ready, and `503` otherwise; `GET /metrics` serves Prometheus metrics; any other method gets `405`. The worker image's health check calls it on this port. `docker-compose.yml` sets it to `3002` and its own health check calls `3002`, so change both together. No compose file publishes it: scrape it from the Docker network.

### `WORKER_COMMAND_TIMEOUT_MS`
**Optional** | Number (milliseconds) | Default: `30000`

Only with `ENGINE_HOST=worker`. The engine commands the API sends the worker (connecting a profile, its status, groups, contacts and the like) run as jobs whose lock is this value plus 10 seconds (BullMQ `lockDuration`). The API waits a fixed time for each command, 5 to 60 seconds depending on the command, and does not read this variable.

---

## Engine Hosting

Where the WhatsApp engine runs — `api` (default) or `worker`.

### `ENGINE_HOST`
**Optional** | `api` | `worker` | Default: `api`

Selects the process that owns the WhatsApp engine sessions:
- `api` (default) — the engine lives in the API process (current behaviour).
- `worker` — the engine runs in `apps/worker`; the API delegates engine
  operations over BullMQ. The worker must be running and share the API's
  sessions volume.

The API and the worker must see the same value. The stock Compose files with a
worker give both services the one in `.env`.

```env
ENGINE_HOST=api
```

### `ENGINE_HOST_LOCK`
**Optional** | `off` | Default: on

The engine host holds a PostgreSQL advisory lock (`multiwa:engine-host`) for as long as it runs the engines, on a
connection of its own named `multiwa-engine-host`. A second process that would host them (a second replica, or an api
and a worker that disagree on `ENGINE_HOST`) starts none while the first one runs. It starts them once the first one
stops. See [One instance](<deployment-docker.md#one-instance>).

`off` turns the lock off. Set it only when `DATABASE_URL` points at PgBouncer in transaction mode, where a session
lock does not hold, and run one engine host yourself.

---

## WhatsApp Web Engine

A profile on the `whatsapp-web-js` engine runs its own headless Chromium. When that page crashes or answers
nothing for three minutes, or the browser dies (for example when the host runs out of memory and the kernel
kills it), the profile's engine is restarted from its stored session automatically, without a QR, and the other
profiles are not touched.

WhatsApp Web reloads its own page at times: minutes after a link, after an outage with many messages waiting, and when
its version is retired. It can log the number out right after such a reload, and the number then needs a new QR. So the
page of a linked number refuses to reload itself. After a link it goes on as it is; for any other reload the engine is
restarted from its stored session, as after a crash, at most once in 30 minutes.

A number that WhatsApp unlinked needs a new QR. When the server reconnects such a number on its own (after a
lost page, at its start, or in the reconnect sweep), the organization's users get a notification to scan it.

The variables of this section are read by the process that hosts the engines: the API, or the worker with
`ENGINE_HOST=worker`.

### `WWEBJS_MEMORY_LIMIT_MB`
**Optional** | Number (MB) | Default: `2500`

The memory a profile's Chromium (the browser and its pages) may hold before that profile's engine is restarted
from its session, checked every minute while the profile is online. A WhatsApp Web page grows over days; on a
small host one page can take enough memory for the kernel to kill processes. `0` turns the check off. It is
measured on Linux only. The restart briefly takes that profile offline (up to a few minutes). A profile on a
call (its audio in the dashboard, or being recorded) is restarted only once the call ends, if it is still over
the limit then. A profile restarted for memory is not restarted for memory again within 30 minutes, so a limit
below its normal size cannot keep it offline; raise the limit if the log says so. A crash is still recovered in
that time.

```env
WWEBJS_MEMORY_LIMIT_MB=2500
```

### `PUPPETEER_EXECUTABLE_PATH`
**Optional** | Path | Default: the browser Puppeteer downloaded

The Chromium or Chrome the engine launches. The Docker images and compose files set `/usr/bin/chromium`. Outside Docker, set it when Puppeteer has no browser of its own. The engine always runs the browser headless and with `--no-sandbox`; `PUPPETEER_HEADLESS` and `PUPPETEER_NO_SANDBOX`, which older example files set, are not read.

### `WWEBJS_WEB_VERSION`
**Optional** | Version | Default: unset

Pins the WhatsApp Web version a profile loads, such as `2.3000.1012345678`. Unset, whatsapp-web.js loads the version WhatsApp serves. With a pin, the page of that version is downloaded from `WWEBJS_WEB_VERSION_URL` (default `https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html`, with the pin in place of `{version}`), so the server must reach that address. A pin stays until you remove it: set one only to get past a problem with the current version. WhatsApp retires its versions, so an old pin stops working one day. When the pinned page cannot be downloaded as a profile starts, that profile loads the current version instead, and the log does not say so.

---

## Baileys Engine

### `BAILEYS_WA_VERSION`
**Optional** | `x.y.z` | Default: unset

The WhatsApp Web version a `baileys` profile presents, such as `2.3000.1012345678`. Unset, each connect fetches the current version from GitHub (`raw.githubusercontent.com`); when that fails, Baileys uses the version it was released with, which WhatsApp may refuse. Set it on a server that cannot reach GitHub. A value that is not three groups of digits is ignored. Read by the process that hosts the engines.

---

## Profile Connections

Timers of the process that hosts the engines (the API, or the worker with `ENGINE_HOST=worker`). `0`, or a value that is not a number, means the default.

| Variable | Default | Description |
|----------|---------|-------------|
| `READY_TIMEOUT_MS` | `120000` | A connecting profile must show a QR code or sign in within this long, and once signed in, come online within this long again. Past it, its engine is restarted. |
| `READY_TIMEOUT_MAX_RETRIES` | `3` | How many such restarts in a row before the profile is left `disconnected`, with a `connection.disconnected` webhook (`"reason": "ready-timeout: recovery exhausted"`) and a notification. |
| `QR_WAIT_TIMEOUT_MS` | `600000` | How long a QR code may wait to be scanned. Then the engine stops and the profile is `disconnected`, without a webhook; Connect shows a new QR code. |
| `RECONNECT_SWEEP_INTERVAL_MS` | `180000` | How often the profiles that are `disconnected` but still hold a valid session are reconnected, 2 seconds apart. A profile someone disconnected is left alone, after a restart too. `0`, or a negative value, turns the sweep off. |

---

## Incoming Messages

Read by the process that hosts the engines (the API, or the worker with `ENGINE_HOST=worker`).

### `AUTO_READ_ON_RECEIVE`
**Optional** | `true` / `false` | Default: `false`

`true` marks each incoming message read on WhatsApp as it arrives, so the sender sees it read, and keeps the chat's unread count in the dashboard at 0.

### `MAX_INBOUND_MEDIA_BYTES`
**Optional** | Number (bytes) | Default: `67108864` (64 MB)

An incoming file up to this size is kept in the [media storage](#media-storage), and the chat shows it. A larger one is not kept: the message gets `mediaOmitted: true` and the size in `mediaBytes`, and the chat says it was too large. A value that is not a positive number means the default.

When the media storage cannot be used, an incoming file is stored with its message as before, as a `data:` URL in `content.url`, up to 5 MB.

### History sync

When a `whatsapp-web-js` profile comes online, the engine host loads its most recent chats and their last messages into the dashboard, in the background, skipping messages it already has. No automation, webhook or notification runs for them. Baileys profiles have no history sync.

| Variable | Default | Description |
|----------|---------|-------------|
| `HISTORY_SYNC_ON_CONNECT` | `true` | Only `false` turns the sync off |
| `HISTORY_SYNC_CHATS` | `20` | How many chats, 1 to 100 |
| `HISTORY_SYNC_MESSAGES` | `20` | How many messages per chat, 1 to 100 |
| `WEBHOOK_BACKFILL_ON_RECONNECT` | `false` | `true` (in any case): the incoming messages the sync adds, which MultiWA did not receive live (such as those that arrived while the profile was offline), also go to the webhooks as `message.received` with `"backfilled": true`, oldest first, at most 200 per sync. Automation does not run for them. Needs the sync. |
| `WEBHOOK_BACKFILL_WINDOW_HOURS` | `24` | Only the messages of the last this-many hours (at least 1) are sent |

### `RECONCILE_LID`
**Optional** | `run`, or any other value for a dry run | Default: unset

A one-off repair of chats stored under a WhatsApp `@lid` address instead of a phone number. When it is set, the first time each profile comes online after the process starts, before the history sync, each `@lid` chat whose phone number WhatsApp gives is merged into the chat of that number (its messages and unread count move there and the `@lid` chat is deleted), or, when there is none, takes the phone number as its address and keeps the `@lid` in `metadata.lidJid`. Group chats get their current subject as their name. `run` writes the changes; any other value only logs what it would do. Remove it once the repair is done.

---

## Send Timeout

### `SEND_TIMEOUT_MS`
**Optional** | Number (ms) | Default: `60000`

The longest one WhatsApp send may take. A profile's sends go out one after another,
so a send that hangs would hold every later send of that profile.
Past this bound the send fails with `504 SEND_TIMEOUT` and the next one goes. The
message is stored as `failed`, but WhatsApp may still deliver it, so the gateway
never retries a timed-out send. A normal send takes seconds; raise this for large
media over a slow link.

A message still `pending` twice this long after it was stored, and at least 10
minutes, was left by a server that stopped during its send: it is failed as
`SEND_INTERRUPTED` and not sent again ([10 - Messaging](<../features/messaging.md#send-gate-pacing--daily-limit>)).
A scheduled message still `sending` that long fails the same way.

```env
SEND_TIMEOUT_MS=60000
```

---

## Send Gate

Every send goes through its profile's send gate ([10 - Messaging](<../features/messaging.md#send-gate-pacing--daily-limit>)). The API and the worker both read these variables; the compose files give both the ones in `.env`.

### `SEND_REPEAT_SUPPRESS_MS`
**Optional** | Number (milliseconds) | Default: `60000`

A text identical to one the profile sent the same recipient within this long is refused with `429` `{ "error": "REPEAT_SUPPRESSED", "retryInMs": … }`, so an automation that answers every message with the same text cannot use up the daily limit. Only plain text counts, and only a send that went out. `0`, or a value that is not a number, turns it off. Each process keeps its own memory of recent texts, and a restart clears it.

### `SEND_WAIT_MAX_MS`
**Optional** | Number (milliseconds) | Default: `SEND_TIMEOUT_MS`

The longest a send through the API (`POST /messages/text` and the other single-send routes) may wait for its turn behind the profile's earlier sends. The gate estimates the wait when the send arrives, from the profile's `messageDelayMs` and `messageDelayJitterMs` and the sends already waiting; a send that would wait longer is refused at once with `429` `{ "error": "SEND_QUEUE_FULL", "retryInMs": … }` and a `Retry-After` header, and its message is stored as `failed`. The estimate leaves out how long the engine takes, so a send that slow earlier sends did hold longer is refused the same way when its turn comes, and does not go out late. Keep it below the time your clients and proxies wait for an answer: a client that gives up on a held request may send it again while the first one still goes out. Bulk, broadcast, scheduled, automation and queued sends, and OTPs, are not bounded. A value below 1, or one that is not a number, means the default.

```env
SEND_WAIT_MAX_MS=30000
```

### Cold sends

A send to a person who has not written to or called the profile within its service window (`serviceWindowHours`, 24 hours by default) is a cold send. Cold sends have a daily cap of their own and a circuit breaker; replies within the window have neither. Sends to groups and to `@broadcast` and `@newsletter` addresses are never cold. `0`, or a value that is not a number, means the default.

| Variable | Default | Description |
|----------|---------|-------------|
| `COLD_DEFAULT_DAILY_LIMIT` | `250` | The daily cap of cold sends for a profile that sets neither `coldDailyLimit` nor `dailyMessageLimit`. Past it, cold sends are refused with `429 COLD_DAILY_LIMIT_REACHED`. |
| `COLD_CIRCUIT_WINDOW` | `10` | The breaker looks at the profile's last this-many cold sends that WhatsApp settled (delivered, read, played or unknown). |
| `COLD_CIRCUIT_MIN_SAMPLES` | `5` | It decides nothing on fewer than this many. |
| `COLD_CIRCUIT_MIN_SUCCESS` | `0.4` | It opens when less than this share of them was delivered. While it is open, cold sends are refused with `429 COLD_CIRCUIT_OPEN`; replies still go. |
| `COLD_CIRCUIT_COOLDOWN_MS` | `1800000` | How long it stays open. Then cold sends go again, and the first one WhatsApp settles closes the breaker when it was delivered, or opens it for another cooldown when it was not. |

---

## Durable Sending

Outbound sends are synchronous by default. When `DURABLE_SEND=true` they are
enqueued in Redis (BullMQ) and delivered by an in-process consumer with retry —
the API returns `201` with `status: "queued"` immediately, and the outcome lands
in the message's `status` and in the `message.sent` / `message.failed` webhooks.
With `ENGINE_HOST=worker`, every send is queued the same way, whatever
`DURABLE_SEND` is, and the worker delivers it.

### `DURABLE_SEND`
**Optional** | Boolean | Default: `false`

```env
DURABLE_SEND=true
```

### `OUTBOUND_SEND_CONCURRENCY`
**Optional** | Number | Default: `10`

Maximum concurrent deliveries from the durable send queue, in the API (`ENGINE_HOST=api`). A worker that hosts the engines delivers queued sends one at a time and does not read it.

```env
OUTBOUND_SEND_CONCURRENCY=10
```

---

## OTP Failover

`POST /messages/otp` sends a one-time code from the profile's number and, when WhatsApp does not deliver it in time, sends it again through a second channel: the HTTP endpoint of a template-message provider you choose. The API reads these variables.

1. When the profile's cold circuit is open, the code goes straight to the second channel.
2. Otherwise it is sent from the profile. A send that is refused or fails goes to the second channel at once.
3. The API then waits up to `OTP_ACK_TIMEOUT_MS` for WhatsApp to report the message delivered or read. When it does not, the message is deleted for everyone (best effort) and the code goes to the second channel.

When the code needs the second channel and there is none (no `OTP_FALLBACK_URL`), or the recipient has no phone number (a group or an `@lid` address), or the endpoint does not answer `2xx`, the API answers `502 OTP_DELIVERY_FAILED`. This assumes synchronous sends: with `DURABLE_SEND=true` or `ENGINE_HOST=worker` the first message is only queued, cannot be deleted, and the code may arrive twice.

| Variable | Default | Description |
|----------|---------|-------------|
| `OTP_ACK_TIMEOUT_MS` | `8000` | How long to wait for WhatsApp to report the code delivered or read |
| `OTP_FALLBACK_URL` | - | The second channel's endpoint. Unset: no second channel |
| `OTP_FALLBACK_COMPANY_UUID`, `OTP_FALLBACK_TEMPLATE_UUID`, `OTP_FALLBACK_CHATBOT_UUID` | - | Sent as `company_uuid`, `template_uuid` and `chat_bot_uuid` |
| `OTP_FALLBACK_VAR_KEY` | `{{1}}` | The name of the template variable that gets the code |
| `OTP_FALLBACK_AUTH_HEADER`, `OTP_FALLBACK_TOKEN` | - | A header and its value for the request, such as `Authorization` and `Bearer <token>`; sent only when both are set |
| `OTP_FALLBACK_TIMEOUT_MS` | `10000` | How long to wait for the endpoint's answer |

MultiWA posts this JSON body to `OTP_FALLBACK_URL`, with the recipient's number in digits, and counts any `2xx` answer as sent. The shape is fixed.

```json
{
  "company_uuid": "<OTP_FALLBACK_COMPANY_UUID>",
  "template_uuid": "<OTP_FALLBACK_TEMPLATE_UUID>",
  "chat_bot_uuid": "<OTP_FALLBACK_CHATBOT_UUID>",
  "contacts": [{ "number": "6281234567890", "variabel": { "{{1}}": "563842" } }]
}
```

---

## Webhook

> The worker delivers webhooks: it reads `WEBHOOK_TIMEOUT_MS` and
> `WEBHOOK_LOG_PAYLOAD_MAX_BYTES`. The retry policy (`WEBHOOK_RETRY_ATTEMPTS`,
> `WEBHOOK_RETRY_DELAY_MS`) is read where a delivery is queued: by the API, and by
> the worker too with `ENGINE_HOST=worker`, so set it on both. The API deletes old
> log rows (`WEBHOOK_LOG_RETENTION_DAYS`).

### `WEBHOOK_TIMEOUT_MS`
**Optional** | Number | Default: `30000`

Timeout in milliseconds for webhook delivery.

### `WEBHOOK_RETRY_ATTEMPTS`
**Optional** | Number | Default: `10`

Number of delivery attempts (BullMQ job attempts) of an event whose delivery fails. With the default delay, the
10th comes about 8.5 hours after the first. Each queued attempt waits in Redis with its payload, so a target that is
down that long keeps that many hours of its events there. Up to 2.4.0, MultiWA made 5 attempts, 30 seconds apart at
first: `5` and `WEBHOOK_RETRY_DELAY_MS=30000` keep that policy.

### `WEBHOOK_RETRY_DELAY_MS`
**Optional** | Number | Default: `60000`

The wait (ms) after the first failed attempt; it doubles after each next one (BullMQ's exponential backoff): 1, 2,
4 … 256 minutes by default.

### `WEBHOOK_LOG_RETENTION_DAYS`
**Optional** | Number | Default: `30`

Days of webhook delivery log kept. Every delivery attempt writes a row (`webhook_logs`); each night at 03:00 server
time the API deletes the rows older than this. `0` keeps every row.

### `WEBHOOK_LOG_PAYLOAD_MAX_BYTES`
**Optional** | Number | Default: `512`

How much message text the webhook delivery log keeps. When it logs a delivery, the worker cuts the `body`, `text`,
`caption` and `message` fields of the event's `data`, where they are text, to this many characters. `0` keeps no
payload at all (`{}`); a negative value, or one that is not a number, keeps it whole. The webhook itself always
carries the whole payload.

### `WEBHOOK_ALLOW_PRIVATE_TARGETS`
**Optional** | Boolean | Default: `false`

SSRF guard for tenant-controlled URLs (webhook targets, the auto-reply webhook,
the customer lookup URL, and an automation's webhook action). By default targets
that resolve to loopback, private or reserved addresses are **blocked**. The
address is checked when the URL is saved or used, and again on the address
MultiWA actually connects to, so a name that resolves elsewhere by then (DNS
rebinding) is refused too. Link-local addresses (`169.254.0.0/16`, `fe80::/10`,
which hold the cloud metadata services) and `100.100.100.200` are always
blocked, even when this is `true`, as is an IPv6 address that carries a blocked
IPv4 one (IPv4-mapped, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`). Self-hosted
deployments that deliver to internal services on the same network (Chatwoot,
Typebot, n8n, localhost) set this to `true` to allow private targets. With it
set, a `localhost` or `127.0.0.1` host is first rewritten to
`host.docker.internal`, which must resolve from MultiWA's containers: under
Docker, name the target by its service name or LAN address instead. Leave
`false` for public / multi-tenant deployments.

```env
# Allow webhooks to reach internal services on the same network
WEBHOOK_ALLOW_PRIVATE_TARGETS=true
```

### `MEDIA_ALLOW_PRIVATE_TARGETS`
**Optional** | Boolean | Default: `false`

The same guard for the `url` of an image, video, audio or document send, on its
own switch: `WEBHOOK_ALLOW_PRIVATE_TARGETS` does not open it. Any member, and any
API key with `messages:write`, can send media, and the file lands in a chat they
choose, so allowing private targets here lets them read any address on the
server's network. Set it to `true` only when trusted senders send files from an
internal server; sending the file as `base64` needs no setting.

A media `url` is downloaded by MultiWA itself, never by the engine: http(s)
only, no redirects, at most 64 MB within 60 s. This server's own uploads
(`S3_PUBLIC_URL` or `S3_ENDPOINT` plus the bucket, or `API_BASE_URL` plus
`/uploads/file/`) are fetched even from a private host, so files sent from the
dashboard need no setting. A refused URL answers `400 MEDIA_URL_REFUSED`; one
that could not be reached, `502 MEDIA_URL_UNAVAILABLE`.

---

## AI

### `OPENAI_API_KEY`
**Optional** | String | Default: none

The server's OpenAI key. The `/ai` routes, the AI Reply action of automation flows and the auto-reply AI hook
([12 - Automation](<../features/automation.md#ai-hook>)) answer with it; a profile sets only the hook's prompt and model.
Without it they answer nothing, and `GET /ai/status` says so.

### `OPENAI_BASE_URL`
**Optional** | URL | Default: `https://api.openai.com/v1`

An OpenAI-compatible API (its chat completions endpoint is `<OPENAI_BASE_URL>/chat/completions`). A profile's model
name must be one it serves.

### `OPENAI_ALLOWED_MODELS`
**Optional** | Comma-separated model names | Default: `gpt-4o-mini`

The models a caller of `POST /ai/complete` may name in `model`; without `model` it gets `gpt-4o-mini`. Any member and
any API key can call the route, and the server's key pays, so another model answers `400`. With an
`OPENAI_BASE_URL` that does not serve `gpt-4o-mini`, list the models it serves.

```env
OPENAI_ALLOWED_MODELS=gpt-4o-mini,gpt-4o
```

### `OPENAI_MAX_TOKENS`
**Optional** | Integer | Default: `2000`

The largest `maxTokens` a caller of `POST /ai/complete` may ask for; a larger one answers `400`. Without `maxTokens`
an answer is at most 500 tokens.

---

## Quiet-Profile Alarm

A profile can stay `connected` while WhatsApp has stopped delivering messages to
it, and nothing reports a disconnect. The quiet-profile alarm catches this: when
a connected profile receives no incoming message for a set number of hours, it
raises **one** alarm (an admin bell notification, plus a WhatsApp message to your
ops numbers through another connected profile of the same organization) and
**one** notice when messages resume. Profiles are checked every 5 minutes. A
disconnected profile never raises the alarm: the disconnect alert covers that.

The oldest connected profile sends the WhatsApp message. When it cannot (its
page is frozen, or it is at its daily limit), the next one tries, up to three
for each number. The alerts about backups, calls and call recordings use the
same numbers and go out the same way. This assumes synchronous sends: with
`DURABLE_SEND=true` or `ENGINE_HOST=worker` the message is only queued, so no
other profile tries when it fails later.

The alarm is set per profile, on the profile page or with
`PUT /api/v1/profiles/:id`:

- `quietAlarmHours` — whole hours, 1 to 72, of silence before the alarm. `null`
  (or blank on the profile page) turns it off, which is the default.
- `quietAlarmNotify` — up to 5 WhatsApp numbers that get the message. The
  profile's own number is skipped, and `@broadcast` and `@newsletter` addresses
  are refused.

Set it on profiles that normally receive messages throughout the active hours: a
profile that is quiet for long stretches will raise and recover regularly.

Silence is counted only inside a daily active window, so a quiet night does not
raise an alarm. The window is in the time zone of the profile's organization
(**Settings → Organization**), as are the times written in the alarm message.

### `QUIET_ALARM_ACTIVE_HOURS`
**Optional** | `HH:MM-HH:MM` | Default: `07:00-22:00`

Daily window in which a connected profile's silence counts, in the time zone of
the profile's organization. The start is included, the end is not, the window
cannot cross midnight and it must last at least an hour. An invalid value falls
back to the default.

### `QUIET_ALARM_TIMEZONE`
**Optional** | IANA time zone | Default: `Asia/Jakarta`

Time zone of the times in the alert sent when the call audio server stops, one
text for every organization. The quiet-profile alarm uses it only for an
organization whose zone this server does not know. An unknown zone falls back to
the default.

```env
# Count silence from 08:00 to 20:00 in each organization's time zone
QUIET_ALARM_ACTIVE_HOURS=08:00-20:00
```

---

## Backup Alert

### `BACKUP_ALERT_HOURS`
**Optional** | Number (hours) | Default: `26`

How old the newest complete backup of [`scripts/backup.sh`](<database-backup.md>) may get. Past it, the server's oldest organization is told: its owners and admins in the dashboard's bell, and the alarm numbers of its profiles (`quietAlarmNotify`) on WhatsApp, once a day until a backup completes. The default fits a backup every night. Set it to match a longer schedule, such as `170` for a weekly backup, or to `0` for no alert. A server that never completed a backup with the script gets none.

```env
# Backups run once a week
BACKUP_ALERT_HOURS=170
```

---

## Calls

Timers for incoming WhatsApp calls. They are read by the process that hosts the engine: the API by default, the worker with `ENGINE_HOST=worker`. A value that is not a positive number falls back to the default.

### `CALL_RING_TIMEOUT_MS`
**Optional** | Number (milliseconds) | Default: `90000`

How long a call may stay `ringing` before MultiWA gives up on it and closes it as `unknown`, and tells your team about an unanswered call. It is the safety net for a call whose end the engine never reported. WhatsApp's call log can still settle the call afterwards (a `call.updated` webhook).

### `CALL_LOG_GRACE_MS`
**Optional** | Number (milliseconds) | Default: `60000`

A call that stopped ringing as `unknown` usually gets its real outcome (missed, rejected, answered on another device) from WhatsApp's call-log message within moments. If none has arrived after this long, MultiWA tells your team about an unanswered call. The call stays `unknown` until a call log settles it.

```env
CALL_RING_TIMEOUT_MS=90000
CALL_LOG_GRACE_MS=60000
```

The timers live in memory. When the engine host starts, every call still `ringing` is closed as `unknown` at once, whatever its age, and no `call.ended` webhook is sent for it. It stays `unknown`, since an engine passes on only the call log of a call it saw ringing since it last connected.

---

## Calls answered in the dashboard

Agents can answer a profile's incoming calls in the dashboard (`PUT /profiles/:id/calls-settings`) through a media server in the API. It runs only where the API hosts the engines (`ENGINE_HOST=api`). Publish the media port by adding `docker-compose.calls-media.yml`.

### `CALLS_MEDIA_ENABLED`
**Optional** | `true` / `false` | Default: `false`

The server switch. Off, the media server never starts and no profile can turn dashboard answering on. Changing it needs an API restart.

### `CALLS_MEDIA_PORT`
**Optional** | Port | Default: `40000`

The one UDP+TCP port of all call audio. Agents' PCs must reach it (UDP preferred, TCP as the fallback).

### `CALLS_MEDIA_ANNOUNCED_ADDRESS`
**Required when `CALLS_MEDIA_ENABLED=true`** | IP address or host name

The address agents' browsers reach the media port on, e.g. the server's LAN address. The API does not start without it.

### `CALLS_MEDIA_LISTEN_IP`
**Optional** | IPv4 address | Default: the first external interface

The local address the media server listens on. Set it when the host has several interfaces or the API uses host networking.

### `CALLS_MEDIA_ICE_SERVERS`
**Optional** | JSON

ICE servers for agents' browsers, e.g. a TURN server for agents outside the LAN: `[{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]`.

### `CALLS_MAX_TALK_MINUTES`
**Optional** | Number (minutes) | Default: `120`

A call answered in the dashboard is hung up after this long (`endReason: time_limit`).

### `CALLS_CONNECT_TIMEOUT_MS`
**Optional** | Number (milliseconds) | Default: `10000`

From an agent's Answer to its audio connected. Past it the answer is undone and the call rings again for every agent, unless WhatsApp was already answering it: it is hung up then.

### `CALLS_AGENT_GRACE_MS`
**Optional** | Number (milliseconds) | Default: `15000`

An agent whose browser has no connection to the API, or whose audio link is down, for this long is hung up (`endReason: agent_lost`). A reloaded agent page rejoins its call within it. The WhatsApp Web page's own audio link down for as long ends the call too (`endReason: media_failed`). It is also how long an agent's "unavailable" outlives their last socket: a reload keeps it, and closing the dashboard ends it. The API keeps it in memory, so a restart of the API (a deploy too) forgets it: every agent who had turned calls off is available, and rung, again.

### `CALLS_MAX_VIDEO_CALLS`
**Optional** | Number (0 or more) | Default: `2`

How many calls the server answers with video at once, for every organization. A video call past it is answered as voice, and its banner says the server is busy. `0` answers every video call as voice. Each video call costs the WhatsApp Web page about 1 GB of memory and close to a CPU core (Chromium encodes VP8 without a GPU), so raise it only on a server with room for that.

```env
CALLS_MEDIA_ENABLED=true
CALLS_MEDIA_ANNOUNCED_ADDRESS=192.0.2.10
CALLS_MAX_TALK_MINUTES=120
```

---

## Call recordings

Calls answered in the dashboard can be recorded (`PUT /profiles/:id/calls-settings` with `recording: true`), always with an announcement the caller hears first (`POST /profiles/:id/calls-announcement`). Recordings and announcements are private:

- nothing serves them without the login of an owner or admin of their organization;
- every play and download is audited;
- recording cannot be turned on unless the storage refuses reads without credentials. The API checks this then, and again every night at 02:30 server time (`TZ`). When a check finds the storage public (the nightly one, or the one run to turn recording on), recording is turned off on every profile, and every organization with recording on or recordings stored is alerted: its owners and admins get a bell notification, and the [quiet-profile alarm](#quiet-profile-alarm) numbers of its profiles (`quietAlarmNotify`) a WhatsApp message. A nightly check that proves nothing alerts the organizations whose profiles record the same way, and leaves recording on.

A recorded call is recorded in stereo, from before the announcement: left the caller, right what the caller heard (the announcement, then the agent). The agent is connected once the announcement has played. When the recorder does not start, or the announcement does not play, the call goes on unrecorded with the agent connected, and the owners and admins are told the same way (each at most once an hour per profile).

When recording is on for a profile but this server's recordings storage, or `CALL_RECORDINGS_TMP`, is not set up, its calls are not recorded, and every night its organization's owners and admins are reminded.

A recording is written to `CALL_RECORDINGS_TMP` while its call lasts, and stored when the call ends, with four tries over about 40 seconds. When they all fail, it stays on the server, the owners and admins are told, and it is tried again at the next start and every night. It is never stored to a storage last found public, and it is deleted unstored once older than its profile's retention period. A recording cut short by a restart is stored at the next start, marked `partial`.

The same nightly job deletes the recordings older than each profile's retention period (`retentionDays`, 90 by default). It also deletes the files nothing points at any more (for one, those of a deleted workspace or organization; a deleted profile's files are deleted with it). The stock Compose files pass all six settings below to the API.

> ⚠️ **One recordings location per MultiWA database**: never point two installations, or a restored copy, at the same bucket and prefix or the same directory — each night each would delete the other's files.

### `CALL_RECORDINGS_STORAGE`
**Optional** | `local` / `s3` | Default: the media storage's type ([Media storage](#media-storage))

Where recordings go. Media can stay local while recordings go to a bucket, or the other way round. Changing it leaves the recordings already stored behind: this server can neither play nor delete them until it uses that storage again (retention skips them, and the log says how many).

### `CALL_RECORDINGS_PATH`
**Required for local recordings** | Path | Docker Compose: `/data/call-recordings` (volume `call_recordings`)

A directory of their own, on a persistent volume.

- It must not be inside or around `STORAGE_PATH` (served without a login) or `SESSIONS_DIR` (its backups would carry every recording), nor around the API's working directory (the nightly sweep would walk the whole application).
- It must belong to the API's user alone. It is made 0700; one of another user, a shared (sticky) directory such as `/tmp`, or a symlink is refused. The API runs as the `node` user (uid 1000), and its image gives it this directory at each start, so a named Docker volume works as it is, and a bind mount's files end up belonging to uid 1000 on the host.
- Unset or refused, recording cannot be turned on. `GET /calls/media/status` says why, in `server.recordings.problem`.

### `CALL_RECORDINGS_BUCKET`
**Optional** | Bucket name | Default: the media bucket

- S3 recordings use the media storage's S3 settings: `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` and `S3_REGION` (default `us-east-1`), or those saved in Settings → Storage ([Media storage](#media-storage)).
- A private bucket of their own is strongly advised. Objects are written without an ACL, so they are as private as the bucket.
- The check fetches a probe without credentials at `S3_ENDPOINT`, and at `S3_PUBLIC_URL` when it is set (a loopback `S3_PUBLIC_URL`, such as `http://localhost:9000`, is the same server and is not fetched twice). A refusal (`400`, `401`, `403` or `404`) or a page that is not the probe (a login page) passes, the probe's own bytes are `storage_not_private`, and any other answer, or none within 5 seconds, is `storage_check_failed`.
- The check sees only those addresses. Turn off every other public way to the recordings bucket: a public bucket URL (Cloudflare R2's `r2.dev`, a custom domain) or a CDN that reads the bucket on its own credentials.
- Keep versioning off on the recordings bucket, or expire noncurrent versions with a lifecycle rule: with versioning on, a deleted recording stays as a noncurrent version.
- Compatible stores: AWS S3, MinIO, Wasabi, Backblaze B2, Cloudflare R2, DigitalOcean Spaces, and Google Cloud Storage (XML API).

### `CALL_RECORDINGS_PREFIX`
**Optional** | Key prefix | Default: `call-recordings/`

Letters, digits, `.`, `_`, `-` and `/` only, without a `.` or `..` segment; another value leaves recording unavailable (`server.recordings.problem` says why).

Changing it, the bucket or `CALL_RECORDINGS_PATH` leaves the recordings already stored behind: each recording remembers its location (`s3:<bucket>/<prefix>` or `local:<path>`), and this server neither plays nor deletes one stored elsewhere (retention skips them, and the log says how many). To move them, copy the objects to the new location first, then point their rows at it: `UPDATE call_recordings SET "storageLocation" = '<new>' WHERE "storageLocation" = '<old>';`. Another provider with the same bucket and prefix keeps the same location (the endpoint is not part of it): copy the objects before switching, or deletes and retention would mark rows deleted while their files stay at the old provider.

### `CALL_RECORDINGS_SSE`
**Optional** | `AES256` / `aws:kms`

Server-side encryption of every object, for stores that support it. Another value leaves recording unavailable.

```env
CALL_RECORDINGS_STORAGE=s3
CALL_RECORDINGS_BUCKET=multiwa-call-recordings
CALL_RECORDINGS_SSE=AES256
```

### `CALL_RECORDINGS_TMP`
**Required for recording** | Path | Docker Compose: `/data/call-recordings-tmp` (volume `call_recordings_tmp`)

Where a recording is written while its call lasts, whatever `CALL_RECORDINGS_STORAGE` is. It holds about 0.5 MB a minute per recorded call, and as much again for a moment while that call's recording is stored.

- On a persistent volume, a recording cut short by a restart is stored at the next start (`partial`). Elsewhere, it is lost with the container.
- The same rules as `CALL_RECORDINGS_PATH` apply: not inside or around `STORAGE_PATH`, `SESSIONS_DIR` or `CALL_RECORDINGS_PATH`, nor around the API's working directory.
- It must belong to the API's user alone. It is made 0700; one of another user, a shared (sticky) directory such as `/tmp`, or a symlink is refused. The API runs as the `node` user (uid 1000), and its image gives it this directory at each start, so a named Docker volume works as it is, and a bind mount's files end up belonging to uid 1000 on the host.
- Unset or refused, recording cannot be turned on, and `GET /calls/media/status` says why, in `server.recordings.problem`. Recordings already stored stay playable, deletable and under retention.
- One per API process: two processes sharing one would take each other's recordings in progress for leftovers. (The engines run in one API process; that is the supported setup.)

---

## Notifications

A notification (the dashboard's bell) is written for every user it concerns: an incoming message writes one for each
active user of the organization. Push and email copies go out where they are set up: push to the browsers a user
subscribed, email only to a user who turned it on in Settings → Notifications (off until then), with
[SMTP](#email-smtp) configured.

### `NOTIFICATION_RETENTION_DAYS`
**Optional** | Number | Default: `30`

Days of notifications kept, read or not. Each night at 03:30 server time the API deletes the older ones. `0` keeps
every one.

---

## Logging

### `LOG_LEVEL`
**Optional** | String | Default: `info`

The least severe level the API and the worker log: `debug`, `info`, `warn` or `error`. It applies to the app's own
lines, to what the WhatsApp engines print, to Fastify's request log and to the worker's job log. Any other value stops
the API and the worker at start, with a message naming the four.

Only `debug` lines name phone numbers and email addresses (a send's recipient, a notification's address): turn it on
to diagnose something, then off again. In every `info`, `warn` and `error` line, the engines' and the request log's
included, a phone number, chat id or email reads `<number>`, `<chat-id>` or `<email>`, and no line carries a
message's text. `warn` leaves out the request log and progress lines such as a history sync or a reconnect.

```env
LOG_LEVEL=info
```

### `LOG_FORMAT`
**Optional** | String | Default: `text`

`json` prints each line from the app and from the engines as one JSON object, for a log collector such as Loki or
Elasticsearch:

```json
{"level":"log","pid":1,"timestamp":1765340000000,"message":"EngineManagerService initialized","context":"EngineManagerService"}
```

`text` prints them as readable lines. Fastify's request log is JSON either way, and so is the worker's job log in
production. A library that writes to stdout itself keeps its own format.

### Request IDs

Every API response carries an `X-Request-Id` header. A tidy one in the request (letters, digits and `_.:-`, at most
128 characters), such as one from a reverse proxy, is kept; otherwise the API makes a UUID. The same ID is the `reqId`
of Fastify's two log lines for the request, and ends the line of an error the API did not expect (a `500`), as
`(request <id>)`, before its stack. So a caller who quotes it leads you to the request and to what failed:

```bash
docker compose logs api | grep 3f2b9c1d-0e7a-46c5-8b1d-2e3f4a5b6c7d
```

With nginx in front, `proxy_set_header X-Request-Id $request_id;` gives the API nginx's ID, and nginx's access log
can carry the same one.

### `NODE_ENV`
**Optional** | String | Default: `development`

Environment mode: `development`, `production`, `test`.

---

## Admin UI (Next.js)

### `NEXT_PUBLIC_API_URL`
**Optional** | String | Default: `http://localhost:3333`

The dashboard calls the REST API on its own address, under `/api/v1`, and its server passes those calls on to `INTERNAL_API_URL` (default `http://api:3333`). Opened on `localhost`, the dashboard opens its realtime connection at `NEXT_PUBLIC_API_URL`; opened anywhere else, on its own address, where a proxy passes `/socket.io/` to the API, as Caddy does in `docker-compose.production.yml`.

Both are baked into the admin image when it is built, so they matter only for an image you build ([Building the images yourself](<deployment-docker.md#building-the-images-yourself>)). The release image has the defaults. After a change, rebuild it:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml build --no-cache admin
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --no-deps --force-recreate admin
```

### `INTERNAL_API_URL`
**Optional** | URL | Default: `NEXT_PUBLIC_API_URL`, else `http://localhost:3333` (`http://api:3333` in the admin image and `docker-compose.build.yml`)

Where the dashboard's own server forwards requests to `/api/...`: they go to `<INTERNAL_API_URL>/api/...`. Set it to an address the admin container reaches, such as the API's service name on the Docker network. Like `NEXT_PUBLIC_API_URL`, it is read when the dashboard is built, so rebuild the admin image after you change it.

---

## Docker Compose

Read by the compose files, not by MultiWA ([16 - Docker Deployment](<deployment-docker.md>)).

| Variable | Compose file | Default | Description |
|---|---|---|---|
| `MULTIWA_VERSION` | both | The release of the checkout | The release images to run: `ghcr.io/ribato22/multiwa-api`, `-worker` and `-admin` |
| `MULTIWA_DOMAIN` | `docker-compose.production.yml` | None: the compose file refuses to start without it | The name people open. Caddy serves the dashboard and the API on it, over HTTPS |
| `MULTIWA_TLS` | `docker-compose.production.yml` | `auto` | Caddy's certificate: `auto` (Let's Encrypt or ZeroSSL), `internal` (Caddy's own CA) or `cert` (yours, in `docker/caddy/certs`). See [HTTPS](<deployment-docker.md#https>) |
| `HTTP_PORT`, `HTTPS_PORT` | `docker-compose.production.yml` | `80`, `443` | The ports Caddy publishes |
| `DB_PASSWORD` | both | `multiwa123`; required in `docker-compose.production.yml` | PostgreSQL's password, set when its volume is created, and part of the `DATABASE_URL` the compose file builds |
| `DB_NAME` | both | `multiwa` | The database |
| `DB_USER` | `docker-compose.production.yml` | `multiwa` | The database user |
| `DB_PORT` | `docker-compose.yml` | `5433` | The host port of PostgreSQL, on `127.0.0.1` |
| `REDIS_PORT` | `docker-compose.yml` | `6380` | The host port of Redis, on `127.0.0.1` |
| `REDIS_PASSWORD` | `docker-compose.production.yml` | required | Redis's password, and part of the `REDIS_URL` the compose file builds |
| `REDIS_MAXMEMORY` | `docker-compose.production.yml` | `512mb` | Redis's memory limit. Past it Redis refuses writes (`noeviction`) instead of dropping queued jobs |
| `API_PORT` | `docker-compose.yml` | `3333` | The host port Caddy serves the API on; inside its container the API always listens on 3333 |
| `ADMIN_PORT` | `docker-compose.yml` | `3001` | The host port Caddy serves the dashboard on, with the API under `/api/` |

---

## Optional Services

### Sentry (Error Tracking)

Optional. With `SENTRY_DSN` set, the API and the worker send their errors to that Sentry project (sentry.io or
self-hosted): an error behind a `500` that Nest did not expect, a crash of the process, and a queue job's last failed
attempt (an attempt BullMQ retries is not sent). Errors only: no tracing, no profiling. Unset, nothing is sent.

```env
SENTRY_DSN=https://<public-key>@sentry.example.com/<project-id>
# Optional, default NODE_ENV
SENTRY_ENVIRONMENT=production
```

Each event carries the tag `service` (`api` or `worker`) and the release `multiwa@<version>`. Nothing personal is sent:
a request keeps its method and path (no query string, headers, cookies or body), no user is set, phone numbers, chat
ids and emails are replaced in every message, a Prisma error keeps its first line and its reason (not the query
between them), and log lines are not sent as breadcrumbs. Both containers must reach the DSN's host over HTTPS.

### Media storage

Uploaded media goes to `STORAGE_PATH` (`STORAGE_TYPE=local`, the default; `/data/media`, a volume, in the compose files), or to an S3-compatible bucket of your own with `STORAGE_TYPE=s3`: AWS S3, Cloudflare R2, Backblaze B2, a MinIO you run. MultiWA bundles no object store.

| Variable | Default | Description |
|----------|---------|-------------|
| `STORAGE_TYPE` | `local` | `local` or `s3` |
| `STORAGE_PATH` | `./media` | Where `local` keeps the files |
| `S3_ENDPOINT` | none | Required with `s3`, e.g. `https://s3.amazonaws.com` |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | none | Required with `s3` |
| `S3_BUCKET` | `multiwa-media` | |
| `S3_REGION` | `us-east-1` | |
| `S3_PUBLIC_URL` | `S3_ENDPOINT` | The address in media links, when browsers reach the bucket elsewhere |

With `STORAGE_TYPE=s3` and the endpoint or a key missing, the API stops at start and names the setting. Every store addresses the bucket path-style: `<endpoint>/<bucket>/<key>`.

The server's owner can set the storage in the dashboard's Settings → Storage instead. What is saved there wins, field by field, over `STORAGE_TYPE`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY` and `S3_SECRET_KEY`, and these variables fill in the rest. `STORAGE_PATH` and `S3_PUBLIC_URL` come from the environment only.

- The API reads the saved storage once, at start. A change saved later applies when the API and the worker restart. Until then the tab says "Saved. Restart the api and worker to apply."
- Saving moves no files. Those stored before stay in the old storage, and the server reads files only from the storage in use, so links to them may stop working.
- A saved storage the API cannot use at start is skipped: S3 without an endpoint, a bucket or a key, or keys that cannot be decrypted with this `ENCRYPTION_KEY`. The environment's storage is used instead, the log says why, and so does the tab. Saving such a storage is refused (`400`).
- The keys are stored encrypted with `ENCRYPTION_KEY`. A worker that hosts the engines (`ENGINE_HOST=worker`) reads the saved storage too, so it needs the API's key. The key the API image generates stays in the API's volume: set `ENCRYPTION_KEY` in `.env`, which the compose files give to both. Without it, the worker logs why and uses the environment's storage.

Files your customers send go to the same storage, under `inbound/<profileId>/`. Uploads are public there: WhatsApp fetches the media of a send by its link, so the API serves upload links without a login and puts S3 uploads public-read. A customer's file is not. The API serves none of `inbound/` without a login, and its S3 objects carry no ACL. Each one is read at `GET /messages/media/:profileId/:file`, the URL in its message's `content.url`, by a login or an API key of the profile's organization.

Before it keeps one in a bucket, the server stores a probe there and fetches it without credentials, at `S3_ENDPOINT` and at `S3_PUBLIC_URL`. A bucket that serves the probe to anyone, for example a MinIO bucket with an anonymous download policy, is not used. The same happens when the check cannot tell. Incoming files then stay in the database, up to 5 MB each, and the log says why. To fix it, give `inbound/` no anonymous access, or use another bucket for uploads.

Deleting a message or a chat deletes its files. The files of a deleted profile, workspace or organization are deleted by a daily sweep at 04:30 (server time). With `ENGINE_HOST=worker` the worker keeps the files, so give it the same storage: the same `STORAGE_*` and `S3_*` settings and, for `local`, the same volume. The compose files do both. What is saved in Settings → Storage applies to both. `scripts/backup.sh` backs up the api's `/data`, where the compose files put `STORAGE_PATH`.

### Email (SMTP)

The mail server for password reset links and notification emails (sent to a user who turned them on, see [Notifications](#notifications)). The server's owner can set it in the dashboard's Settings instead; what is saved there wins, field by field, and these variables fill in the rest. Without a host, a user and a password, no email is sent. The API reads them. A worker that hosts the engines (`ENGINE_HOST=worker`) reads them too, for the notification emails it sends, and does not see the dashboard's settings.

| Variable | Default | Description |
|----------|---------|-------------|
| `SMTP_HOST` | none | The mail server |
| `SMTP_PORT` | `587` | Its port. With `465` the connection uses TLS from the start |
| `SMTP_USER`, `SMTP_PASS` | none | The login |
| `SMTP_FROM` | `SMTP_USER` | The sender address |

---

## Example Configurations

### Development (.env)

```env
DATABASE_URL=postgresql://multiwa:multiwa_password@localhost:5432/multiwa_gateway
REDIS_URL=redis://localhost:6379
JWT_SECRET=development-secret-key-change-in-production
JWT_EXPIRES_IN=7d
API_PORT=3000
CORS_ORIGINS=http://localhost:3000,http://localhost:3001
SESSIONS_DIR=./sessions
LOG_LEVEL=debug
NODE_ENV=development
```

### Production

With `docker-compose.production.yml`, these go in `.env` next to it. Start from `.env.production.example`, because compose does not read a file named `.env.production`. That compose file builds `DATABASE_URL` and `REDIS_URL` from `DB_PASSWORD` and `REDIS_PASSWORD`, and serves the stack on `MULTIWA_DOMAIN` through Caddy.

```env
DATABASE_URL=postgresql://user:password@db.host.com:5432/multiwa?sslmode=require
REDIS_URL=redis://:password@redis.host.com:6379
JWT_SECRET=your-secure-generated-secret-key-here
JWT_REFRESH_SECRET=another-independent-secret-here
ENCRYPTION_KEY=32-hex-chars-from-openssl-rand-hex-32
JWT_EXPIRES_IN=7d
API_PORT=3333
CORS_ORIGINS=https://admin.yourdomain.com
MULTIWA_DOMAIN=wa.example.com
SESSIONS_DIR=/data/sessions
LOG_LEVEL=info
NODE_ENV=production
```

---

## Security Checklist

- [ ] `JWT_SECRET` and `JWT_REFRESH_SECRET` are independent random strings of 32+ characters (generated with `openssl rand -base64 64`).
- [ ] `ENCRYPTION_KEY` is set (`openssl rand -hex 32`) so credential fields are encrypted at rest.
- [ ] `DATABASE_URL` uses SSL in production.
- [ ] `CORS_ORIGINS` only whitelists required domains (no `localhost` in production).
- [ ] `LOG_LEVEL` is not `debug` in production: `debug` logs phone numbers and email addresses.
- [ ] `SESSIONS_DIR` uses a persistent volume and is backed up like credentials.
- [ ] With `docker-compose.production.yml`: `MULTIWA_DOMAIN` is the name people open, and its certificate is valid.
- [ ] `NODE_ENV=production` is set.
