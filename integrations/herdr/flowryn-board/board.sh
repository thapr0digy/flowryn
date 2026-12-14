#!/bin/sh
# Herdr runs plugin commands without the user's shell PATH, so find flowryn
# on PATH first, then at the leader install path.
flowryn_bin=$(command -v flowryn 2>/dev/null || echo "$HOME/.flowryn/leader/bin/flowryn")
if [ ! -x "$flowryn_bin" ]; then
  echo "flowryn not found on PATH or at $flowryn_bin" >&2
  exec sleep 86400
fi
exec "$flowryn_bin" board
