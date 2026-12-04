#!/bin/sh
# Prepare the writable mount points, then drop to the unprivileged app user.
# Without this, a bind mount created by the host (root-owned) makes project
# creation fail with EACCES even though the container itself started fine.
set -e

if [ "$(id -u)" = "0" ]; then
  mkdir -p /data/db /data/home /workspaces

  for dir in /data /workspaces; do
    if [ -d "$dir" ] && [ "$(stat -c '%U' "$dir" 2>/dev/null || echo root)" != "node" ]; then
      chown -R node:node "$dir" 2>/dev/null || true
    fi
  done

  exec gosu node "$@"
fi

exec "$@"
