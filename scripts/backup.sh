#!/usr/bin/env bash
# Backs up a MultiWA install that runs with Docker Compose (docs/19-database-backup.md):
#
#   db-<stamp>.dump        the database, in pg_dump's custom format
#   files-<stamp>.tar.gz   the api's /data: WhatsApp sessions, the secrets it generated, uploads, call recordings
#   env-<stamp>            a copy of .env, when there is one
#
# Usage, from any folder (it runs docker compose in the repository's folder):
#   scripts/backup.sh
#   COMPOSE_FILE=docker-compose.production.yml scripts/backup.sh
#
# BACKUP_DIR (default: backups/ in the repository) and KEEP (default 7: the newest complete sets kept).
#
# A set holds every message, the sessions and the keys, so only its owner can read it. Each file is written as
# .partial and read back in full before it gets its name, and old sets go only once a new one is complete: a run
# that fails leaves the old sets alone, removes what it wrote and exits non-zero.
set -euo pipefail

cd "$(dirname "$0")/.."
BACKUP_DIR=${BACKUP_DIR:-$PWD/backups}
KEEP=${KEEP:-7}
stamp=$(date -u +%Y%m%dT%H%M%SZ)
db="$BACKUP_DIR/db-$stamp.dump"
files="$BACKUP_DIR/files-$stamp.tar.gz"

fail() {
  echo "backup: $*" >&2
  exit 1
}

[ "$KEEP" -ge 1 ] 2>/dev/null || fail "KEEP must be a number, 1 or more"
umask 077
mkdir -p "$BACKUP_DIR"
mkdir "$BACKUP_DIR/.lock" 2>/dev/null || fail "another backup is running (if none is, remove $BACKUP_DIR/.lock)"
trap 'rm -rf "$BACKUP_DIR/.lock" "$db.partial" "$files.partial"' EXIT

shopt -s nullglob
sets=("$BACKUP_DIR"/db-*.dump) # oldest first: the stamps sort by date

# Room for twice the last set: a new set is written before the oldest one goes.
if [ ${#sets[@]} -gt 0 ]; then
  s=${sets[${#sets[@]} - 1]##*/db-}
  s=${s%.dump}
  need=0
  for f in "$BACKUP_DIR/db-$s.dump" "$BACKUP_DIR/files-$s.tar.gz"; do
    if [ -f "$f" ]; then need=$((need + 2 * $(du -k "$f" | cut -f1))); fi
  done
  free=$(df -Pk "$BACKUP_DIR" | awk 'NR == 2 { print $4 }')
  [ "$free" -ge "$need" ] || fail "$free KB free in $BACKUP_DIR; the last set needs $need KB (twice its size)"
fi

# The database, under the user and name its container was created with.
docker compose exec -T postgres sh -c \
  'exec pg_dump -Fc -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"' >"$db.partial" ||
  fail "pg_dump failed"
# Reads every table back: a dump cut short fails here.
docker compose exec -T postgres pg_restore -f /dev/null <"$db.partial" || fail "the database dump does not read back"

# The api's files, without Chrome's caches: most of a session's size, and Chrome rebuilds them. GNU tar exits 1
# when a file changed while it was read (a live session), and the archive is still whole: that counts as done.
docker compose exec -T api sh -c 'tar -czf - -C /data --exclude=Cache --exclude="Code Cache" --exclude=GPUCache \
  --exclude=CacheStorage --exclude=blob_storage --exclude=component_crx_cache .; s=$?; [ "$s" -eq 1 ] && s=0; exit "$s"' \
  >"$files.partial" || fail "tar in the api container failed"
tar -tzf "$files.partial" >/dev/null || fail "the files archive does not read back"

mv "$db.partial" "$db"
mv "$files.partial" "$files"
if [ -f .env ]; then cp .env "$BACKUP_DIR/env-$stamp"; fi
# The set's time, where the API reads it for multiwa_backup_last_success_timestamp_seconds and its alert. Not having
# it does not undo the set.
date +%s | docker compose exec -T api sh -c 'cat >"${SESSIONS_DIR:-/data/sessions}/.last-backup"' ||
  echo "backup: the set is complete, but its time did not reach the api container: the backup alert does not see it" >&2

sets=("$BACKUP_DIR"/db-*.dump)
for ((i = 0; i < ${#sets[@]} - KEEP; i++)); do
  s=${sets[$i]##*/db-}
  s=${s%.dump}
  rm -f "$BACKUP_DIR/db-$s.dump" "$BACKUP_DIR/files-$s.tar.gz" "$BACKUP_DIR/env-$s"
done

echo "backup: $(du -h "$db" | cut -f1) $db, $(du -h "$files" | cut -f1) $files"
