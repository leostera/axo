#!/usr/bin/env bash
# Build and package the headless Linux runtime archive (dist/axo-linux.tar.gz).
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

node tools/rust/prepare.mjs
cargo build --release -p axod -p axo-cli -p axo-sudo
pnpm --filter @axo/pi-axo build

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
