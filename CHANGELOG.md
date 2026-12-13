# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **An alert for one disconnected number.** `multiwa_profile_connected{profile}` is 1 while a profile is connected and 0 while it is not, and `WhatsAppProfileDisconnected` fires when a profile connected in the last 6 hours has been down for 10 minutes. Until now only every number down at once raised an alert.
- **PostgreSQL and Redis in the metrics, and alerts for them and for a stalled queue.** The API's `/metrics` now says whether PostgreSQL and Redis answer (`multiwa_dependency_up`), and how much memory Redis uses and may use (`multiwa_redis_memory_bytes`); `GET /api/v1/health/ready` runs the same checks, each given 2 seconds. Three alerts are new: `MultiWADependencyDown`, `MultiWARedisMemoryAlmostFull` (at its limit Redis refuses every write, so no webhook or queued send is added), and `MultiWAQueueStalled` (jobs wait in a queue for 15 minutes and none runs). See [Monitoring](docs/monitoring/README.md#postgresql-redis-and-queue-metrics).
- **A failed message says why.** The `messages` table has no error column, so a failed message kept no reason: it reached a log line at best. Every path that fails a message now keeps `{ code, reason, at }` in its `metadata.failure`: the send gate's code (such as `DAILY_LIMIT_REACHED` or `SEND_TIMEOUT`), `PROFILE_DISCONNECTED`, `ENGINE_ERROR` with the engine's error, or `ACK_ERROR` when WhatsApp fails it after the send. The chat shows the reason under the message, and `message.failed` carries the `code`. See [Messages](docs/07-api-specification.md#messages-messages).
- **Team inbox: assignment and status.** A chat can be assigned to an owner, admin or member, who gets a notification, and has a status: open (it needs an answer), pending (it waits for the customer), snoozed (until a time, then open again) or resolved. A message from the customer opens it again, whatever its status. The chat list starts on the open chats and filters by status and by assignee (all, mine, unassigned), and the chat's header sets both; a viewer sees them only. The API has `PATCH /conversations/:id`, the `status` and `assignee` filters of `GET /conversations` ([07](docs/07-api-specification.md#conversations-conversations)), and the `conversation:update` realtime event ([08](docs/08-websocket-api.md#conversationupdate)). The chats get two columns, added by a migration when the API starts; every existing chat is open.
- **A forgotten password can be reset.** "Forgot password?" on the login page was a dead link. It now asks for the email address, and the server emails a link that works once, for an hour; setting the new password signs every device out. The answer is the same whether or not the address has an account, and an account gets one email a minute at most. A server without SMTP says so, and an owner or admin makes the link in Settings → Team for the people they manage and sends it themselves; an owner locked out of such a server prints one with `docker exec multiwa-api node dist/cli/password-reset-link.js owner@example.com`. The link opens on [`ADMIN_URL`](docs/18-configuration-reference.md#admin_url). Routes: [`/auth/forgot-password`, `/auth/reset-password`, `/organizations/members/:id/password-reset`](docs/07-api-specification.md#auth-auth).

### Changed

- **One automation engine for the API and the worker.** The rules ran from two copies of the same code, one in each process. Both now run the one in `@multiwa/engine-runtime`, so a worker that hosts the engines (`ENGINE_HOST=worker`) answers as the API does.
- **Compose runs the release images, and Caddy serves the production stack over HTTPS.** Both compose files built the api, worker and admin images from the checkout, on the server itself, and the production file put an nginx without TLS in front. They now run the release images of `MULTIWA_VERSION`, by default the release the checkout is on, and `docker-compose.build.yml` builds the images instead. `docker-compose.production.yml` runs Caddy, which serves the dashboard and the API on `MULTIWA_DOMAIN` with a certificate it gets and renews (`MULTIWA_TLS`: `auto`, `internal` or `cert`). To upgrade the production stack from 2.3.0, set `MULTIWA_DOMAIN` and `MULTIWA_TLS` in `.env`, move a certificate of your own to `docker/caddy/certs`, and run `up -d --remove-orphans` once to remove the old nginx container ([Upgrading](docs/25-upgrading.md)).
- **CI runs its jobs side by side, and an image export waits for CI.** The tests and the Docker builds waited for the build job, which also ran the admin's end-to-end tests (7.5 minutes), so a run took about 15 minutes. Every job now starts at once, the end-to-end tests run in three parts, and one `CI result` check sums them up. `export-image.yml` builds an image for an air-gapped server only for a commit whose CI and release gate passed on `main` or `production`.
- **One engine manager for the API and the worker.** The code that runs the WhatsApp engines (connecting a profile, the connect watchdog, the reconnect sweep, the retries after a disconnect, and what each engine event writes and announces) was two copies, one in the API and one in the worker, and they had drifted apart. It is now one, in `@multiwa/engine-runtime`, and each process binds it to its own services. A worker that hosts the engines (`ENGINE_HOST=worker`) now behaves like the API: it loads the recent chats after connecting (`HISTORY_SYNC_ON_CONNECT`) and reports the engine's internal events. The one-off `RECONCILE_LID` repair of old `@lid` conversations, until now worker-only, runs in either process, before the history sync. Answering calls in the dashboard still needs `ENGINE_HOST=api`.
- **Database migrations.** The database schema now ships as Prisma migrations (`packages/database/prisma/migrations`), and the API applies them when it starts (`prisma migrate deploy`). It used to run `prisma db push`, and started anyway when that failed. A database created by 2.3.0 or older is baselined on its first start: the first migration, `0_init`, is the schema of 2.2.0 to 2.3.0, so it is recorded as applied and the later migrations run; a database from before 2.2.0 then gets the rest from `db push`. CI starts the new api image on such a database, with rows, and checks that every migration is recorded. A failed migration now stops the API instead of leaving it on a schema it does not match; Docker restarts the container. CI fails a schema change that comes without its migration. See [25 - Upgrading](docs/25-upgrading.md#4-check-the-database-schema).

### Removed

- **The API's unused cache module.** Nothing read or wrote its cache, but with `REDIS_URL` set each API process still opened a Redis connection for it. The broadcast service's `updateStats`, which nothing called, goes too.
- **`CHROMIUM_PATH` in the production compose file.** Nothing reads it; the image sets `PUPPETEER_EXECUTABLE_PATH`.
- **The worker's `messages` and `automation` queues.** Nothing added a job to either: sends and automations run in the process that hosts the engines. The worker no longer watches them.
- **The `full` profile of `docker-compose.yml`.** It started an nginx without TLS in front of the stack. For a server, use `docker-compose.production.yml`. `docker/nginx/nginx.conf` stays, for an nginx of your own. An nginx that profile started keeps running until `docker compose up -d --remove-orphans`.

### Fixed

- **The analytics cards follow the number picked.** The Analytics page's top cards (messages, contacts, broadcasts and profiles) counted every number of the organization, whichever number was picked: the page sent the number as an organization id, which the API ignores. `GET /statistics/dashboard` now takes a `profileId`, one of the organization's (another's gets `403`), and the page sends it.
- **A webhook test is sent as a delivery is.** `POST /webhooks/:id/test` had a copy of the worker's signing and posting: it waited 30 seconds whatever `WEBHOOK_TIMEOUT_MS` said, and logged nothing when the target did not answer. Both now make the one attempt in `@multiwa/engine-runtime`. A webhook's `headers` must be names and one-line values a request can carry, and a change to its `events` must keep one: a header that is not one failed every delivery, and an empty list delivered nothing. Both now get `400`.
- **Bulk sends work with `ENGINE_HOST=worker`, and each profile keeps its own batches.** `POST /bulk/send` looked for the profile's engine in the API process, so with the engines in the worker every batch got `404`; it now checks that the profile is connected. A batch id was one for every organization, so a batch started under an id another profile was using took over that profile's batch. Each profile now has its own ids, an id still running gets `409`, and a finished batch's status is kept for 24 hours. A batch cancelled while its last message was sent no longer ends as completed.
- **The audit log names what was done, and records the exports.** Some changes were audited under a name made from the route, because their action was mapped under a route name that does not exist: a message sent was `messages.sendText` (or `messages.sendImage`, and so on), a bulk send `bulk.sendBulk`, a revoked API key `apikeys.delete`, a storage or SMTP settings change `settings.updateStorageConfig` or `settings.updateSmtpConfig`, and a group's update `groups.update`. They now get `message.send`, `message.bulk_send`, `apikey.revoke`, `settings.update` and `group.update`, and a test fails when a mapped route does not exist; entries written before keep their names. `GET /contacts/export/csv` was mapped to `contact.export`, but no `GET` was audited. It and `GET /account/export` (the organization's messages, contacts and customers) now are, as `contact.export` and `auth.account_export`.
- **The audit log's filters get an answer.** `/audit/logs` answered `500` for a `startDate` or `endDate` that is not a date and for a negative or fractional `offset`, and `/audit/summary` for a `days` that is not a number. A date that is not one now gets `400`, the offset is a whole number from 0, and the summary reads 1 to 3650 days, 30 when `days` is not a number.
- **Duplicate a template twice, and the second copy is made.** The dashboard named every copy `<name> (Copy)`, and the API answered 500 for a name the profile already used, so the second Duplicate did nothing. A copy now takes the first name not in use, such as `Welcome (Copy 2)`, and a refused one says why. A template created or renamed to a name in use answers 409 even when two requests race, and so does a workspace created with a slug its organization uses; a workspace created without a name answers 400 instead of 500.
- **A plugin that throws no longer breaks the event it handles.** A plugin's `onEvent` that threw before it returned a promise threw out of the code that sent the event, and the listeners after it did not run. A message that went out then answered 500 and was missing from the metrics, and with `DURABLE_SEND=true` its job was retried, which could send it again. The handler now runs after the event, and its error is logged.
- **A broadcast lists its recipients, and counts the delivered and read ones from WhatsApp's receipts.** `GET /broadcast/:id/recipients` answered with an empty list, and a broadcast's `delivered` count copied `sent`. A broadcast now records what became of each recipient, in the same write as its counters, in the new `broadcast_recipients` table. The list gives each recipient a status: `pending`, `sent`, `delivered`, `read`, `failed` with why, or `unknown`. `delivered` and `read` come from the messages' receipts, and a queued send that fails later counts as failed. Broadcasts sent before this keep their counts, and their recipients read `unknown`.
- **The metrics with `ENGINE_HOST=worker`.** The engine's events stay in the worker, so `multiwa_connected_profiles` kept the count the API read when it started, and the sent and failed counters stayed at 0: the all-profiles-down alert went by a stale count, and the send alerts could not fire. The API now reads the connected profiles from the database at each scrape, and the worker counts its sends on its own `/metrics`.
- **`GET /statistics/response-time` answers with real figures.** It answered with made-up ones: fixed averages and a random time for each hour. It now times each customer turn in a chat that is not a group, up to the number's first answer that did not fail. It adds `answered` and `unanswered`, and answers `null` where there is nothing to time.
- **The Broadcast and Analytics pages cover every number.** The broadcast list showed the first number's broadcasts only, so a broadcast made on another number disappeared from it once saved. Analytics for all numbers showed the first number's messages, new contacts and automations. Both now cover every number, and with more than one number each broadcast names its own.
- **Deleting a number stops its WhatsApp session and removes its session files.** The dashboard's number page deletes through `DELETE /accounts/:accountId/profiles/:profileId`, which deleted the row but left the session, and its browser, running until the next restart. Neither delete route removed the session directory, so every deleted number left its WhatsApp login on disk. Both routes now stop the session, delete the recordings and the row, and then remove the directory.
- **The Flow Builder saves what its drawing shows.** It saved each Trigger as one rule with every node after it, so the actions on a Condition's **No** output ran when the condition held, and nothing ran when it did not. Each save added copies of the rules, so a customer got one reply for each save, and a Trigger with no action saved a reply of its own. Sender Name, Sender Phone and Chat Type Not Equals conditions became "private chat", Starts With and Ends With became Contains, and Not Equals on a message type was dropped. Now each line of actions between splits is one rule, and a **No** output saves its condition with the new `negate: true`. Saving again updates the rules it saved before and deletes the ones the drawing no longer has. `match_text` and `message_matches` take `field` (`sender.name` or `sender.phone`). Rules on audio or contact messages now see voice notes and contact cards from whatsapp-web.js too, which names them `ptt` and `vcard`. Rules an earlier Flow Builder saved are not tracked: delete them on the Automation page.
- **`RECONNECT_SWEEP_INTERVAL_MS=0` turns the reconnect sweep off.** The code read `0` as unset and swept every 3 minutes; only a negative value turned the sweep off.
- **An automation's cooldown is per contact.** `cooldownSecs` held a rule back for everyone after it answered anyone, so a keyword auto-reply (60 seconds by default) answered one customer a minute and left the others unanswered. It now holds the rule back only for the contact it answered. A rule with a condition the engine cannot check no longer runs as if the condition held, and the API refuses such a condition, or an action of a type the rules do not run, with `400`. The Flow Builder's Message Type and "Chat Type is group" conditions now hold when they should (they never did), a `message_matches` condition tests its regex, the webhook action sends its rule's id, `ai_reply` keeps its `model`, an action keeps "simulate typing", and `POST /automation/:id/test` matches as the rules do, with every keyword mode and the `all` trigger. See [20 - Examples](docs/20-examples.md#triggers-conditions-and-actions).
- **The queue gauge counts the queues in use.** The worker's `multiwa_bullmq_jobs` counted `messages` and `automation`, which nothing uses, and missed `outbound-send` and `engine-commands`, where queued sends and the API's commands to the engines wait. It now counts `webhooks`, `outbound-send`, `engine-commands` and `scheduled`, and a test fails when the code opens a queue the list lacks.
- **Settings in `.env` reach the API and the worker.** The compose files gave a container only the variables its service listed, so settings they left out did nothing, such as `SMTP_*`, `DURABLE_SEND`, `WEBHOOK_ALLOW_PRIVATE_TARGETS` or `MEDIA_ALLOW_PRIVATE_TARGETS`. The api and the worker now get all of `.env`.
- **"View API Docs" in Settings opens the API's docs on the dashboard's address.** It opened `NEXT_PUBLIC_API_URL`, `http://localhost:3333` in the release image, which a browser on another machine cannot reach. It now opens `/api/docs`, as the dashboard's home page does.
- **The auto-reply webhook and AI hook answer, and quick replies are kept.** `POST /autoreply/webhook-reply` and `POST /autoreply/ai-hook` kept their settings in the API's memory, lost at a restart, and nothing ever called either hook; quick replies were kept the same way. The hooks' settings are now stored with the profile, and quick replies in a table of their own, added by a migration when the API starts. A message gets one answer at most: the automation rules first; a message none of them answered goes to the reply webhook, then to the AI hook, and the first reply sent ends it. Neither hook answers in a group, nor in a chat that has an assignee. The AI hook answers text messages with the server's `OPENAI_API_KEY`, which both compose files now pass to the api and the worker (they passed neither it nor `OPENAI_BASE_URL`, so no AI feature worked in Docker); a profile sets the hook's prompt and model, and `provider` takes only `openai` (the per-profile keys and other providers it took were never used). An AI reply with a custom prompt now also gets the customer's name and the conversation. The examples in [12 - Automation](docs/12-automation.md#auto-reply) now show the bodies the API takes.
- **Archiving a chat keeps its other settings.** `PUT /conversations/:id/archive` and `/unarchive` replaced the chat's metadata with the archived flag alone. That dropped its pin and its mute, and the `@lid` address that links the chat to its contact's phone number: the send gate reads it to tell a reply from a cold send, so a reply to such a contact could count as cold. Both now change the flag only.
- **The API docs show the right body for creating a profile in an account.** `POST /accounts/:accountId/profiles` was documented with the body of `POST /profiles` (`workspaceId` and `name` required, its own fields missing), because the two body classes had one name and Swagger keeps one schema per name. The account route's class now has its own name, and a test fails when two API classes share one.
- **The chat no longer shows a refused send as sent.** When the engine refused a message, the API answered `201` with `success: false`, and the dashboard marked the message sent. A text or a file sent from the chat now shows as failed, with the reason.
- **The documentation matches the code.** The [configuration reference](docs/18-configuration-reference.md) lists about 50 variables the code reads that it left out, among them the send gate's repeat and cold-send limits, the OTP failover, the profile connection timers, history sync, SMTP and the worker's health port, and says which process reads each. It drops `WORKER_CONCURRENCY`, which nothing reads, and the env examples drop `PUPPETEER_HEADLESS`, `PUPPETEER_NO_SANDBOX`, `CHROMIUM_PATH` and `SMTP_SECURE` for the same reason. A queued send is documented as `201` with `status: "queued"`, not `202`. The automation examples in [20 - Examples](docs/20-examples.md#2-advanced-automation-rules) and [12 - Automation](docs/12-automation.md#visual-flow-builder) were refused with `400`; they now use the body the API takes, and the Flow Builder is described as it works. The poll example uses `allowMultipleAnswers`, [10 - Messaging](docs/10-messaging.md#response) shows what a send answers, the API reference no longer says every send is queued, and the README and the quick start no longer say `--profile full` starts S3 storage. The docs site gains the TypeScript SDK and Upgrading pages.
- **A workspace's slug can be changed.** `PUT /workspaces/:id` took a `slug` and answered `200` without saving it. It now saves it, with `409` when the organization uses it. An empty `name` or `slug` gets `400`: an empty name was saved.

### Security

- **A webhook's answer is read no further than 64 KB.** Each delivery attempt read the target's whole answer for up to 30 seconds and stored it in the delivery log, so a target that answered without end could fill the worker's memory, which every organization's deliveries share. An attempt now reads the first 64 KB, which the log keeps.
- **The dashboard counts only your organization's numbers.** `GET /statistics/dashboard` counted the messages, contacts and broadcasts of the organization's profiles, but an organization with no profile yet (a new one) got the totals of every organization on the server. It now counts nothing for it.
- **A high or critical dependency advisory fails CI.** `pnpm audit` only printed its report. It now fails the check, and the two critical advisories in tinypool (the test runner's worker pool, not shipped) are fixed by pinning it to 2.1.2. Three advisories with no usable fix and no path that takes outside input are accepted; [SECURITY.md](SECURITY.md#advisories-we-accept) lists them with the reasons.
- **Tenant URLs are checked on the address MultiWA connects to.** The SSRF guard resolved a URL's host and checked the addresses, and the request then resolved it again, so a name that answered differently the second time (DNS rebinding) reached an internal address. Webhooks, the reply webhook, the customer lookup, automation webhook actions, media URLs and web push now connect only to an address that passes the guard, and never follow a redirect. Link-local addresses (cloud metadata), `100.100.100.200`, and IPv6 forms of a blocked IPv4 address (NAT64, 6to4, IPv4-mapped) are always refused.
- **Sign-in guesses are capped per account, and a 2FA code works once.** The sign-in routes were limited per IP address only, so many addresses could share the guessing of one account. Now 20 wrong passwords for one email, or 10 wrong 2FA codes for one user, within 15 minutes and from any address, stop further tries for that account until the 15 minutes are over (`429` `TOO_MANY_FAILED_SIGN_INS`); the right answer clears the count. An authenticator code is now also taken from the 30 seconds before or after, for a phone clock a little off, and only once, so a code seen by someone else cannot sign in again.
- **Media URLs have their own switch.** `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` also let any member, or any key with `messages:write`, send a file from a private address into a chat. Media URLs now need `MEDIA_ALLOW_PRIVATE_TARGETS=true` for that; this server's own uploads, and files sent as `base64`, need nothing.
- **A tenant's regex cannot stall the server.** A regex trigger runs on every incoming message, in the process that hosts every WhatsApp session, so a pattern that backtracks for very long (`^(a+)+$` takes over a second on 30 characters) stalled them all for every sender. The API now refuses a pattern that repeats a repetition, or is longer than 200 characters, with `400` and the reason. A pattern saved before matches nothing, and only the first 4,096 characters of a message are tested. A bulk message's variable names are no longer read as patterns.

## [2.3.0] - 2026-12-12

### Added

- **An upgrade guide.** [25 - Upgrading](docs/25-upgrading.md) covers moving a Docker Compose install to a newer release: back up, check out the release, rebuild, and check the schema sync in the API's log (`prisma db push` refuses a change that would drop data, and the API then starts on the old schema). It also covers checking that the install works, and rolling back to the old release with its backup.
- **`DEFAULT_COUNTRY_CODE` sets the country code of a local number.** A leading `0` was always read as Indonesia's `62` (`0812…` became `62812…`) by the API, the worker, both engines and the dashboard, so a server elsewhere had to be given every number with its country code. The new setting names the country code a local `0` stands for, `62` unless set; a number written with its own country code keeps it, as before. The dashboard now sends a number as typed and leaves this to the server.
- **The API reports the free space of its disks, and an alert fires before one is full.** A full disk stopped MultiWA more than once, and nothing watched it. `/metrics` on the API now has `multiwa_disk_available_bytes{dir}` and `multiwa_disk_size_bytes{dir}`, read at each scrape, for the filesystem of each directory the API writes to: `sessions` (`SESSIONS_DIR`), `media` (`STORAGE_PATH`), `call_recordings` and `call_recordings_tmp`. `MultiWADiskAlmostFull` in `docs/monitoring/alert-rules.yml` fires when one has under 10% free for 5 minutes. See [Monitoring](docs/monitoring/README.md#disk-metrics-api).
- **The webhook delivery log is pruned.** Every delivery attempt wrote a row that was never deleted, so the table only grew. Each night at 03:00 the API deletes the rows older than `WEBHOOK_LOG_RETENTION_DAYS` (default 30 days; `0` keeps them all), 5000 at a time.

### Changed

- **A photo in the chat opens over the chat, not in a new tab.** It shows large, with who sent it and when, its caption, and a Download button. Esc, the close button or a click outside closes it.
- **Releases wait for CI.** A `v*` tag made the GitHub Release and its Docker images, and an `sdk-v*`, `sdk-python-v*`, `sdk-php-v*` or `n8n-v*` tag published its package, whatever the checks of the tagged commit said. Each of these workflows now waits for the `CI` and `Release Gate` runs of that commit on `main` and publishes nothing unless both passed.
- **The TypeScript SDK's `sendReply` no longer asks for `to`.** The API ignores it: the reply goes to the chat of the quoted message. `to` is now optional and deprecated.

### Fixed

- **The API image runs as documented without a compose file.** It listened on port 3000, while it exposes 3333 and every guide says 3333; only the compose files' `API_PORT` set 3333. It also set `SESSIONS_PATH`, which nothing reads, so the engines kept the WhatsApp sessions in `./sessions` inside the container, not in `/data/sessions`, the volume's mount point. The image now sets `API_PORT=3333` and `SESSIONS_DIR=/data/sessions`; the worker image drops its unused `SESSIONS_PATH`. CI now starts the api, worker and admin images it builds against a throwaway PostgreSQL and Redis (`scripts/smoke-images.sh`), and checks that each one serves.
- **The production stack reads the settings its template sets, and the guides name one way to run it.** `docker-compose.production.yml` and `.env.production.example` said to fill in `.env.production`, which compose never reads (it reads `.env`). The README started production from `docker-compose.yml`, which publishes the API and the dashboard on every interface and rotates no logs. The production stack also passed the API neither `CORS_ORIGINS` nor `DEFAULT_ENGINE`, and both compose files gave the API `WHATSAPP_ENGINE`, which nothing reads, so these settings did nothing. Every guide now says to copy `.env.production.example` to `.env` and run `docker compose -f docker-compose.production.yml up -d --build`. Both compose files pass `CORS_ORIGINS` and `DEFAULT_ENGINE`. If you set `WHATSAPP_ENGINE`, set `DEFAULT_ENGINE` instead (`whatsapp-web-js` or `baileys`). See [Production stack](docs/16-deployment-docker.md#production-stack).
- **Profiles reconnect by themselves after a restart when `SESSIONS_DIR` is unset.** The API and the worker wrote a profile's WhatsApp session to `./sessions`, but at start, and in the reconnect sweep, looked for it in `/data/sessions`. Without `SESSIONS_DIR` (the Docker setups set it), no profile came back by itself, and each had to be connected again from the dashboard. Every reader and writer now takes the directory from one place: `SESSIONS_DIR`, or `./sessions` when it is unset.
- **The audit log's Export CSV button downloads the events.** It did nothing. It now downloads the events the Audit Logs page shows, as `audit-log-<date>.csv`: time, user, action, resource, resource id, details, IP address and user agent. A cell that starts like a formula starts with `'`, as in the contacts export. The button is off while no event is shown.
- **The "sending stalled" alert can fire.** `WhatsAppSendingStalled` in `docs/monitoring/alert-rules.yml` matched a sum, which has no labels, with `multiwa_connected_profiles`, which carries the scrape's `job` and `instance`, so the two never matched and the alert never fired. It also asked only that nothing was sent, which a quiet night does too. It now fires when a profile is connected and, for 15 minutes, every send tried has failed or timed out and none has gone out. Its tests give the series the labels a scrape adds.
- **The n8n trigger works.** `n8n-nodes-multiwa`'s MultiWA Trigger registered no webhook in MultiWA, so no event reached it, and it offered `connection.changed`, which MultiWA never sends. It now registers its own webhook for its profile and event when the workflow is activated, and deletes it when the workflow is deactivated. It offers every event MultiWA sends, and runs the workflow only for an event signed with that webhook's secret in the last 5 minutes. Both nodes call the API under `/api/v1`: a credential URL that ends at `/api`, as its placeholder said, gets `/v1`. The README no longer lists two operations the node does not have.
- **A reply quotes the message.** `POST /api/v1/messages/reply` passed the engine MultiWA's id of the message to quote, but the engine finds that message by its WhatsApp id, so the reply went out with no quote. With whatsapp-web.js it now quotes the message; Baileys still sends a reply without one.
- **The chat shows a file sent from the dashboard.** The chat loaded it from its upload link, which names the API's own address (by default `http://localhost:<API_PORT>/api/v1`), often one only the server reaches, so the picture showed broken while the message went out. The chat now loads such a file through the dashboard's own `/api/v1`, as it calls the API. Links from before 2.2.1 show too.
- **The chat reaches every chat, not only the latest 50.** The dashboard's chat list loaded a profile's 50 latest chats and nothing older, and its search looked only through those, so an older chat could be neither seen nor found. **Load older chats** at the end of the list loads the next 50, and a search asks the server, which looks through every chat of the profile by name, contact or number (`GET /api/v1/conversations?search=`). A new message refreshes the latest chats and keeps the older ones loaded.
- **`/health` and the API docs give the running version.** `GET /api/v1/health` and the Swagger document at `/api/docs` said `3.0.0`, whatever the release. They now give the version in the API's `package.json`, such as `2.2.1`.
- **A higher rate limit on uploaded files, which are now streamed.** The route that serves them, `GET /api/v1/uploads/file/...`, counted toward the global 120 requests a minute per route and address. MultiWA fetches an upload from it when it sends one, from the API's own address, so sends past that limit answered `400`, and the chat's pictures load through it as well. The route now allows 1200 a minute per address. It streams each file instead of reading all of it first, so serving one no longer holds the whole file in memory or blocks the WhatsApp clients that share the API's process.
- **A bulk send's status link works.** `POST /api/v1/bulk/send` answered with `statusUrl` `/api/bulk/batch/<batchId>`, which the API does not serve. It is now `/api/v1/bulk/batch/<batchId>`.
- **Disconnecting a profile on the mock engine stops it.** The mock engine, for local development and tests, reported its own disconnect, which the engine manager reads as a lost engine: a disconnect recursed until the stack overflowed, then reconnected the profile. A new end-to-end test sends a text through the API, the send gate and the engine manager to the mock engine, and follows its row through the engine's acknowledgements to `read`.

### Security

- **GDPR erasure asks for the password, and keeps the audit log.** `DELETE /api/v1/account/delete` erased an admin, member or viewer on their token alone, so a stolen token or an unattended session could erase the account. It also deleted the user's audit-log rows, so a user could erase the record of what they had done, and the erasure itself was never recorded. It now takes the body `{ "password": "..." }`, as `DELETE /auth/account` does, and answers `400` to a wrong one. The audit log keeps the user's rows, no longer linked to them, and records the erasure before anything is deleted.
- **A reaction or a reply names a message of the sending profile.** `POST /api/v1/messages/reaction` and `/messages/reply` looked up the message by its id across every organization, so a caller holding another organization's message id could send into that chat from their own profile and learn its number. They now look only in the sending profile's chats.
- **The dashboard's image optimizer fetches from no other host.** `next.config.js` let `/_next/image` load an image from any https host, though the dashboard shows only its own logo through it, so anyone, signed in or not, could make the dashboard fetch a URL of their choice. It now serves the dashboard's own files only.
- **A socket gets only the events its API key may read.** A key with a scope list got every event of a profile it joined on `/ws`, each incoming message's content included, so a send-only key could read every chat as it came in. Each event now needs the scope its REST read needs: `message` and `message:ack` need `messages:read`, `connection:status` needs `profiles:read`, and `call:update` needs a key with no scope list or `*`, as `GET /calls` does. A dashboard sign-in, and a key with no scope list or `*`, get every event as before. An integration that reads messages from the socket with a scoped key needs `messages:read` on that key.
- **The Chatwoot bridge acts only on signed webhooks.** `packages/chatwoot-bridge` sent the text of any request to `/webhook/chatwoot` as a WhatsApp message from the business number, to the number named in that request, so anyone who could reach the bridge could send as you. Anyone could also post made-up incoming messages into Chatwoot through `/webhook/multiwa`, and an agent's private note went to the customer like a reply. The bridge now needs `MULTIWA_WEBHOOK_SECRET` and `CHATWOOT_WEBHOOK_SECRET`, does not start without them, and acts only on a webhook signed with them (`X-MultiWA-Signature`, `X-Chatwoot-Signature`) in the last 5 minutes. It never sends a private note, nor a reply in another inbox. Its default `MULTIWA_URL` is now `http://localhost:3333/api/v1`, where the API answers.
- **A contacts CSV export can no longer run a formula in a spreadsheet.** `GET /api/v1/contacts/export/csv` wrote names as they were, and a contact's WhatsApp name is whatever the sender set, so a name such as `=HYPERLINK(...)` ran as a formula when the file was opened in a spreadsheet. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return now starts with `'`, and a cell with a carriage return is quoted too.
- **A route that checks the password allows 5 tries a minute.** Changing the password, turning two-factor sign-in off, getting new backup codes and erasing an account (`POST /api/v1/auth/change-password`, `/auth/2fa/disable`, `/auth/2fa/backup-codes`, `DELETE /api/v1/auth/account` and `/account/delete`) each checked the password under the global limit of 120 requests a minute, so someone holding a stolen token could try 120 passwords a minute on each. They now allow 5 a minute per address, as signing in does.

## [2.2.1] - 2026-12-11

### Changed

- **Tidier lines in the docs' diagrams.** The docs site lays out its Mermaid diagrams with ELK, so each line runs straight with rounded corners where it used to curve across others. GitHub still draws the same `docs/` sources with its own layout. In the architecture overview, the API and the worker each draw one line to the data group, and the database diagram leaves out the line from a profile to its messages, since each message sits in one of that profile's conversations.
- **More of MultiWA on the website.** A panel lists what the open-source release includes, in three columns: the API gateway, the team inbox, and automation and AI. A table gives the install command for each SDK and the n8n node, with Chatwoot beside them, and six questions are answered: whether WhatsApp can block a number, the cost, what it needs to run, the engines, where the data lives, and how to connect your own systems. The hero's window tilts into place as the page opens, and the docs home has the same faint grid and green light behind its title. Nothing moves for a visitor who asks for reduced motion.

### Fixed

- **A file attached in the dashboard is sent.** A file uploaded for a chat, a broadcast or an automation was linked outside `/api/v1`, where the API serves nothing, so MultiWA could not fetch it back, and since 2.2.0 such a send answered `400`. Uploads are now linked under `API_BASE_URL`, which by default is where the API listens (`http://localhost:<API_PORT>/api/v1`), and the compose files pass `API_BASE_URL` through.
- **The database page shows the schema as it is.** Its Message excerpt named fields that don't exist (`waMessageId`, `fromMe`, `contactId`), and its "Enums" section listed Prisma enums the schema doesn't have. The excerpts are now trimmed from `schema.prisma`, and a table lists the values of the profile status and engine and of the message direction and status.

## [2.2.0] - 2026-12-11

### Added

- **Images for arm64.** The api, worker and admin images are published for `linux/arm64` as well as `linux/amd64`, so they run natively on Apple Silicon, a Raspberry Pi 4 or 5 on a 64-bit OS, and ARM servers. CI builds the three images on an arm64 runner for every pull request.
- **Metrics for the send gate and for webhook deliveries.** `multiwa_send_gate_rejections_total{reason}` counts the sends the send gate stopped: a daily cap, the cold circuit, a repeated reply, or a send past `SEND_TIMEOUT_MS`. `multiwa_webhook_deliveries_total{outcome}` on the worker counts each delivery attempt as `delivered`, `failed` or `skipped`. New alerts: `WhatsAppSendsRefused`, `WhatsAppSendTimeouts` and `WebhookDeliveriesFailing`. `docs/monitoring/alert-rules.test.yml` tests the alert rules with `promtool`, and the release gate runs it.
- **A request ID on every response.** Each API response carries `X-Request-Id`, which is also the `reqId` of Fastify's log lines for that request, so a caller who quotes it leads to them. A tidy one in the request, such as a reverse proxy's, is kept; otherwise the API makes a UUID.
- **`LOG_FORMAT=json`** prints each line from the API, the worker and the WhatsApp engines as one JSON object, for a log collector such as Loki or Elasticsearch. The default, `text`, prints readable lines, now with a time on the engines' lines too.
- **Sentry, optional.** With `SENTRY_DSN` set, the API and the worker send their errors to Sentry: an error behind a `500` that Nest did not expect, a crash of the process, and a queue job's last failed attempt (not each retry). Errors only, no tracing. Nothing personal is sent: phone numbers, chat ids and emails are replaced, a request keeps its method and path, a Prisma error keeps its first line and its reason, and log lines are not sent. `SENTRY_ENVIRONMENT` names the environment (default `NODE_ENV`). The docs listed `SENTRY_DSN` before, but nothing read it.

### Changed

- **A new README, contributing guide, security policy and Code of Conduct.** The README opens with what MultiWA is for, a quick start that ends in a first message, and new screenshots of the dark dashboard. `apps/admin/e2e/readme-screenshots.spec.ts` takes them again from made-up data. The security policy covers scope, safe harbor, disclosure and a hardening checklist, and vulnerabilities are reported through GitHub's private vulnerability reporting. The Code of Conduct follows Contributor Covenant 3.0.
- **A new website and docs theme.** The website is dark, like the dashboard, and opens with the team inbox beside a log of the same conversation as your app sees it: the signed webhook, the API call and the delivery updates, row by row (shown whole with reduced motion). It shows a first API call and its response in cURL, TypeScript, Python and PHP, four dashboard features, the self-hosting facts, and the four install commands with one-click copy. The docs share its type and colours, with text at WCAG AA contrast in light and dark mode, and open on a search box, the first steps and a list of links for each part of the docs; search uses an index built with the site, with no search service. Inter and JetBrains Mono are served by the site itself, and a link to the site or the docs previews with the new social card. The README and website screenshots show the current dashboard.
- **Diagrams in the docs.** The architecture, database and demo-mode pages draw their diagrams with Mermaid instead of text art, from the same `docs/` source, so GitHub shows them too. On the docs site they follow the light or dark theme, keep a readable size on a phone, and pointing at a box picks out the lines that touch it.
- **The website answers the pointer.** The hero's log rings the part of the inbox each event is about, the example tabs slide to the one picked, each section comes in as it scrolls into view, and the menu marks the section on screen. Nothing moves for a visitor who asks for reduced motion.
- **Dates in the dashboard follow the browser.** They are written in the browser's language and shown in its time zone, on a 24-hour clock: an Indonesian browser in Jakarta still reads "Kemarin 17.31", and an English one reads "Yesterday 17:31". Before, every browser got Indonesian dates on Jakarta time, while the rest of the dashboard is in English. The chat's **Load older messages** button is in English too.
- The calls media server runs mediasoup 3.33.0, and the images fetch its worker binary 3.33.0.

### Removed

- **The Typebot and Chatwoot settings page.** Dashboard → Integrations and the `/integrations` routes behind it (`GET` and `PUT /integrations/config`, `POST /integrations/test`) are gone. Nothing used them: a message never reached Typebot or Chatwoot through them, and **Save** stored nothing. To connect Typebot, Chatwoot or another service, use a [webhook](docs/09-webhook-events.md) or the [Chatwoot bridge](packages/chatwoot-bridge).

### Fixed

- **A logged-out profile gets a QR again.** Since WhatsApp Web 2.3000.1055852612 a logged-out session is sent to `/login/`, which has no `WAWebSocketModel`, and Connect failed within a second with `Cannot read properties of null (reading 'Socket')`: no QR appeared, and the profile page showed "Wrong WhatsApp account scanned". On `/login/` the whatsapp-web.js patch now reads the connection state from WhatsApp Web's backend event bus (adapted from wwebjs/whatsapp-web.js#201990, not yet released there); every other page, so every logged-in session, runs the code it ran before. Pinning `WWEBJS_WEB_VERSION` to an older build is no workaround past the first Connect: once WhatsApp Web's service worker is registered in a profile, it serves the live build to the next one.
- **A broadcast from the dashboard is sent by the server.** The dashboard sent each message itself, from the browser, 1.5 seconds apart: closing the page stopped a broadcast half-way, the server's broadcast pacing and retries did not apply, and its counts were never saved. It now creates the broadcast and starts it on the server, which sends it 3 to 10 seconds between messages with a 30-second pause after every 50, keeps its counts, and goes on after the page is closed; the list shows the counts as they move. A sending broadcast can be paused, resumed and cancelled. **Resend** sends a copy, as a new broadcast. A broadcast whose recipients mixed picked contacts with typed numbers sent to the contacts only; each recipient now counts.
- **A webhook subscribes only to events that are sent.** The dashboard offered "Connection Update", "Contact Created" and "Group Update", which nothing sends, and did not offer `message.failed`, `connection.qr`, `connection.ready` or `connection.disconnected`, which are sent. It now offers the 15 events of [Event Types](docs/09-webhook-events.md#event-types). The API refuses any other event name with `400`, where it stored a typo and delivered nothing. Saving an older webhook in the dashboard drops the names nothing sends. The event list no longer names `connection.update`, `group.join`, `group.leave`, `group.message` or `contact.update`, which were never sent.
- **`WhatsAppHighSendFailureRate` fires on a small gateway.** It divided by the send rate per second, raised to at least 1, so below one send a second it needed more than 120 failures in 10 minutes, whatever their share. It now counts the sends in 10 minutes, raised to at least 10, so 3 failures among a few sends fire it.
- **A webhook answer that is not a 2xx is logged once.** Each such attempt wrote two rows to the webhook's delivery log, the second without the status code.
- `.env.production.example` set `RATE_LIMIT_SHORT`, `RATE_LIMIT_MEDIUM` and `RATE_LIMIT_LONG`, and the production example in docs/18 set `RATE_LIMIT_MAX` and `RATE_LIMIT_TTL`, but nothing reads any of them: the limit is fixed at 120 requests a minute per route and client address, as docs/18's "Rate Limiting" says. They are gone, and that example and the security checklist no longer ask for `LOG_LEVEL=warn`, which hides the request log.
- **An image build stops at a failed step.** The published api, worker and admin images ran their package builds with `|| true`, so a failed build still produced an image; the api's then copied TypeScript sources into `dist` in place of the missing output. A failed build now fails the image. The quick start (`docker-compose.yml`) built its api and admin from a second `Dockerfile` at the repository root, which had drifted from these: it did not check that the whatsapp-web.js and BullMQ patches were applied. It now builds from `docker/Dockerfile.api` and `docker/Dockerfile.admin`, like the published images, and the root `Dockerfile` is gone: build an image by hand with `docker build -f docker/Dockerfile.api .`.
- **`LOG_LEVEL` works.** It was documented, and in `.env.production.example`, but no compose file passed it and neither process read it, so the API printed every level. It now applies to the API and the worker, their request and job logs and what the engines print; the default, `info`, leaves out the debug lines, which name phone numbers and email addresses. A `.env` holding the old example's `LOG_LEVEL=warn` now hides the request log: set `info`.
- **Backup codes are shown.** Settings → Security never showed the backup codes, neither when 2FA was turned on nor after **Regenerate**: it said to save them, and showed the 2FA card instead. They are now shown until **Done**.
- Settings asked for a new password of 8 characters or more, while the API requires 12: one of 8 to 11 was refused only after it was sent.
- The development setup in the docs starts PostgreSQL and Redis from `docker-compose.dev.yml`, on the ports that `.env.example` points at, and builds the shared packages before `pnpm dev`. `docker-compose.yml` publishes them on 5433 and 6380, so the database commands could not connect.
- **Backups that back something up.** docs/19's nightly script dumped `multiwa_gateway`, a database the Docker installs do not have: they create `multiwa`. pg_dump failed, gzip still wrote a 20-byte file, the script said "Backup completed", and after 7 days the find in it deleted the last real backups. `scripts/backup.sh` replaces it. It dumps the database under the name its container was created with, and archives the api's `/data`: the WhatsApp sessions, the secrets the api generated, uploads and call recordings. It also copies `.env`. Every file is read back before it is kept. A failed run exits non-zero and leaves the old sets alone. The sets are readable by their owner only. `scripts/restore.sh` puts a set back, into a new database that is swapped in only once it is whole. CI runs both against a throwaway stack (`scripts/backup.test.sh`).
- **Uploads survive a new container.** With local storage, the default, `docker-compose.yml` and `docker-compose.production.yml` kept uploaded files inside the api container, so recreating it deleted them: an upgrade, or a changed setting. They now go to a `media_data` volume at `/data/media` (`STORAGE_PATH`). To keep the files uploaded so far, copy them out before you upgrade with `docker compose cp api:/app/apps/api/media ./media-before-upgrade`, and back in after with `docker compose cp ./media-before-upgrade/. api:/data/media`.
- **`docker-compose.production.yml` starts again.** Its api and worker waited on a bundled MinIO whose image (`minio/minio`) is no longer published, so the stack could not start. Uploads did not use it: they stay on the `media_data` volume unless `STORAGE_TYPE=s3`, which no compose file passed on. The compose files (`--profile full` and `docker-compose.dev.yml` too) now bundle no object store and pass `STORAGE_TYPE`; S3 storage means a store of your own ([docs/18](docs/18-configuration-reference.md#media-storage)). With `STORAGE_TYPE=s3`, the API no longer falls back to `http://localhost:9000` and the keys `minio`/`minio123`: it stops at start and names the missing setting. Files kept in a MinIO from an earlier compose file stay in its `minio_data` volume: serve it with a MinIO of your own and set `S3_ENDPOINT`, or copy them out.
- **An incoming message is no longer lost to a race or a deadlock.** A new chat's first messages often arrive together. Each found no conversation, the database let one of them create it, and the others failed on its unique key. Their messages were never saved, sent no webhook and got no automation reply: WhatsApp does not deliver them again. They now use the conversation the first one made. A deadlock while a message is saved is retried. When the conversation's unread count and time cannot be updated, the message still reaches the dashboard, the webhooks and automation. The log line of a message that still fails names its WhatsApp id and sender.
- **The AI endpoints get what they are sent.** `POST /ai/complete`, `/ai/auto-reply`, `/ai/sentiment` and `/ai/translate` took bodies typed with classes that had no validation rules, so the request pipe's whitelist removed every field and the AI was asked about nothing. Their fields now have rules and arrive.
- **A malformed request body gets `400`, not `500`.** Twenty-odd routes typed their body inline or with an interface, which the validation pipe passes through unchecked: a wrong type failed deep in a service as a `500`, or was stored as sent. Each now has a DTO, among them API key creation (a scope must exist: a misspelled one made a key that reached nothing), password change, preferences, push subscriptions, contact tags, the auto-reply hooks, the knowledge base, and the storage and email settings. An e2e check keeps every body a validated class.
- `PUT /integrations/config` answered "Configuration saved" and saved nothing: the integrations read their settings from the environment. It now says so.
- **Backup codes sign in.** `POST /auth/2fa/verify` checked every code as an authenticator code first, and the library throws on anything but six digits, so each backup code, and an authenticator code typed with a space, answered `500 Internal server error`. A six-digit code is now checked against the authenticator, anything else against the backup codes, and of two sign-ins racing with the same backup code, one fails.
- **A scheduled message goes out once.** The cron read the due messages every 30 seconds and marked each one sent only after sending it. A tick that took longer than 30 seconds, or a second API server, sent the same messages again. A message cancelled while it was being sent showed `cancelled` once it had gone out, and one cancelled after the tick had read it was sent anyway. Each message is now claimed (`sending`) before it is sent, and a cancel only applies to a message still `pending`. A message left `sending` by a server that stopped mid-send becomes `failed` after 10 minutes rather than being sent twice (docs/07).

### Security

- **A media URL is downloaded by MultiWA, not by the engine.** A send that named its image, video, audio or document by URL handed the URL to the engine: whatsapp-web.js fetched any address, following redirects with no size or time limit, and Baileys read a value that was not http(s) as a file on the server. MultiWA now downloads the URL itself and gives the engine the bytes. The URL must be http(s) and pass the webhooks' address rule (`WEBHOOK_ALLOW_PRIVATE_TARGETS`); this server's own uploads still work from a private host. No redirect is followed, and the file may be up to 64 MB, read within 60 s. A refused URL answers `400 MEDIA_URL_REFUSED`, one that could not be reached `502 MEDIA_URL_UNAVAILABLE`.
- **A Content-Security-Policy for the dashboard and the API.** The dashboard sent none, and the API turned helmet's off, saying the dashboard had one. A script in a dashboard page now runs only if Next.js marked it with that response's nonce, so markup in an incoming message, a contact's name or a file served under `/api` cannot run code beside the tokens the dashboard keeps. Every dashboard page is now rendered per request, which a nonce needs. The API sends helmet's policy, scripts from its own origin only; it covers Swagger UI at `/api/docs`, which the dashboard's `/api` proxy also serves on the dashboard's origin.
- **Workflows run actions at a fixed commit.** Every GitHub Action in `.github/workflows` was named by a tag such as `@v7`, which its owner can move to other code, and the next CI or release run would then run that code with the repository's tokens. Each is now pinned to a full commit SHA with its version as a comment, which Dependabot keeps current after its 7-day cooldown, and the release gate fails on an action that is not pinned.
- **The containers no longer run as root.** The api, worker and admin processes ran as root, so a hole in the app or in Chromium was a hole as root inside its container. They now run as the `node` user (uid 1000). The api and the worker start as root only to give `node` what it writes and does not own yet: every file of a volume made by an older image, at the first start of the new one (which takes longer on a large sessions or media volume), and after a rollback to an older image, what that image wrote meanwhile. A bind mount's files belong to uid 1000 on the host afterwards (docs/16).
- **A 2FA code alone no longer signs anyone in.** `POST /auth/2fa/verify` took the user's id from the request, next to the code, so anyone who knew an id could skip the password and go straight to guessing codes. The password step now answers with a `twoFactorToken` in place of the id: the server signs it, it lasts 5 minutes, allows 5 wrong codes and is spent by the right one. The request is `{ "twoFactorToken", "token" }`; one that sends `userId` gets `400`. Turning 2FA off and generating new backup codes ask for the password too (`{ "password" }`), so a stolen session can no longer do either.
- **A signed-out device stays out.** Revoking a session, **Revoke all other sessions** and a password change left the devices' refresh tokens valid: a revoked device got a new session from `/auth/refresh`, and a new password signed no one out. A session now belongs to its device's sign-in (its refresh-token family), and revoking it revokes the sign-in; a password change signs every other device out. Each access token has a `jti`, so two sign-ins in the same second no longer share one token and one session. Sessions from before this version name no sign-in: revoking one revokes all of the user's refresh tokens, and their devices sign in again when their access token ends.
- **An API key with a scope list reaches only what its scopes name.** A route that asked for no scope let every key through, so a key made to send messages could also manage groups, templates, automations and auto-replies, read the statistics and the audit log, and delete the user's other API keys. Now such a key gets `403` on every route that names none of its scopes; keys with no scope list, or with `*`, keep full access. `broadcast:write` now covers the broadcast and bulk reads too, `messages:write` the media upload (`POST /uploads/media`), and `contacts:read` and `contacts:write` a profile's groups: listing and reading them, and changing them, their members and their invite link. The check runs in the sign-in guard of every route an API key reaches, and `scripts/api-key-scopes.snapshot.json` lists each route with what it asks for.
- basic-ftp 6.2.6 (from 5.3.1), which Puppeteer reaches only when a proxy variable points its browser download at a `pac+ftp://` URL. It closes two advisories that crash the process: a password with a line break, and a crafted directory listing. Both fixes exist only in the new major; its one breaking change, no data connection to a host other than the server by default, does not touch that use.
- **No default points at somebody else's domain.** The n8n credential's **API URL** started filled in with `https://your-instance.com/api`, a domain registered by someone else in November 2026, so a workflow run without changing it would send its API key and messages there. It now starts empty. A dashboard built by `docker-compose.production.yml` from an unchanged `.env.production.example` would send every sign-in to `api.yourdomain.com`, a live server that is not ours; the template and the compose defaults now use `example.com` addresses. The n8n node's documentation link and author email were on `multiwa.io`, and web push named `admin@multiwa.id` as its contact. Nobody has registered either domain yet. They now point at the docs site and the repository, and a server that stored the old push contact replaces it when it starts.
- Dependencies with security fixes, each inside its major (below 1.0, its minor): engine.io 6.6.13 and ws 8.23.1 under the `/ws` Socket.IO server (three ways to exhaust its memory or crash it), Next.js 15.5.29 in the dashboard (three advisories, among them a fetched response forwarded to the wrong client), unzipper 0.12.5 under whatsapp-web.js (a crafted zip writing outside its folder), effect 3.22.6 under the Prisma CLI, tar 7.5.24 under mediasoup, minimatch 11.0.12 under the API's static file serving (options with a `__proto__` key could poison its matcher cache), and cross-spawn 7.1.2 and terser 5.51.4 in the build tools. The docs site gets cross-spawn 7.1.2, ws 7.5.14 and 8.23.1, http-proxy-middleware 2.0.12 and terser 5.51.4.
- **Push subscriptions and automation webhooks no longer reach internal addresses.** `POST /notifications/push/subscribe` stored any endpoint, and each push then went from the server to it, so any signed-in user could point the server at the cloud metadata service or a host on its network, and **Test push** returned the answer's headers and body. A push endpoint must now be an `https` URL on a public host, whatever `WEBHOOK_ALLOW_PRIVATE_TARGETS` says; a stored endpoint that fails the check is skipped (not deleted), and the test push reports the status code only. Where the worker runs the engines (`ENGINE_HOST=worker`), the automation **Webhook** action fetched its URL with no check; it now passes the same guard as the api's copy: private addresses only with `WEBHOOK_ALLOW_PRIVATE_TARGETS=true`, cloud metadata never, no redirects, a 30-second timeout.
- **The database and Redis are no longer published to the network.** `docker-compose.yml` published PostgreSQL (port 5433, default password `multiwa123`) and Redis (port 6380, no password) on every interface, and Docker's port rules go around a host firewall such as ufw, so a server with nothing else in front offered both to the internet. Both ports, and those of `docker-compose.dev.yml`, now listen on `127.0.0.1` only, for tools on the host; the api and the worker never used them. `docker-compose.production.yml` publishes neither.
- **2FA secrets and backup codes are no longer stored as shown.** The authenticator secret is now sealed under `ENCRYPTION_KEY` (AES-256-GCM, like the S3 and SMTP passwords), and each backup code is kept as an HMAC under a key derived from it, so a copy of the database alone, a dump for instance, signs no one in. Rows written before are converted when the API starts. Keep `ENCRYPTION_KEY` with the database: under another key, users with 2FA on cannot finish signing in ([docs/18](docs/18-configuration-reference.md#encryption_key) has the way back).

## [2.1.0] - 2026-11-07

### Added

- **Video calls answered with video.** A one-to-one video call is answered with WhatsApp Web's video call UI while the server has a video slot free (`CALLS_MAX_VIDEO_CALLS`, default 2) and the profile's WhatsApp Web can. The agent's camera starts off, and `call:camera` turns it on and off. `call:ringing` says how a video call will be answered (`video`), `call:answer` carries the caller's picture (`callerVideoProducerId`), and `GET /calls/media/status` reports `videoCalls` and each profile's `video`. Video is best effort: whatever of it fails, the call goes on as voice.
- **Video calls in the dashboard.** The caller shows in a video tile on every page, which folds to its title with **Hide video**. **Camera** in the in-call bar turns the agent's camera on and off (off at first), with the agent's own picture in a corner of the tile. A reload with the camera on turns it on again. The banner says how a video call is answered; Settings → Calls gains **Test the camera**; the Calls page plays a video call's recording in a video player. The admin sends `Permissions-Policy: camera=(self)`.
- A call's `recording` carries its `mimeType` (`audio/webm`, or `video/webm`), and the SDKs' types gain `videoCalls`, each profile's `video` and the recording's `mimeType`.
- A video call's recording has the pictures: the caller full frame, and the agent in a corner while their camera is on, stored as `video/webm` in the same local or S3 storage (about 450 MB an hour).

### Changed

- A video call can be answered in the dashboard. Without a free video slot, or where WhatsApp Web cannot answer with video, it is answered as a voice call: the agent speaks, and the caller sees no video. Its banner says so, and `call:ringing` carries `isVideo`. It no longer rings with `unavailableReason: video_call`. Group calls still ring with **Answer on the phone**.
- The README, the dashboard, the landing pages, the docs, and the SDK and n8n package descriptions call MultiWA a self-hosted WhatsApp API gateway with a built-in team inbox, not a "WhatsApp Business API" gateway (the name of Meta's official API). They also say that MultiWA is not affiliated with WhatsApp or Meta, and that WhatsApp can block or log out a number.
- The calls media server runs mediasoup 3.32.1, and the images fetch its worker binary 3.32.1. The dashboard and the WhatsApp Web page use mediasoup-client 3.26.0.

### Fixed

- Settings → Storage reports the storage uploads really use (`STORAGE_TYPE`). It said S3 whenever `S3_ENDPOINT` was set, which is also the case when only call recordings go to S3 (`CALL_RECORDINGS_STORAGE=s3`). The uploads' S3 region now defaults to `us-east-1`, like the call recordings'.
- **Auto-reject rejects calls again.** Since WhatsApp Web 2.3000.1053x (rolled out around 2026-11-05) its voip stack has no `rejectCall`, so a profile with auto-reject on let every call ring until the caller gave up, logged as missed (its auto-reply still went out). MultiWA now rejects the way WhatsApp Web's own decline button does (`rejectCallWithEndReason`), and still uses `rejectCall` on older builds.
- A `%`, `_` or `\` typed in the contacts or templates search, or in the audit log's action filter, now matches itself. Prisma hands these to `LIKE` as wildcards, so a search for `%` matched everything.
- A profile whose number WhatsApp keeps off web calling now says so in the calls readiness (`web_calling_disabled`: "WhatsApp has not enabled calling on WhatsApp Web for this number"). It said that WhatsApp Web had changed or was still loading (`voip_stack_unavailable`).
- The Quick Start (docs/03) reads the default workspace and creates its profile there. It sent no `workspaceId` and got `400`.

### Security

- Dependencies with security fixes, each inside its major: fastify 5.12.7 (header validation bypass), fast-uri 3.1.9 and 4.2.3, follow-redirects 1.16.2 (credential headers kept on cross-origin redirects), body-parser 1.20.9 in the Chatwoot bridge, and postcss-selector-parser 6.1.5 in the dashboard build.
- music-metadata 11.16.1 (from 7.14.0), which reads an uploaded call announcement and, for Baileys, a voice note's length. It closes six advisories in its parsers (ASF, DSF, EBML, ID3v2, MP4 and APEv2): crafted files that loop for ever or allocate without bound. The file-type 16.5.4 patch goes with it: music-metadata 11 uses file-type 21, which has that fix.
- A socket on `/ws` is disconnected when its API key is deleted or expires, when its login session is logged out, revoked or expires, and when its user is removed or deactivated. Deleting an API key, logging out, revoking a session and removing a member close their sockets at once; the server also checks every socket again each minute. See docs/08.

## [2.0.0] - 2026-11-05

### Added

- **Customer profile.** An agent sees the customer behind a WhatsApp number in a one-to-one chat's Contact Info and under a one-to-one call on the Calls page, and on a new Customers page:
  - customer IDs linked to numbers, many to many, linked by agents or through the API (`POST /customers/links`);
  - master data fetched live from an endpoint the organization sets in Settings → Customers, in a fixed format ([docs/24](docs/24-customers.md)); only the name is stored;
  - notes and tags on the customer, and the history of the linked numbers' conversations and calls;
  - new API-key scopes `customers:read` and `customers:write`.
- `GET /auth/registration` tells whether registration is open.
- `GET /auth/me` and the `user` of the sign-in answer carry `isServerOwner`, which says whether the caller is the server's owner.

### Changed

- `GET` and `PUT /organizations/current` and `GET /auth/me` never answer the customers lookup's encrypted secret, and a `PUT /organizations/current` keeps the customers settings whatever `settings` it is sent: `PUT /customers/config` changes them.
- **Roles are enforced in the API, the socket and the dashboard.** A viewer reads; a member does the daily work (messages, chats, calls, contacts); an admin configures and manages members and viewers; the owner also manages admins. A route a role may not call answers `403`. `scripts/api-roles.snapshot.json` lists each route's class, and CI holds the code to it. See docs/07 § Roles.
- **Breaking:**
  - a viewer's changes, including those made with a viewer's API keys, now get `403`; move integrations that send onto a member's or admin's key. A viewer keeps their own account and the lookups that are `POST`s:
    - the account: `POST /auth/logout`, `POST /auth/change-password`, `PATCH /auth/preferences`, `DELETE /auth/sessions` and `DELETE /auth/sessions/:id`, `POST /auth/2fa/setup`, `/enable`, `/disable` and `/backup-codes`, `DELETE /auth/account`, `DELETE /account/delete`, the notification routes (mark read, delete, push subscribe, unsubscribe and test), `POST /api-keys` and `DELETE /api-keys/:id`;
    - the lookups: `POST /templates/:id/preview`, `POST /automation/:id/test`, `POST /contacts/profile/:profileId/validate` and `POST /ai/knowledge/:profileId/search`;
  - a member's configuration calls now get `403`: accounts, profiles, workspaces, broadcasts, bulk sends, automation, auto-replies, webhooks, templates, groups, the knowledge base, deleting, importing and syncing contacts (and saving them to, or deleting them from, the WhatsApp address book), and deleting chats and stored messages; a member still sends one message at a time;
  - an admin no longer adds, promotes, demotes or removes another admin (only the owner does), and nobody changes their own role;
  - these reads are now for owners and admins only: `GET /webhooks`, `GET /webhooks/:id`, `GET /audit/logs`, `GET /audit/summary`, `GET /audit/actions`, `GET /contacts/export/csv`, `GET /account/export`, `GET /groups/:groupId/invite-link`, `GET /autoreply/webhook-reply/:profileId`, `GET /autoreply/ai-hook/:profileId` and `GET /accounts/:accountId/profiles/:profileId/qr`;
  - an API key with a scope list needs the scope of every route that asks for one:
    - `contacts:read|write`, `webhooks:read|write`, `broadcast:write` (broadcasts and bulk sends) and `profiles:read|write` (profiles, an account's profiles, the pairing QR) are now enforced;
    - the conversations routes ask for `messages:read|write`;
    - a socket gets the pairing QR only with `profiles:write`;
    - a key with no scope list keeps full access;
    - the TypeScript SDK's `conversations.archive`, `unarchive` and `markAsRead` read the conversation back, so on a key with a scope list they need both `messages:write` and `messages:read`;
  - registration is open only to the first user of a new server, unless `ALLOW_REGISTRATION=true`;
  - the server-wide settings (`/settings/*`) are for the server's owner, the owner of the oldest organization;
  - the server's owner cannot delete their account (`DELETE /auth/account`) while other organizations use the server;
  - an owner's `DELETE /account/delete` gets `403`: that erasure keeps the organization, so an owner deletes their account with `DELETE /auth/account`, which deletes the organization too;
  - profile responses carry `hasWebhookSecret` instead of `webhookSecret`;
  - the pairing QR (`qr:update`) reaches owners and admins only;
  - a call's assignee must be an owner, admin or member;
  - the contacts, audit-log and notification lists answer at most 1000 rows per request and the message lists at most 500 (a message row can carry its media), and a bulk validation takes at most 1000 numbers;
  - the integrations routes (`/integrations/*`) are for the server's owner: their configuration is the server's.

### Removed

- The unused RBAC routes (`/rbac/*`).

### Security

- `POST /api-keys` takes only a signed-in user: a request made with an API key gets `403`.
- `POST /automation/reorder` orders only the rules of the profile it names. An order naming any other rule gets `404` and changes nothing.

## [1.4.0] - 2026-11-03

### Added

- **Calls answered in the dashboard** (off by default) — agents answer a profile's incoming WhatsApp voice calls in the browser: a banner with a ringtone and desktop alerts, a bar in the header with mute, the microphone and the network quality, availability, and a device check in Settings → Calls. Calls can also be recorded, and the caller then always hears an announcement first: recordings go to private storage with a privacy check, a retention period per profile, and audited playback, download and delete. New: `GET /calls/media/status`, the calls settings, announcement and recording routes, the `recordings:read` and `recordings:delete` API-key scopes, and the `call.answered`, `call.recording.ready` and `call.recording.deleted` webhooks. whatsapp-web.js with `ENGINE_HOST=api` only; see `docs/23-calls.md`. (#279, #280, #284, #285, #289, #294, #295)
- **SDKs 1.4.0** — a calls resource in the TypeScript (`client.calls`), Python (`client.calls`) and PHP (`$client->calls()`) SDKs for every calls route: the list and the follow-up, reject, reply and the call link, the media status, the call settings, the announcement, and the recordings as bytes. Each method's documentation names the role it needs and the scope an API key with a scope list needs. The TypeScript SDK now exports `MultiWAError`, as its README showed, and gains `patch()` and `request(..., { binary: true })`, which resolves to the bytes and their Content-Type; the PHP SDK gains `requestAudio()`, which returns them as an `AudioFile`. See `packages/sdk-python/CHANGELOG.md`.
- The OpenAPI document (`/api/docs`) describes what each calls route answers.
- Alert rules and documented metrics for calls (`docs/monitoring/`).

### Changed

- **Runtime: Node.js 24 LTS.** The Docker images (api, worker, admin) and CI run Node.js 24. Node.js 20 reached end-of-life on 2026-04-30. Running MultiWA from source now needs Node.js 24 or newer. The SDK and the n8n node keep their own, older Node floors.
- **A send the engine has not finished within `SEND_TIMEOUT_MS` (60 s) answers `504 SEND_TIMEOUT`**, and the profile's next send goes; a hung send used to hold every later send of its profile. It may still be delivered, so nothing in the gateway retries it. The daily counters count only the sends that went out. (#291)
- The api and worker images are 626 MiB smaller: puppeteer no longer downloads a Chrome the engine never uses. (#278)

### Fixed

- `docker/nginx/example.conf` proxies the realtime connection (`/socket.io/`) to the API: a Socket.IO client connecting through it got the landing page.
- TypeScript SDK: the request `timeout` now covers reading the response body too, not only the wait for the headers.
- The quick start (`docker compose up`) builds again: the root `Dockerfile` copies `patches/` and installs from the lockfile. (#275)
- A whatsapp-web.js profile whose page crashed, whose browser died, or whose Chromium outgrew `WWEBJS_MEMORY_LIMIT_MB` (2500; `0` turns the check off) restarts by itself; it used to stay connected with a dead page. `multiwa_connected_profiles` no longer drifts upward. (#292)
- Behind a reverse proxy, set `TRUST_PROXY` to the proxy's addresses: the rate limit and the login records then see each client's own address, not the proxy's, which put every client in one rate-limit bucket. `docker-compose.production.yml` sets `172.16.0.0/12`. (#290)
- The stock Compose files give the api the `ENGINE_HOST` the worker gets: with `ENGINE_HOST=worker`, the api no longer hosts every profile as well. (#282)

### Security

- A profile's routes (`GET /profiles`, `GET /profiles/:id`, `PUT /profiles/:id`, the account-scoped profile routes and `GET /workspaces/:id`) no longer show where its call announcement is stored (`settings.callsAnnouncement.storageKey`); its type and length remain.
- A `.env` file of the build context is no longer copied into a Docker image. (#278)

Full list of changes: [v1.3.0...v1.4.0](https://github.com/ribato22/MultiWA/compare/v1.3.0...v1.4.0)

## [1.3.0] - 2026-10-29

### Added

- **WhatsApp calls (incoming)** — calls are recorded per profile with their outcome (missed, rejected, answered on another device, unknown) and a follow-up queue: `/api/v1/calls` (list, assign, follow up, reject a ringing call, reply, send a call link), `call.received` / `call.rejected` / `call.ended` / `call.updated` webhooks, the realtime `call:update` event, a Calls page and call rows in the chat, per-profile auto-reject with a reply (at most once per caller per 24 hours, through the send gate), and missed-call notifications. whatsapp-web.js only. (#248, #262, #263, #264)
- **Quiet-profile alarm** — a connected profile that receives nothing for a set number of hours raises one alarm (admin notification plus a WhatsApp message to your ops numbers through another profile) and one notice when it recovers; `QUIET_ALARM_ACTIVE_HOURS` and `QUIET_ALARM_TIMEZONE`. (#260)
- **PHP SDK, release-ready** — `multiwa/multiwa-php` calls the real routes, throws typed exceptions (`MultiWAException`, `ApiException`, `AuthenticationException`, `ValidationException`, `NotFoundException`, `RateLimitException`) and is tested on PHP 8.1–8.4; a workflow publishes it to Packagist from a split repository once that is set up (`docs/21-releasing-and-distribution.md`). (#270)
- Copy a profile's UUID from the profile page. (#222)
- Alerts on silent engine degradation (group-list fallback, dropped acks). (#146)
- Scripts to recover inbound media that was stored without its file, and to ship an exported image to an air-gapped host as a per-layer delta. (#245, #247)

### Changed

- **A send through a disconnected profile answers `409 PROFILE_DISCONNECTED`** and the message is marked `failed`; it used to answer `201` with a message that stayed `pending` and was never sent. Scheduled messages, broadcasts and automation replies record such failures as failed. (#256, #257)
- **Python SDK** — every call uses a real route with the API's request bodies; broadcast `create` takes the API's `recipients` and `message` objects (a list or a string is converted), and `resume` and `schedule` are new; arguments the API never accepted (`template_id`, contact `email`, webhook `secret`, profile `is_active`) raise `ValueError`, and `get_qr` raises because QR codes arrive over the WebSocket `qr:update` event. See `packages/sdk-python/CHANGELOG.md`. (#269)
- Dependencies: Fastify 5.12, Prisma 7.10, Next 15.5, nodemailer 10.1, BullMQ 6.1 (patched) and the remaining security updates; Docker images are built from the lockfile. (#173, #174, #185, #212, #214, #220, #221, #230–#243, #252)
- Docs: the WebSocket API page documents the real Socket.IO gateway, and the webhook pages match the API. (#258, #265)

### Fixed

- The admin chat shows inbound media and plays voice notes again. (#266)
- Inbound images are downloaded with their media on current WhatsApp Web. (#246)
- TypeScript SDK: conversation archive, unarchive and read use `PUT`; calls without a body no longer send a JSON Content-Type (the API answered 400); `removeTags` sends its body; `tags` filters are sent as repeated parameters. (#268)
- Engine: a remote logout no longer crashes the process; a QR wait is kept until it is scanned or times out; `authenticated` and `ready` are reported once per connect. (#224, #226, #228)
- The worker is no longer wedged after a Redis outage. (#168)
- A socket `join` waits for the handshake auth, and a live message only appears in its own chat. (#254, #255)
- Uploads: every accepted MIME type keeps its extension, and the stored media URL is served. (#209, #227)
- Media sends, the message page size, the conversation list's memory use, recorded send-failure reasons, and identical replies repeated within a minute (now suppressed by the send gate). (#170, #205, #207, #208)
- whatsapp-web.js is patched for WhatsApp Web's message-key rename (groups, history sync, outbound acks). (#144, #145)

### Security

- `GET /profiles?workspaceId=` only lists the caller's own workspaces, and the tenant-coverage test now fails when an allowlisted route reads a tenant id from the query or body. (#267)
- An API key stops working once its user is deactivated. (#249)
- The Redis URL logged at startup no longer shows its credentials. (#225)
- Dependency security updates: the production audit went from 5 critical / 62 high to 0 / 5, and Dependabot alerts are enabled. (#230–#243)

Full list of changes: [v1.2.0...v1.3.0](https://github.com/ribato22/MultiWA/compare/v1.2.0...v1.3.0)

## [1.2.0] - 2026-07-21

Unified versioning: the app, all workspace packages, and every SDK now share a
single version, matching the GitHub release tag.

### Added

- **Auto-reject incoming calls** — per-profile setting to auto-reject WhatsApp voice/video calls, with an optional canned reply, wired through the engine adapters, `@multiwa/engine-runtime`, the API, the worker, and an admin toggle on the profile settings page.
- **Expiring API keys** — `expiresInDays` on key creation mints short-lived keys (the api-key strategy already rejects expired keys); keys remain non-expiring by default.
- **Observability (P1)** — Prometheus alert rules, an Alertmanager config, and documented SLOs under `docs/monitoring/`.
- **Inbound media cap** — inbound base64 media is size-capped via a shared `applyInboundMedia` helper used by both engine-managers.
- **SDKs published** — the TypeScript SDK is live on npm (`@multiwa/sdk`), the Python SDK on PyPI (`multiwa`), and the n8n community node on npm (`n8n-nodes-multiwa`); docs updated accordingly. (PHP/Packagist still pending a split repo.)

### Changed

- **Engine-manager dedup (start)** — `serializeWaMessageId`, `isSystemMessageType`/`SYSTEM_MESSAGE_TYPES`, and `resolveEngineType` were promoted into `@multiwa/engine-runtime` as shared, unit-tested helpers so the API and worker engine-managers no longer maintain divergent copies.
- CI: SDK/n8n publish workflows run on Node 22 (npm 12 requires Node ≥ 22).

### Fixed

- **Worker: @lid group messages no longer silently dropped** — the worker built the persisted message id inline and passed the raw id object into a String column for `@lid` group messages, throwing and dropping the message with no `message.received` webhook. It now uses the shared `serializeWaMessageId`.
- **Worker: system/protocol messages filtered** — the worker persisted `e2e_notification`/`protocol`/`gp2`/`ciphertext`/`call_log`/etc. as bogus conversations with noisy notifications; it now applies the same `isSystemMessageType` filter the API had.
- **Worker: `connectProfile` path-traversal guard** — a non-UUID `profileId` is rejected before it can reach the `SESSIONS_DIR/<id>` filesystem paths (mirrors the API guard).
- **Worker: operator alert on exhausted auto-reconnect** — a profile that burns through all auto-retries now notifies org users instead of going silently offline.

### Security

- **Code scanning cleared to 0 open** — resolved the CodeQL `js/log-injection` findings (the recognised sanitizer is an empty-string CR/LF strip, `.replace(/[\r\n]/g, '')`) across the Chatwoot bridge and the webhook-receiver script, sanitized the untrusted `conversation.id` in bridge logs, and removed an unused import flagged by `js/unused-local-variable`.

## [1.1.0] - 2026-07-20

### Added

- **Send Policy Engine** — window-aware multi-lane outbound governor (SERVICE replies flow free; UTILITY/AUTH/MARKETING cold lanes capped + warmed) with a delivery-health circuit breaker and delivery-confirmed OTP failover.
- **Durable broadcast** — BullMQ-backed broadcast execution with crash-window recovery and scheduled-broadcast triggers.
- **HTTP RED metrics** — `http_requests_total` + `http_request_duration_seconds` (labelled by method / route pattern / status) at `/metrics`, plus a sample `prometheus.yml` and a Grafana dashboard under `docs/monitoring/`.
- **API-key scope enforcement** — `@RequireScope` guard reads each key's stored permissions (unscoped / `*` keys remain full-access).
- **Distribution** — keyless (OIDC) publish workflows for the TypeScript / Python / n8n SDKs, container-image supply chain (SBOM + cosign signature + SLSA provenance), a Render one-click blueprint, and `docs/21-releasing-and-distribution.md`.
- **CI security scanning** — CodeQL, Dependabot, gitleaks, and an advisory `pnpm audit`.
- **End-to-end test harness** — auth, tenant/IDOR isolation, API-key auth, session revocation, and webhook cross-org isolation against live Postgres + Redis.
- **Unit test coverage** — 90+ validated unit tests across API services (organizations, api-keys, contacts, conversations, autoreply, rbac) and worker processors (webhook, automation, message, webhook-dispatcher); vitest stood up for `apps/worker`; coverage gates ratcheted (api 5→14 %, worker 0→21 %).
- **Deadlock-resilient acks** — `withDeadlockRetry` retries transient Postgres write conflicts / deadlocks (Prisma `P2034`; Postgres `40P01` / `40001` / `55P03`) with backoff and logs each retry (`[db-retry]`) so the previously-silent prod conflicts become countable.

### Changed

- **Prisma 7** — database layer migrated to Prisma 7.8 with the node-postgres driver adapter (`@prisma/adapter-pg`) and `prisma.config.ts`.
- **NestJS 11 + Fastify 5** — upgraded the backend framework and the aligned `@nestjs/*` / `@fastify/*` majors.
- Dropped the `uuid` dependency in favour of `node:crypto` `randomUUID`; 30 production dependencies bumped (bullmq, ioredis, axios, aws-sdk, radix, tanstack-query, …).
- Registration and password-change minimum length raised to 12 characters (login accepts existing shorter passwords).
- Refresh tokens are signed and verified with `JWT_REFRESH_SECRET`, distinct from the access-token secret.
- Documentation reconciled with the actual code (AI provider, engine status, webhook event names, SDK base URLs, HMAC example).
- Admin build enforces TypeScript; backend lint ratcheted to error.

### Fixed

- Production Redis backing BullMQ set to `--maxmemory-policy noeviction` with AOF, so queued jobs are never silently evicted; container log rotation added.
- Graceful shutdown (`enableShutdownHooks`) drains in-flight work on `SIGTERM`.
- Inbound WhatsApp group (`@lid`) messages are no longer dropped (message-id serialization).
- **Group picker no longer silently empties** — `GroupsService.getAll` falls back to persisted group conversations when the live `getGroups` engine call fails (e.g. a WhatsApp Web build whose group Store isn't hooked while send still works).
- API-key send scope aligned to the admin-UI convention (`messages:write` / `messages:read`) so keys issued from the dashboard can actually send.
- Refresh-token unique-hash collision (a 500 on rapid re-login) resolved with a per-token `jti`; the ack handler no longer degrades to a table-wide `WHERE 1=1` status rewrite when the message id is missing.

### Security

- Resolved the real CodeQL critical/high findings — SSRF in the automation rule-engine, stored XSS in the admin chat media URL, request-body type confusion in contact tags, insecure randomness in the org temp password, and ReDoS in the SDK URL join — and cleared the code-scanning tab to **0 open** (verified false positives dismissed with justifications).
- Hardened the lockfile so Dependabot regenerations can't swap the runtime git dependency `libsignal` to an unreachable SSH URL (`pnpm.overrides` HTTPS pins + a CI guard), and pinned the WhatsApp Web engine version served air-gap-safe from local nginx.
- Session revocation on logout; SSRF-guarded webhook delivery; org-scoped roles.

### Removed

- Deleted a dead, unauthenticated duplicate WebSocket gateway (`RealtimeGateway` / `WsApiKeyGuard`); realtime is served only by the authenticated `EventsGateway`.

## [1.0.0] - 2026-05-24

### Aligned

- Workspace version pinned to `1.0.0` across all `package.json` files (`multiwa`, `@multiwa/api`, `@multiwa/admin`, `@multiwa/worker`, `@multiwa/core`, `@multiwa/database`, `@multiwa/engines`, `@multiwa/sdk`, `@multiwa/chatwoot-bridge`, `n8n-nodes-multiwa`). README version badge updated to match.

### Documentation

- Aligned all public docs (`docs/03-quick-start.md`, `docs/07-api-specification.md`, `docs/09-webhook-events.md`, `docs/10-messaging.md`, `docs/12-automation.md`, `docs/16-deployment-docker.md`, `docs/18-configuration-reference.md`, `docs/README.md`) with the actual API: Docker base URL `http://localhost:3333/api/v1`, Swagger UI at `/api/docs`, Admin at `http://localhost:3001`, header `x-api-key`.
- Replaced incorrect endpoint paths with controller-verified ones. The WhatsApp QR is now correctly documented as `GET /accounts/:accountId/profiles/:profileId/qr` (previous docs incorrectly listed `GET /profiles/:id/qr`). The Auto-reply API uses `/autoreply` rules base (previous docs used the non-existent `/autoreply/rules`). The Automation Flow API uses `/automation` (previous docs used the non-existent `/automation/flows`).
- Added a Production Checklist and a Troubleshooting matrix to the Docker deployment guide.
- Called out the build-time semantics of `NEXT_PUBLIC_API_URL` in the configuration reference and in the deployment guide.

### SDK Package Readiness

- TypeScript SDK (`packages/sdk`): `package.json` `exports["."]` reordered so the `types` condition fits inside each `import`/`require` branch using the correct `.d.mts`/`.d.ts` files. The tsup build warning about an ineffective `types` condition is gone. Added `homepage`, `bugs`, `engines.node`, `sideEffects: false`, `publishConfig.access`, `repository.directory`, and `./package.json` to `exports`. Build now produces CJS, ESM, and dual DTS artifacts; `npm pack --dry-run` packages 7 files (LICENSE, README.md, dist/index.{d.mts,d.ts,js,mjs}, package.json) at 9.3 kB.
- Python SDK (`packages/sdk-python`): `pyproject.toml` URLs updated from the placeholder `github.com/multiwa/multiwa-python` to the real `github.com/ribato22/MultiWA`. `Development Status` relaxed from `5 - Production/Stable` to `4 - Beta` until the package is verified on PyPI. Added `Issues` and `Changelog` URLs plus Python 3.13 to the classifier list. Author email placeholder removed.
- PHP SDK (`packages/sdk-php`): `composer.json` gains a `homepage`, a `support.issues` and `support.source` block, an author `homepage` field, and `minimum-stability: stable`. The placeholder author email was removed.
- LICENSE (MIT) was copied into each of the three SDK package directories so the published tarball includes it.
- Public registry publishing for `@multiwa/sdk` (NPM), `multiwa` (PyPI), and `multiwa/multiwa-php` (Packagist) is **still not yet verified** and remains a follow-up. The READMEs continue to instruct in-repo install paths.

### Notes

- In-repo SDKs (`packages/sdk`, `packages/sdk-python`, `packages/sdk-php`) are part of this release. Public registry publishing for `@multiwa/sdk` (NPM), `multiwa-sdk` (PyPI), and `multiwa/sdk` (Packagist) is **not yet verified and is tracked as a follow-up**. Install from this repository or via the local package path until those registries are confirmed.
- The only verified public image is `ribato/multiwa-api` on Docker Hub. Other image names that appeared in earlier docs (`multiwa/api`, `multiwa/admin`, `multiwa/multiwa`) were not resolvable and have been removed from public docs.

## [0.0.1] - 2026-02-16

### Added
- **Multi-engine architecture** — Pluggable WhatsApp engine adapters (whatsapp-web.js, Baileys)
- **Admin Dashboard** — Full-featured Next.js dashboard with real-time session monitoring
- **Visual Automation Builder** — Drag & drop flow builder for message automation
- **Knowledge Base** — AI-powered auto-reply using document context (OpenAI-compatible API)
- **Broadcast System** — Bulk messaging with template support and delivery tracking
- **Contact Management** — Import/export contacts, tagging, and segmentation
- **Template System** — Reusable message templates with variable substitution
- **Webhook System** — Real-time event notifications to external services
- **API Key Management** — Multiple API keys with scoping and expiration
- **Push Notifications** — Browser push notifications via Web Push API
- **SMTP Email** — Configurable email notifications for critical events
- **Audit Logging** — Comprehensive audit trail for all operations
- **Plugin System** — Extensible plugin architecture for custom functionality
- **SDKs** — Official TypeScript, Python, and PHP SDKs
- **GDPR Compliance** — Data export and deletion endpoints
- **Docker Support** — Production-ready Docker Compose with Nginx reverse proxy
- **GitHub CI/CD** — Automated lint, build, test, and Docker build pipeline
- **Worker Service** — BullMQ-based background job processor (messages, automation, webhooks, scheduled tasks)
- **Demo Mode** — Read-only sandbox mode (`DEMO_MODE=true`) with API guard blocking mutations and frontend banner
- **Dashboard Screenshots** — 11 screenshots of admin UI in `docs/screenshots/`
- **Demo Mode Documentation** — New docs page explaining demo mode setup and architecture

### Changed
- **Configuration Reference** — Translated from Indonesian to English

### Security
- Helmet security headers (API)
- CSP headers (Admin UI)
- JWT authentication with refresh tokens
- API key encryption at rest
- Rate limiting and input validation
