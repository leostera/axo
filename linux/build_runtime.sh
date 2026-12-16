#!/usr/bin/env bash
# Build and package the headless Linux runtime archive (dist/axo-linux.tar.gz).
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

# Pick up Linuxbrew pkg-config & shared libraries when system libxtst-dev is absent.
if command -v pkg-config >/dev/null 2>&1 && ! pkg-config --exists xtst 2>/dev/null; then
  brew_prefix="/home/linuxbrew/.linuxbrew"
  if [[ -d "$brew_prefix/lib/pkgconfig" ]]; then
    export PKG_CONFIG_PATH="${PKG_CONFIG_PATH:+$PKG_CONFIG_PATH:}/usr/lib/x86_64-linux-gnu/pkgconfig:$brew_prefix/lib/pkgconfig"
    export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }-C link-arg=-Wl,-rpath,$brew_prefix/lib"
  fi
fi

node tools/rust/prepare.mjs
RUSTC_WRAPPER="" cargo build --release -p axod -p axo-cli -p axo-sudo

# Build @axo/pi-axo using pnpm if available, falling back to corepack or bun.
if command -v pnpm >/dev/null 2>&1; then
  pnpm --filter @axo/pi-axo build
elif command -v bun >/dev/null 2>&1; then
  if [[ ! -d "$root/packages/pi-axo/node_modules" && ! -d "$root/node_modules" ]]; then
    (cd "$root/packages/pi-axo" && bun install --no-save)
  fi
  (cd "$root/packages/pi-axo" && bun run build)
elif command -v corepack >/dev/null 2>&1; then
  corepack pnpm --filter @axo/pi-axo build
else
  echo "error: need pnpm, bun, or corepack to build @axo/pi-axo" >&2
  exit 1
fi

out=${1:-"$root/dist/axo-linux.tar.gz"}
mkdir -p "$(dirname "$out")"
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT

cp target/release/axod "$staging/axod"
cp target/release/axo "$staging/axo"
cp target/release/axo-askpass "$staging/axo-askpass"
chmod 755 "$staging/axod" "$staging/axo" "$staging/axo-askpass"
mkdir -p "$staging/AxoPi"
cp packages/pi-axo/dist/*.js "$staging/AxoPi/"

tar -czf "$out" -C "$staging" axo axod axo-askpass AxoPi
echo "Wrote $out"
