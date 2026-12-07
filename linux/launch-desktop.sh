#!/bin/sh
# Relative, immutable runtime layout. Opening a window never starts/upgrades axod.
set -eu
root="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
export GHOSTTY_RESOURCES_DIR="$root/share/ghostty"
export LD_LIBRARY_PATH="$root/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$root/AxoDesktop" --socket "$HOME/.axo/server/axod.sock" "$@"
