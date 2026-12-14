#!/usr/bin/env bash
# Starts the api, worker and admin images that CI just built, against a throwaway PostgreSQL and Redis, and checks
# that each one serves. A build alone does not cover this: the api's entrypoint (secrets made on the first start, the
# migrations applied to an empty database, and an upgraded database baselined), the worker's connection to Redis, and
# the dashboard's server.
#
#   scripts/smoke-images.sh [tag]     # the images multiwa-api:<tag>, multiwa-worker:<tag>, multiwa-admin:<tag>; default: test
#
# A failed check exits non-zero and prints the containers' last log lines. Nothing is left behind either way.
set -euo pipefail

tag="${1:-test}"
p="multiwa-smoke-$$"
started=()

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    for c in ${started[@]+"${started[@]}"}; do
      echo "── last log lines of $c"
      docker logs --tail 100 "$c" 2>&1 || true
    done
  fi
  [ "${#started[@]}" -eq 0 ] || docker rm -f "${started[@]}" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

# On Docker's default bridge, with no network of its own: a busy Docker host may have no address pool left for one.
# The containers reach each other by address.
start() { local name="$p-$1"; shift; docker run -d --name "$name" "$@" >/dev/null; started+=("$name"); }
address() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$p-$1"; }
# Tries a check once a second for up to $1 seconds. The last try runs with its output shown, so a check that never
# passes says why.
within() { local secs="$1"; shift; for _ in $(seq "$secs"); do if "$@" >/dev/null 2>&1; then return 0; fi; sleep 1; done; "$@"; }
port() { docker port "$p-$1" "$2" | head -n1 | sed 's/.*://'; }

start db -e POSTGRES_USER=multiwa -e POSTGRES_PASSWORD=smoke -e POSTGRES_DB=multiwa postgres:16-alpine
start redis redis:7-alpine
within 60 docker exec "$p-db" pg_isready -h 127.0.0.1 -U multiwa -d multiwa

env=(-e "DATABASE_URL=postgresql://multiwa:smoke@$(address db):5432/multiwa" -e "REDIS_URL=redis://$(address redis):6379")

start api "${env[@]}" -p 127.0.0.1::3333 "multiwa-api:$tag"
within 180 curl -fsS "http://127.0.0.1:$(port api 3333)/api/v1/health/ready"
echo "✓ api: ready (it reached the database and Redis, after applying the migrations to the empty database)"

start worker "${env[@]}" -p 127.0.0.1::3002 "multiwa-worker:$tag"
within 90 curl -fsS "http://127.0.0.1:$(port worker 3002)/"
echo "✓ worker: healthy (it reached Redis)"

start admin -p 127.0.0.1::3001 "multiwa-admin:$tag"
within 90 curl -fsS -o /dev/null "http://127.0.0.1:$(port admin 3001)/"
echo "✓ admin: serves its first page"

# Caddy in front, with docker/caddy/Caddyfile and the image docker-compose.production.yml names. Its own CA signs the
# certificate here (MULTIWA_TLS=internal), so curl skips the check.
caddy_image=$(sed -n 's/^ *image: \(caddy:[^ ]*\)$/\1/p' docker-compose.production.yml)
start caddy --add-host "api:$(address api)" --add-host "admin:$(address admin)" -e MULTIWA_DOMAIN=localhost \
  -e MULTIWA_TLS=internal -v "$PWD/docker/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" -p 127.0.0.1::443 "$caddy_image"
# grep reads to the end (no -q): curl writing into a closed pipe would fail the check under pipefail.
proxied() { curl -fsSk "https://localhost:$(port caddy 443)$1"; }
within 60 proxied /api/v1/health/ready
proxied /health | grep '"status":"ok"' >/dev/null
proxied '/socket.io/?EIO=4&transport=polling' | grep '"sid"' >/dev/null
proxied / | grep -i '<html' >/dev/null
echo "✓ caddy: serves the API under /api/ and /socket.io/, its health at /health, and the dashboard at /, over HTTPS"

# Caddy as docker-compose.yml runs it (docker/caddy/Caddyfile.local), with the image that file names: plain HTTP, the
# dashboard with the API under /api/ on 3001, and the API alone on 3333.
local_caddy_image=$(sed -n 's/^ *image: \(caddy:[^ ]*\)$/\1/p' docker-compose.yml)
start caddy-local --add-host "api:$(address api)" --add-host "admin:$(address admin)" \
  -v "$PWD/docker/caddy/Caddyfile.local:/etc/caddy/Caddyfile:ro" -p 127.0.0.1::3001 -p 127.0.0.1::3333 "$local_caddy_image"
local_proxied() { curl -fsS "http://127.0.0.1:$(port caddy-local "$1")$2"; }
within 60 local_proxied 3333 /api/v1/health/ready
local_proxied 3001 /api/v1/health/ready >/dev/null
local_proxied 3001 /health | grep '"status":"ok"' >/dev/null
local_proxied 3333 '/socket.io/?EIO=4&transport=polling' | grep '"sid"' >/dev/null
local_proxied 3001 / | grep -i '<html' >/dev/null
echo "✓ caddy (docker-compose.yml): the dashboard and the API on 3001, the API alone on 3333, over HTTP"

# An upgrade: a database that 2.2.0 to 2.3.0 kept with `prisma db push` has the tables of 0_init and rows, but no
# migration history. The api baselines it on its first start and runs the later migrations (docker/entrypoint-api.sh).
start db-old -e POSTGRES_USER=multiwa -e POSTGRES_PASSWORD=smoke -e POSTGRES_DB=multiwa postgres:16-alpine
within 60 docker exec "$p-db-old" pg_isready -h 127.0.0.1 -U multiwa -d multiwa
old_db() { docker exec -i "$p-db-old" psql -q -v ON_ERROR_STOP=1 -U multiwa -d multiwa "$@"; }
old_db < packages/database/prisma/migrations/0_init/migration.sql
old_db -c "INSERT INTO organizations (id, name, slug, \"updatedAt\") VALUES ('o1', 'Org', 'org', now());
  INSERT INTO users (id, \"organizationId\", email, \"passwordHash\", name, \"updatedAt\")
  VALUES ('u1', 'o1', 'a@example.com', 'x', 'A', now()), ('u2', 'o1', 'b@example.com', 'x', 'B', now());"
start api-old -e "DATABASE_URL=postgresql://multiwa:smoke@$(address db-old):5432/multiwa" -e "REDIS_URL=redis://$(address redis):6379" \
  -p 127.0.0.1::3333 "multiwa-api:$tag"
within 180 curl -fsS "http://127.0.0.1:$(port api-old 3333)/api/v1/health/ready"
recorded=$(old_db -tA -c 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL')
shipped=$(find packages/database/prisma/migrations -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
[ "$recorded" -eq "$shipped" ] || { echo "✗ api: $recorded of $shipped migrations recorded on the upgraded database"; exit 1; }
echo "✓ api: ready on a database from 2.3.0 with rows, baselined, its $shipped migrations recorded"
