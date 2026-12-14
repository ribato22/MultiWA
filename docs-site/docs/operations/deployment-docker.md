---
sidebar_position: 1
title: "Docker Deployment"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/16-deployment-docker.md
---

# Docker Deployment

Production deployment with Docker and Docker Compose.

The repository ships two compose files at its root. Both run the release images (`ghcr.io/ribato22/multiwa-api`, `-worker` and `-admin`) of the release you checked out:

- `docker-compose.yml` runs `postgres`, `redis`, `api`, `worker`, `admin` and `caddy` on one machine. Only `caddy` publishes the HTTP ports, on every interface, over plain HTTP: the dashboard with the API under `/api/` on 3001, and the API alone on 3333 ([`docker/caddy/Caddyfile.local`](https://github.com/ribato22/MultiWA/blob/main/docker/caddy/Caddyfile.local)). The API trusts the proxy's forwarded address. PostgreSQL and Redis are published on the host's loopback. Use it to try MultiWA, or to develop against it.
- `docker-compose.production.yml` is the stack for a server. Only `caddy` publishes ports (80 and 443): it serves the dashboard and the API over HTTPS on one name. Every container's logs are rotated, and the API trusts the proxy's forwarded address. See [Production stack](#production-stack).

`docker-compose.build.yml` builds the images from your checkout instead ([Building the images yourself](#building-the-images-yourself)).

The compose files are the source of truth for ports, environment variables and healthchecks. The snippets in this guide are illustrations only.

> **Host with no registry access?** This guide assumes the host can pull images.
> If yours cannot and you carry image tarballs across instead, see
> [22 - Air-gapped Deploy](<air-gapped-deploy.md>) — it covers building,
> verifying and gating that path, and the failure modes specific to it.

---

## Quick Deploy

```bash
# 1. Clone the repository
git clone https://github.com/ribato22/MultiWA.git
cd MultiWA

# 2. Copy the Docker environment template and review it
cp .env.docker .env
# The API generates JWT_SECRET, JWT_REFRESH_SECRET and ENCRYPTION_KEY on its first start
# unless you set them. Set DB_PASSWORD before the first start on a shared machine.

# 3. Start the stack: it pulls the release images
docker compose up -d
```

Default exposed endpoints once the stack is up:

| Service | URL |
|---------|-----|
| Admin Dashboard | http://localhost:3001 |
| API | http://localhost:3333/api/v1 |
| Swagger UI | http://localhost:3333/api/docs |
| PostgreSQL | 127.0.0.1:5433 (`DB_PORT`, mapped from `postgres:5432`) |
| Redis | 127.0.0.1:6380 (`REDIS_PORT`, mapped from `redis:6379`) |

Inside their containers the API listens on `3333` and the dashboard on `3001`; neither publishes a port. Caddy serves them on the host's `ADMIN_PORT` (3001) and `API_PORT` (3333), and sends each call's client address to the API in `X-Forwarded-For`, which the API trusts from its Docker network ([`TRUST_PROXY`](<configuration-reference.md#trust_proxy>)).

---

## Production stack

`docker-compose.production.yml` reads its settings from `.env` next to it, like every compose file. Start from the production template:

```bash
cp .env.production.example .env
# Set every CHANGE_ME: DB_PASSWORD, REDIS_PASSWORD, JWT_SECRET, JWT_REFRESH_SECRET, ENCRYPTION_KEY.
# Set MULTIWA_DOMAIN to the name people open, and MULTIWA_TLS (below).
docker compose -f docker-compose.production.yml up -d
```

- **The file must be named `.env`.** Compose does not read `.env.production`.
- **The api and the worker get every variable in `.env`.** The compose file adds defaults for the settings it lists. [18 - Configuration Reference](<configuration-reference.md>) lists them all. The dashboard and Caddy get only what their services list.
- **One address, so no CORS.** Caddy serves the dashboard at `/`, the API under `/api/` and `/socket.io/`, and the API's health at `/health`, all on `MULTIWA_DOMAIN` (`docker/caddy/Caddyfile`). The dashboard calls the API on its own address, so it needs no setting for it.
- **Use the same file every time.** Every later `docker compose` command takes the same `-f docker-compose.production.yml`. So do `scripts/backup.sh` and `scripts/restore.sh`, through `COMPOSE_FILE=docker-compose.production.yml`.

### HTTPS

Caddy gets the certificate for `MULTIWA_DOMAIN` that `MULTIWA_TLS` names, and renews it:

| `MULTIWA_TLS` | Certificate | What it needs |
|---|---|---|
| `auto` (default) | From Let's Encrypt or ZeroSSL | The name's DNS points at the server, and ports 80 and 443 are open to the internet |
| `internal` | From Caddy's own CA, for a private network | Browsers warn until they trust its root: `/data/caddy/pki/authorities/local/root.crt` in the `caddy` container |
| `cert` | Your own | `cert.pem` (the full chain) and `key.pem` in `docker/caddy/certs`. Restart `caddy` after you replace them |

Any other value stops Caddy at its start. Git ignores `*.pem` files, so your key stays out of commits. Caddy keeps its certificates, and its own CA, on the `caddy_data` volume. `HTTP_PORT` and `HTTPS_PORT` change the published ports, but `auto` needs 80 and 443.

---

## Building the images yourself

`docker-compose.build.yml` builds the api, worker and admin images from your checkout, in place of the release images. It tags them `multiwa-<service>:local`, so pulling a release never replaces them:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
docker compose -f docker-compose.production.yml -f docker-compose.build.yml up -d --build
```

Every later command takes the same `-f` files. Two build arguments are baked into the dashboard:

- `NEXT_PUBLIC_API_URL` (default `http://localhost:3333`): where the browser opens the realtime connection when the dashboard is opened on `localhost`. Opened anywhere else, the dashboard uses its own address.
- `INTERNAL_API_URL` (default `http://api:3333`): where the dashboard's server passes `/api` on to.

Rebuild the admin image after you change either: `docker compose -f docker-compose.yml -f docker-compose.build.yml build --no-cache admin`.

---

## One instance

Run one api and one worker. The process that hosts the WhatsApp engines (the api, or the worker with `ENGINE_HOST=worker`) connects the session of every profile, and when two processes connect the same session, WhatsApp logs it out.

The engine host holds a PostgreSQL advisory lock for as long as it runs the engines, on a connection of its own named `multiwa-engine-host`. PostgreSQL frees the lock when that connection closes, also when the process crashes. A second engine host (a second replica, or an api and a worker that disagree on `ENGINE_HOST`) starts no engine while the first one runs. It does the rest of its work, but a send through it fails, because its profiles are connected in the other process. It logs once a minute that another process runs the engines, and starts them within 5 seconds of the first one stopping. A deploy that starts the new container before it stops the old one hands the engines over the same way.

The process that holds the lock:

```sql
SELECT s.pid, s.client_addr, s.backend_start
FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid
WHERE l.locktype = 'advisory' AND l.granted AND s.application_name = 'multiwa-engine-host';
```

An engine host that loses its connection to PostgreSQL keeps its engines running and takes the lock again. If another process took the lock first, the engine host logs every minute that two processes may run the same sessions, until you stop one of them.

Behind PgBouncer in transaction mode, a session lock does not hold. Point `DATABASE_URL` at PostgreSQL itself, or set `ENGINE_HOST_LOCK=off` and run one engine host yourself.

---

## The user the containers run as

The api, the worker and the admin run as the `node` user (uid 1000), not root. The api and the worker start as root
for one step: each directory they write (`/data/*`, and wherever `SESSIONS_DIR`, `STORAGE_PATH`, `CALL_RECORDINGS_PATH`
and `CALL_RECORDINGS_TMP` point) that is not `node`'s yet is given to `node`, and then they run as `node`. Volumes made
by an older image, which ran as root, are handed over at the first start of the new one, so that start takes longer on
a large sessions or media volume. A later start only reads the tree, and hands over what an older image wrote there
after a rollback. A bind mount's files belong to uid 1000 on the host afterwards.

---

## Required Environment Variables

| Variable | Description | Notes |
|----------|-------------|-------|
| `DB_PASSWORD` | PostgreSQL password | Set a strong value before first `up -d`; it becomes the password baked into the volume. |
| `JWT_SECRET` | Secret for JWT access tokens | `openssl rand -base64 64` |
| `JWT_REFRESH_SECRET` | Secret for JWT refresh tokens | Independent of `JWT_SECRET` |
| `ENCRYPTION_KEY` | Encrypts sensitive fields at rest | `openssl rand -hex 32` |
| `MULTIWA_DOMAIN` | The name people open: Caddy serves the stack on it | `docker-compose.production.yml` only; it refuses to start without it |
| `CORS_ORIGINS` | Comma-separated allowed origins | Only for a dashboard on another address than the API (e.g., `https://admin.example.com`) |
| `DEFAULT_ENGINE` | `whatsapp-web-js` or `baileys` | Defaults to `whatsapp-web-js` |

Uploaded media stays on the `media_data` volume unless you set `STORAGE_TYPE=s3` and point MultiWA at an S3-compatible store of your own (AWS S3, Cloudflare R2, Backblaze B2, a MinIO you run). The compose files bundle no object store.

| Variable | Description |
|----------|-------------|
| `STORAGE_TYPE` | `local` (default) or `s3` |
| `S3_ENDPOINT` | Required with `s3`, e.g. `https://s3.amazonaws.com` |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | Required with `s3` |
| `S3_BUCKET` | Defaults to `multiwa-media` |

The server's owner can set the storage in Settings → Storage instead. It applies when the api and the worker restart, and moves no files. With `ENGINE_HOST=worker`, set `ENCRYPTION_KEY` in `.env`, so that the worker can read the saved keys too.

The full reference is in [18-configuration-reference.md](<configuration-reference.md>).

---

## Another reverse proxy

To put a proxy of your own in front instead of Caddy (nginx, Traefik, a load balancer), route as `docker/caddy/Caddyfile` does: `/api/` and `/socket.io/` (with WebSocket upgrades) to the API on 3333, everything else to the dashboard on 3001. Send the client's address in `X-Forwarded-For`, and set [`TRUST_PROXY`](<configuration-reference.md#trust_proxy>) to the proxy's address. `docker/nginx/nginx.conf` does this for an nginx on the compose network. An nginx on the host, in front of `docker-compose.yml`'s published ports:

```nginx
server {
    listen 443 ssl http2;
    server_name multiwa.example.com;

    ssl_certificate     /etc/letsencrypt/live/multiwa.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/multiwa.example.com/privkey.pem;

    # Admin (Next.js)
    location / {
        proxy_pass         http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }

    # The calls announcement upload: up to 2 MB, checked by the API, above Nginx's 1 MB default. A slow
    # recordings store can hold the API for about a minute. A regex location wins over the /api/ prefix below.
    location ~ ^/api/v1/profiles/[^/]+/calls-announcement$ {
        client_max_body_size 3m;
        proxy_read_timeout   120s;
        proxy_pass         http://127.0.0.1:3333;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }

    # API + Swagger
    location /api/ {
        proxy_pass         http://127.0.0.1:3333;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }

    # Socket.IO (WebSocket upgrade)
    location /socket.io/ {
        proxy_pass         http://127.0.0.1:3333;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade    $http_upgrade;
        proxy_set_header   Connection "upgrade";
        proxy_set_header   Host       $host;
    }
}
```

With the API on another address than the dashboard (e.g., `api.example.com` and `admin.example.com`), add the dashboard's address to `CORS_ORIGINS`. The dashboard still calls the API on its own address, through its server, and opens its realtime connection there too, so the dashboard's proxy must forward `/socket.io/` to the API, as above.

`docker/nginx/example.conf` is a fuller TLS example for an Nginx in front of the API alone: it serves a static landing page at `/`, not the admin.

---

## Calls answered in the dashboard

Agents can answer WhatsApp calls in the dashboard through a media server in the API ([Calls answered in the dashboard](<../features/calls.md>)). It is off by default. To turn it on:

1. In `.env`, set `CALLS_MEDIA_ENABLED=true`, and `CALLS_MEDIA_ANNOUNCED_ADDRESS` to the address the agents' browsers reach the host on (its LAN address or host name). The engines must run in the API: `ENGINE_HOST=api`, the default.
2. Publish the media port, `CALLS_MEDIA_PORT` (default `40000`), UDP and TCP, with the overlay file:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.calls-media.yml up -d
   # the production stack
   docker compose -f docker-compose.production.yml -f docker-compose.calls-media.yml up -d
   ```

3. Open the firewall: the agents' subnet must reach that port on that address, over UDP (preferred) and TCP (the fallback). Call audio goes straight to the API, never through the proxy. Agents outside the LAN need a TURN server, in `CALLS_MEDIA_ICE_SERVERS`.
4. Serve the admin over HTTPS: browsers give the microphone to a secure origin only. The admin sends `Permissions-Policy: microphone=(self)`; a proxy must not replace it with a policy that leaves the microphone out.
5. Have the proxy on the dashboard's address forward `/socket.io/` to the API, with WebSocket upgrades: the dashboard opens its realtime connection on its own address, so with the admin on a subdomain of its own, that is the admin's proxy. Give the announcement upload a request body of 3 MB (a file of at most 2 MB, plus the multipart framing) and a 120 s read timeout. Caddy does both as it is; the nginx example above sets them.

Recording needs a recordings storage: the stock Compose files keep the recordings on volumes of their own (see [Call recordings](<configuration-reference.md#call-recordings>)).

---

## Health Checks

```bash
# API (matches the compose healthcheck)
curl -fsSI http://localhost:3333/api/docs

# API readiness: "ready" when the API reaches PostgreSQL and Redis; otherwise a 503 that names the failing check
curl -sS http://localhost:3333/api/v1/health/ready

# PostgreSQL
docker exec multiwa-postgres pg_isready -U multiwa

# Redis
docker exec multiwa-redis redis-cli ping
# Expected: PONG

# Admin
curl -fsSI http://localhost:3001/

# Worker logs (last 40 lines)
docker logs --tail 40 multiwa-worker
```

The compose file ships container-level healthchecks for the API (`/api/docs`), PostgreSQL (`pg_isready`), and Redis. `docker ps` shows `(healthy)` once they pass.

To be alerted when a number disconnects, sends stall, a queue backs up, the disk fills or PostgreSQL or Redis stops answering, scrape `/metrics` with Prometheus and load the alert rules in [Monitoring](<monitoring.md>).

---

## Backup and Restore

```bash
scripts/backup.sh                                  # the database, the api's /data and .env, into backups/
scripts/restore.sh backups/db-<stamp>.dump         # puts a set back
```

The api's `/data` holds the WhatsApp sessions, the secrets it generated, uploads and call recordings. A backup lets anyone sign in as your WhatsApp numbers and your server, so protect it like a password. [Backup and Restore](<database-backup.md>) explains what the scripts do and how to run them every night.

---

## Production Checklist

Before exposing the deployment to real users, confirm:

- [ ] Strong, unique values for `JWT_SECRET`, `JWT_REFRESH_SECRET`, `ENCRYPTION_KEY`, and `DB_PASSWORD` (no defaults from `.env.docker`).
- [ ] `NODE_ENV=production` is set in the API container.
- [ ] `CORS_ORIGINS` only lists the real public origins; localhost removed.
- [ ] `MULTIWA_DOMAIN` is the name people open, and `curl -sI https://<that name>/health` shows a valid certificate.
- [ ] TLS is terminated in front of the stack: Caddy in `docker-compose.production.yml`, or a proxy of your own.
- [ ] Database and Redis are not exposed to the public internet.
- [ ] One api and one worker run ([One instance](#one-instance)).
- [ ] `scripts/backup.sh` runs every night, and its sets are copied off the server ([Backup and Restore](<database-backup.md>)).
- [ ] A restore has been tried at least once.
- [ ] Webhook delivery uses HTTPS endpoints and HMAC secrets where applicable.
- [ ] Logs and metrics are shipped somewhere persistent (Loki, ELK, CloudWatch, etc.).
- [ ] If agents answer calls in the dashboard: the admin is on HTTPS, the media port is open to the agents only, and recording is turned on only once the recordings storage passed its privacy check.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `Bind for 0.0.0.0:3333 failed: port is already allocated` | Another process or container holds the port | Stop the conflicting process, or override `API_PORT` / `ADMIN_PORT` in `.env`. |
| `multiwa-api` keeps restarting | `JWT_SECRET` missing or DB URL wrong | `docker logs multiwa-api` and fix the env, then `docker compose up -d`. |
| Admin loads but every API call is `Network Error` | The API is down, or an admin you built passes `/api` to the wrong address | `docker compose ps` and the API's logs; for an admin you built, check `INTERNAL_API_URL` ([Building the images yourself](#building-the-images-yourself)). |
| Realtime updates never arrive in a dashboard opened from another machine | `docker-compose.yml` has no proxy for `/socket.io/` on the dashboard's address | Use `docker-compose.production.yml` (Caddy), or a proxy of your own that forwards `/socket.io/` to the API. |
| `caddy` logs `obtaining certificate` errors | With `MULTIWA_TLS=auto`, the CA could not reach the server for `MULTIWA_DOMAIN` | Point the name's DNS at the server and open ports 80 and 443, or use `internal` or `cert` ([HTTPS](#https)). |
| WhatsApp keeps asking for the QR code on every restart | `sessions_data` volume not persistent or wrong mount | Confirm the volume is declared (`docker volume inspect multiwa_sessions_data`) and not pruned. |
| `pg_isready` fails | Postgres container unhealthy or wrong credentials | Check `docker logs multiwa-postgres`; common causes are `DB_PASSWORD` changed after the volume was initialized. |
| `redis-cli ping` returns no PONG | Redis not started or different password | `docker logs multiwa-redis`; if you set a Redis password ensure `REDIS_URL` uses it. |
| Someone forgot their password, and no reset email comes | The server sends no email: no SMTP in Settings → Notifications, nor `SMTP_*` | An owner or admin makes the person's reset link in Settings → Team. For the owner: `docker exec multiwa-api node dist/cli/password-reset-link.js owner@example.com` prints one, on [`ADMIN_URL`](<configuration-reference.md#admin_url>). |
| `curl http://localhost:3333/api/docs` returns 404 | Wrong port, or the API is still booting | Wait for `MultiWA Gateway API running` in the API logs; verify port mapping with `docker port multiwa-api`. |
| Chat shows "Image not available"; the message has `hasMedia` but no `mimetype`; the log says `Failed to download media` | WhatsApp Web rejected the download (the `patches/whatsapp-web.js` patch forwards the declared mimetype for this) or the file was not available yet | Run an image that includes the patch, then recover the files WhatsApp still holds with `scripts/backfill-inbound-media.js` (below). |

### Recovering inbound media that was saved without its file

`scripts/backfill-inbound-media.js` downloads those files again through the running WhatsApp Web page and
merges them into `messages.content`, the same way a live message is stored (5 MiB inline cap). It runs inside
the api container, changes the database only with `--apply`, and never touches a row that already has media.
It processes the oldest messages first, `--limit` at a time.

```bash
docker cp scripts/backfill-inbound-media.js multiwa-api:/tmp/
docker exec multiwa-api node /tmp/backfill-inbound-media.js --since=2026-10-02              # counts only
docker exec multiwa-api node /tmp/backfill-inbound-media.js --since=2026-10-02 --check      # is each message still in the page?
docker exec multiwa-api node /tmp/backfill-inbound-media.js --since=2026-10-02 --apply --limit=50
```

Only messages that WhatsApp Web still holds can be recovered, and only while the file is still on WhatsApp's
servers; the others are reported as unavailable and left alone.

You can also use these as a quick sanity probe:

```bash
docker exec multiwa-api sh -c 'echo NODE_ENV=$NODE_ENV'   # expect: production
docker exec multiwa-api sh -c 'echo PORT=$API_PORT'       # expect: 3333
```

---

[← n8n Integration](<../sdks/n8n-integration.md>) · [Documentation Index](<../intro.md>) · [Development Guide →](<development.md>)
