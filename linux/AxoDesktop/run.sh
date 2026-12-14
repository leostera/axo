#!/bin/bash
# Native launcher for AxoDesktop with bundled Ghostty GTK resources/libraries.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
binary="${AXO_DESKTOP_BINARY:-$root/linux/AxoDesktop/target/release/axo_desktop}"
if [[ ! -x "$binary" ]]; then
  binary="$root/linux/AxoDesktop/target/debug/axo_desktop"
fi
if [[ -n "${GHOSTTY_GTK_RUNTIME_DIR:-}" ]]; then
  export GHOSTTY_RESOURCES_DIR="$GHOSTTY_GTK_RUNTIME_DIR/share/ghostty"
  export LD_LIBRARY_PATH="$GHOSTTY_GTK_RUNTIME_DIR/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
exec "$binary" "$@"
