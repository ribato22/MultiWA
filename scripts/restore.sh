#!/usr/bin/env bash
# Restores a set made by scripts/backup.sh (docs/19-database-backup.md):
#
#   scripts/restore.sh backups/db-20261210T020000Z.dump
#   COMPOSE_FILE=docker-compose.production.yml scripts/restore.sh /srv/backups/db-20261210T020000Z.dump
#
# It stops the stack, restores the database into a new database and swaps it in, writes the api's files back over
# the volumes, and starts the stack again. The database as it was stays, renamed <name>_before_<time>, until you
# drop it. .env is left alone: the set's env-<stamp> is the copy.
set -euo pipefail

if [ $# -ne 1 ] || [ ! -f "$1" ]; then
  echo "usage: scripts/restore.sh <the db-<stamp>.dump that scripts/backup.sh wrote>" >&2
  exit 2
fi
db=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
s=${db##*/db-}
s=${s%.dump}
files=${db%/*}/files-$s.tar.gz
if [ ! -f "$files" ]; then
  echo "restore: $files is missing" >&2
  exit 1
fi

cd "$(dirname "$0")/.."
trap 'echo "restore: failed; the stack stays stopped (docker compose up -d starts it)" >&2' ERR
docker compose stop
docker compose up -d --wait postgres
# Into a new database first: the one in use is only renamed once the copy is whole.
docker compose exec -T postgres sh -ec '
  U=${POSTGRES_USER:-postgres}
  D=${POSTGRES_DB:-$U}
  dropdb -U "$U" --if-exists "${D}_restore"
  createdb -U "$U" -T template0 "${D}_restore"
  pg_restore --no-owner --exit-on-error -U "$U" -d "${D}_restore"
  psql -1 -q -v ON_ERROR_STOP=1 -U "$U" -d postgres \
    -c "ALTER DATABASE \"$D\" RENAME TO \"${D}_before_$(date -u +%Y%m%d%H%M%S)\"" \
    -c "ALTER DATABASE \"${D}_restore\" RENAME TO \"$D\""' <"$db"
docker compose run --rm --no-deps -T --entrypoint tar api -xzf - -C /data <"$files"
docker compose up -d
echo "restore: done from $db. The database as it was is kept under <name>_before_<time>: drop it once all is well."
