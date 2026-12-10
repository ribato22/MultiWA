#!/bin/sh
# The api and the worker run as the `node` user, not root. They start as root only to give `node` the directories
# they write: a volume made by an image from before this (which ran as root) holds root's files, and so may a bind
# mount. A directory is handed over when its top is not `node`'s yet, so a large volume is walked once.
set -e
if [ "$(id -u)" = 0 ]; then
  for dir in /data/* "$SESSIONS_DIR" "$STORAGE_PATH" "$CALL_RECORDINGS_PATH" "$CALL_RECORDINGS_TMP"; do
    if [ -z "$dir" ] || [ "$dir" = / ] || [ ! -d "$dir" ] || [ "$(stat -c %U "$dir")" = node ]; then continue; fi
    echo "[entrypoint] giving $dir to the node user"
    chown -R node:node "$dir"
  done
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi
exec "$@"
