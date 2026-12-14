#!/bin/sh
# Run from any directory on the Linux host. Does not install or register a daemon.
set -eu
cd "$(dirname "$0")/.."

node tools/rust/prepare.mjs
./linux/build_runtime.sh dist/axo-linux.tar.gz

# Linux inotify instances are shared per user. Keep integration daemons serialized.
cargo test --workspace -- --test-threads=1
node specs/check-spock.mjs elicitations/linux-sudo-input.spock setup/restart-continuation.spock setup/pinned-sessions.spock
python3 linux/build_deb_test.py
python3 linux/build_bundle_test.py
python3 linux/runtime_test.py dist/axo-linux.tar.gz crates/axod/testdata/pi-fixture.sh

staging=$(mktemp -d /tmp/axo-linux-runtime.XXXXXX)
trap 'rm -rf "$staging"' EXIT
tar -xzf dist/axo-linux.tar.gz -C "$staging"
test -x "$staging/axo-askpass"
python3 linux/smoke.py --bundled-resources "$staging/axod"
