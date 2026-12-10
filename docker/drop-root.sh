#!/bin/sh
# The api and the worker run as the `node` user, not root. They start as root only to give `node` what it writes: a
# volume or bind mount filled by an image from before this (which ran as root) holds root's files, and so does one
# that such an image wrote to again, after a rollback. Each start gives `node` whatever is not its own yet, so a start
# with nothing to hand over only reads the tree. A symlink is changed itself, never what it points to.
set -e
if [ "$(id -u)" = 0 ]; then
  seen=' '
  for dir in /data/* "$SESSIONS_DIR" "$STORAGE_PATH" "$CALL_RECORDINGS_PATH" "$CALL_RECORDINGS_TMP"; do
    if [ -z "$dir" ] || [ "$dir" = / ] || [ ! -d "$dir" ]; then continue; fi
    case "$seen" in *" $dir "*) continue ;; esac
    seen="$seen$dir "
    n=$(find "$dir" \( ! -user node -o ! -group node \) -exec chown -h node:node {} + -print | wc -l)
    if [ "$n" -gt 0 ]; then echo "[entrypoint] gave $n files in $dir to the node user" >&2; fi
  done
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi
exec "$@"
