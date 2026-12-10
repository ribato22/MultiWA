#!/bin/sh
# docker/drop-root.sh, run where it runs: inside an image built from docker/Dockerfile.api or docker/Dockerfile.worker.
#   docker run --rm --entrypoint sh -v "$PWD/docker:/t:ro" multiwa-worker:test /t/drop-root.test.sh
set -eu
fail() { echo "FAIL: $*" >&2; exit 1; }
D=/tmp/drop-root
export SESSIONS_DIR="$D/sessions" STORAGE_PATH="$D/media" CALL_RECORDINGS_PATH='' CALL_RECORDINGS_TMP=''
mkdir -p "$D/sessions/p1/Default" "$D/media"
echo a > "$D/sessions/p1/Default/Cookies"
echo b > "$D/media/photo.jpg"
ln -s /etc/passwd "$D/sessions/p1/link"
leftover() { find "$D/sessions" "$D/media" \( ! -user node -o ! -group node \) -print -quit; }

# A volume an image that ran as root filled: every file is root's.
[ "$(/t/drop-root.sh id -u)" = 1000 ] || fail "the command does not run as node"
[ -z "$(leftover)" ] || fail "root's files are left after the first start: $(leftover)"
[ "$(stat -c %U /etc/passwd)" = root ] || fail "a symlink was followed"

# A rollback to such an image wrote under a directory that is node's already.
echo c > "$D/sessions/p1/Default/Login Data"
chown root:root "$D/sessions/p1/Default/Login Data"
[ "$(/t/drop-root.sh true 2>&1)" = "[entrypoint] gave 1 files in $D/sessions to the node user" ] || fail "the rollback's file was not handed over"
[ -z "$(leftover)" ] || fail "root's files are left after the rollback: $(leftover)"

# Nothing to hand over: nothing said.
[ -z "$(/t/drop-root.sh true 2>&1)" ] || fail "a start with nothing to hand over still reported one"
echo "drop-root.sh: OK"
