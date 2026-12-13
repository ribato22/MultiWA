#!/usr/bin/env bash
# Self-test for scripts/backup.sh and scripts/restore.sh. Needs Docker.
#
# Runs them against a throwaway Compose project: a postgres like the stack's, and an "api" with a /data volume on
# node:24-slim, the api image's base (for its GNU tar). It writes rows and files, backs them up, changes both (and
# adds a table that points at an old one), restores, and checks that what was backed up came back and the rest went.
# Then: Chrome's caches are not in the archive, a set is readable by its owner only, the set's time reaches the api's
# sessions directory (for the backup alert), a backup that cannot reach the database exits non-zero and leaves the
# sets and that time alone, and KEEP keeps the newest sets.
#
#   bash scripts/backup.test.sh
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/multiwa-backup-test.XXXXXX")
export COMPOSE_FILE="$TMP/compose.yml" COMPOSE_PROJECT_NAME="multiwa-backup-test-$$" BACKUP_DIR="$TMP/backups"
trap 'docker compose down -v >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT

failures=0
check() { # check <what> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}
sql() { docker compose exec -T postgres psql -qtA -U multiwa -d multiwa -c "$1"; }
in_api() { docker compose exec -T api sh -c "$1"; }
sets() { (cd "$BACKUP_DIR" && ls -1A | tr '\n' ' '); }
run() { "$@" >"$TMP/log" 2>&1 || { cat "$TMP/log"; exit 1; }; }

# The default bridge network: no network of its own to create.
cat >"$COMPOSE_FILE" <<'EOF'
services:
  postgres:
    image: postgres:16-alpine
    network_mode: bridge
    environment: { POSTGRES_USER: multiwa, POSTGRES_PASSWORD: test, POSTGRES_DB: multiwa }
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U multiwa -d multiwa"], interval: 1s, retries: 60 }
  api:
    image: node:24-slim
    network_mode: bridge
    init: true
    command: sleep infinity
    volumes: [data:/data]
volumes:
  data:
EOF
run docker compose up -d --wait --quiet-pull

sql "CREATE TABLE messages (id int PRIMARY KEY, body text); INSERT INTO messages VALUES (1, 'kept');"
in_api 'mkdir -p /data/sessions/p1/Default/Cache /data/media &&
  echo auth >/data/sessions/p1/Default/state && echo cache >/data/sessions/p1/Default/Cache/data_0 &&
  echo key >/data/sessions/.multiwa-secrets.env && echo photo >/data/media/a.jpg'

run bash "$HERE/backup.sh"
db=$(ls "$BACKUP_DIR"/db-*.dump)
s=${db##*/db-}
files=$BACKUP_DIR/files-${s%.dump}.tar.gz
check "a set is readable by its owner only" "-rw------- -rw-------" "$(ls -l "$db" "$files" | cut -c1-10 | tr '\n' ' ' | sed 's/ $//')"
check "the archive keeps sessions, secrets and uploads, without the Chrome cache" \
  "./media/a.jpg ./sessions/.multiwa-secrets.env ./sessions/p1/Default/state" \
  "$(tar -tzf "$files" | grep -v '/$' | sort | tr '\n' ' ' | sed 's/ $//')"
age=$(($(date +%s) - $(in_api 'cat /data/sessions/.last-backup')))
check "the set's time is in the api's sessions directory" "yes" "$([ "$age" -ge 0 ] && [ "$age" -lt 120 ] && echo yes || echo "${age}s old")"

sql "INSERT INTO messages VALUES (2, 'after the backup'); UPDATE messages SET body = 'changed' WHERE id = 1;
  CREATE TABLE later (id int REFERENCES messages (id));"
in_api 'rm /data/media/a.jpg && echo changed >/data/sessions/p1/Default/state'

run bash "$HERE/restore.sh" "$db"
check "the rows are back as they were" "1:kept" "$(sql "SELECT string_agg(id || ':' || body, ',' ORDER BY id) FROM messages")"
check "a table made after the backup is gone" "" "$(sql "SELECT to_regclass('later')")"
check "the files are back" "photo auth" "$(in_api 'cat /data/media/a.jpg /data/sessions/p1/Default/state' | tr '\n' ' ' | sed 's/ $//')"
check "the database as it was is kept" "1" "$(sql "SELECT count(*) FROM pg_database WHERE datname LIKE 'multiwa_before_%'")"

sleep 1 # each set has a stamp of its own
run bash "$HERE/backup.sh"
before=$(sets)
last=$(in_api 'cat /data/sessions/.last-backup')
run docker compose stop postgres
rc=0
KEEP=1 bash "$HERE/backup.sh" >/dev/null 2>&1 || rc=$?
check "a backup without its database fails" "1" "$rc"
check "and leaves both sets as they were, with nothing half-written" "$before" "$(sets)"
check "and the time of the last set" "$last" "$(in_api 'cat /data/sessions/.last-backup')"

run docker compose up -d --wait postgres
sleep 1
KEEP=1 run bash "$HERE/backup.sh"
check "KEEP=1 keeps the newest set only" "1 1" "$(ls "$BACKUP_DIR"/db-*.dump | wc -l | tr -d ' ') $(ls "$BACKUP_DIR"/files-*.tar.gz | wc -l | tr -d ' ')"
[ "$(ls "$BACKUP_DIR"/db-*.dump)" != "$db" ] || check "the set kept is the new one" "new" "old"

[ "$failures" -eq 0 ] && echo "backup.test: all passed" || { echo "backup.test: $failures failed"; exit 1; }
