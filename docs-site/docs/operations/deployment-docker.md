---
sidebar_position: 1
title: "Docker Deployment"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/16-deployment-docker.md
---

# Docker Deployment

Production deployment with Docker and Docker Compose.

The repository ships two compose files at its root:

- `docker-compose.yml` runs `postgres`, `redis`, `api`, `worker` and `admin` on one machine, plus `nginx` with `--profile full`. It publishes the API (3333) and the dashboard (3001) on every interface, and PostgreSQL and Redis on the host's loopback. Use it to try MultiWA, or to develop against it.
- `docker-compose.production.yml` is the stack for a server. Only `nginx` publishes ports (80 and 443), every container's logs are rotated, and the API trusts the proxy's forwarded address. See [Production stack](#production-stack).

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
# Edit .env: set strong values for JWT_SECRET, JWT_REFRESH_SECRET, ENCRYPTION_KEY,
# DB_PASSWORD, NEXT_PUBLIC_API_URL, and CORS_ORIGINS.

# 3. Start the stack
docker compose up -d

# 4. (Optional) Add the Nginx reverse proxy
docker compose --profile full up -d
```

Default exposed endpoints once the stack is up:

| Service | URL |
|---------|-----|
| Admin Dashboard | http://localhost:3001 |
| API | http://localhost:3333/api/v1 |
| Swagger UI | http://localhost:3333/api/docs |
| PostgreSQL | 127.0.0.1:5433 (`DB_PORT`, mapped from `postgres:5432`) |
| Redis | 127.0.0.1:6380 (`REDIS_PORT`, mapped from `redis:6379`) |

The API container listens on `3333` because `docker-compose.yml` sets `API_PORT=3333`. The Admin container listens on `3001`.

---

## Production stack

`docker-compose.production.yml` reads its settings from `.env` next to it, like every compose file. Start from the production template:

```bash
cp .env.production.example .env
# Set every CHANGE_ME: DB_PASSWORD, REDIS_PASSWORD, JWT_SECRET, JWT_REFRESH_SECRET, ENCRYPTION_KEY.
# Set ADMIN_URL and API_URL to the addresses the browser uses.
docker compose -f docker-compose.production.yml up -d --build
```

- **The file must be named `.env`.** Compose does not read `.env.production`.
- **A container gets only the variables its service lists in the compose file.** A setting the file does not pass does nothing. [18 - Configuration Reference](<configuration-reference.md>) lists the settings.
- **One address needs no CORS.** The bundled `docker/nginx/nginx.conf` serves the dashboard at `/`, and the API under `/api/` and `/socket.io/`, on one address. With `API_URL` equal to `ADMIN_URL`, the dashboard and the API share an origin. With the API on another host, set `CORS_ORIGINS` to `ADMIN_URL`.
- **`API_URL` is baked into the dashboard at build time.** Rebuild the admin image after you change it.
- **Use the same file every time.** Every later `docker compose` command takes the same `-f docker-compose.production.yml`. So do `scripts/backup.sh` and `scripts/restore.sh`, through `COMPOSE_FILE=docker-compose.production.yml`.

---

## Service Definitions (excerpt from `docker-compose.yml`)

```yaml
services:
  api:
    build:
      context: .
      dockerfile: docker/Dockerfile.api
    container_name: multiwa-api
    environment:
      NODE_ENV: production
      DATABASE_URL: postgresql://multiwa:${DB_PASSWORD:-multiwa123}@postgres:5432/${DB_NAME:-multiwa}?schema=public
      REDIS_URL: redis://redis:6379
      API_PORT: 3333
      API_HOST: 0.0.0.0
      JWT_SECRET: ${JWT_SECRET:-change-this-to-a-random-secret}
      JWT_REFRESH_SECRET: ${JWT_REFRESH_SECRET:-change-this-refresh-secret}
      ENCRYPTION_KEY: ${ENCRYPTION_KEY:-}
      CORS_ORIGINS: ${CORS_ORIGINS:-http://localhost:3001,http://localhost:3333}
      DEFAULT_ENGINE: ${DEFAULT_ENGINE:-whatsapp-web-js}
      SESSIONS_DIR: /data/sessions
      STORAGE_PATH: /data/media
    ports:
      - "${API_PORT:-3333}:3333"
    volumes:
      - sessions_data:/data/sessions
      - media_data:/data/media
    depends_on:
      postgres: { condition: service_healthy }
      redis:    { condition: service_healthy }
    healthcheck:
      test: ["CMD", "wget", "-q", "--spider", "http://localhost:3333/api/docs"]

  admin:
    build:
      context: .
      dockerfile: docker/Dockerfile.admin
      args:
        NEXT_PUBLIC_API_URL: ${NEXT_PUBLIC_API_URL:-http://localhost:3333}
    container_name: multiwa-admin
    environment:
      NODE_ENV: production
      NEXT_PUBLIC_API_URL: ${NEXT_PUBLIC_API_URL:-http://localhost:3333}
    ports:
      - "${ADMIN_PORT:-3001}:3001"

  postgres:
    image: postgres:16-alpine
    container_name: multiwa-postgres

  redis:
    image: redis:7-alpine
    container_name: multiwa-redis
```

> `NEXT_PUBLIC_API_URL` is **baked into the admin client bundle at build time**. If you change its value, you must rebuild the admin image: `docker compose build --no-cache admin && docker compose up -d --no-deps --force-recreate admin`.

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
| `NEXT_PUBLIC_API_URL` | Public URL the browser uses to reach the API (`API_URL` in `docker-compose.production.yml`) | Must match the origin users hit (e.g., `https://api.example.com`); build-time |
| `CORS_ORIGINS` | Comma-separated allowed origins | Include the admin origin (e.g., `https://admin.example.com`) |
| `DEFAULT_ENGINE` | `whatsapp-web-js` or `baileys` | Defaults to `whatsapp-web-js` |

Uploaded media stays on the `media_data` volume unless you set `STORAGE_TYPE=s3` and point MultiWA at an S3-compatible store of your own (AWS S3, Cloudflare R2, Backblaze B2, a MinIO you run). The compose files bundle no object store.

| Variable | Description |
|----------|-------------|
| `STORAGE_TYPE` | `local` (default) or `s3` |
| `S3_ENDPOINT` | Required with `s3`, e.g. `https://s3.amazonaws.com` |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | Required with `s3` |
| `S3_BUCKET` | Defaults to `multiwa-media` |

The full reference is in [18-configuration-reference.md](<configuration-reference.md>).

---

## Reverse Proxy (Nginx)

Single public origin serving the Admin UI, with API calls reverse-proxied under `/api`:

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

If you put the Admin on a different subdomain than the API (e.g., `admin.example.com` and `api.example.com`), update `NEXT_PUBLIC_API_URL` and `CORS_ORIGINS` accordingly, then **rebuild the admin image** so the new API URL is baked into the client bundle. The dashboard opens its realtime connection on its own address, so the admin's proxy must still forward `/socket.io/` to the API, as above.

`docker/nginx/example.conf` is a fuller TLS example for an Nginx in front of the API alone: it serves a static landing page at `/`, not the admin.

---

## Calls answered in the dashboard

Agents can answer WhatsApp calls in the dashboard through a media server in the API ([Calls answered in the dashboard](<../features/calls.md>)). It is off by default. To turn it on:

1. In `.env`, set `CALLS_MEDIA_ENABLED=true`, and `CALLS_MEDIA_ANNOUNCED_ADDRESS` to the address the agents' browsers reach the host on (its LAN address or host name). The engines must run in the API: `ENGINE_HOST=api`, the default.
2. Publish the media port, `CALLS_MEDIA_PORT` (default `40000`), UDP and TCP, with the overlay file:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.calls-media.yml up -d
   # with Nginx too
   docker compose --profile full -f docker-compose.yml -f docker-compose.calls-media.yml up -d
   ```

3. Open the firewall: the agents' subnet must reach that port on that address, over UDP (preferred) and TCP (the fallback). Call audio goes straight to the API, never through Nginx. Agents outside the LAN need a TURN server, in `CALLS_MEDIA_ICE_SERVERS`.
4. Serve the admin over HTTPS: browsers give the microphone to a secure origin only. The admin sends `Permissions-Policy: microphone=(self)`; a proxy must not replace it with a policy that leaves the microphone out.
5. Have the proxy on the dashboard's address forward `/socket.io/` to the API, with WebSocket upgrades: the dashboard opens its realtime connection on its own address, so with the admin on a subdomain of its own, that is the admin's proxy. Give the announcement upload a request body of 3 MB (a file of at most 2 MB, plus the multipart framing) and a 120 s read timeout. The example above does both.

Recording needs a recordings storage: the stock Compose files keep the recordings on volumes of their own (see [Call recordings](<configuration-reference.md#call-recordings>)).

---

## Health Checks

```bash
# API (matches the compose healthcheck)
curl -fsSI http://localhost:3333/api/docs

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
- [ ] `NEXT_PUBLIC_API_URL` matches the URL the browser will use, and the admin image has been rebuilt after any change.
- [ ] TLS is terminated in front of the stack (Nginx, Traefik, Caddy, or a managed load balancer).
- [ ] Database and Redis are not exposed to the public internet.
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
| Admin loads but every API call is `Network Error` | `NEXT_PUBLIC_API_URL` mismatched, or CORS blocking | Verify `NEXT_PUBLIC_API_URL` in `.env`, rebuild admin (`docker compose build --no-cache admin`), and confirm the value appears in `CORS_ORIGINS`. |
| Admin shows `localhost:3333` from a browser on another machine | Build-time `NEXT_PUBLIC_API_URL` was left as the default | Set `NEXT_PUBLIC_API_URL` to a reachable URL, then rebuild the admin image. |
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
