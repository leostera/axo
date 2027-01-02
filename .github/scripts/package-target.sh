#!/usr/bin/env bash
# CI-only packaging shared by ci.yml and release.yml. Reuses axo's canonical
# build scripts and writes target-named archives under target/release-ci/archives.
set -euo pipefail

target="${1:?usage: package-target.sh <target-triple>}"
root=$(git rev-parse --show-toplevel)
cd "$root"
out="$root/target/release-ci/archives"
mkdir -p "$out"

stage_host() {
  local name=$1
  local stage
  stage=$(mktemp -d)
  trap 'rm -rf "$stage"' EXIT
  cp target/release/axod target/release/axo target/release/axo-askpass "$stage/"
  mkdir -p "$stage/AxoPi"
  cp packages/pi-axo/dist/*.js "$stage/AxoPi/"
  tar -czf "$out/$name" -C "$stage" axod axo axo-askpass AxoPi
  trap - EXIT
  rm -rf "$stage"
}

case "$target" in
  aarch64-apple-darwin)
    ./tools/apple/build_mac_app.sh
    cp dist/Axo.app.zip "$out/axo-aarch64-apple-darwin.app.zip"
    ./tools/apple/installer/build_macos_installer.sh --app dist/Axo.app
    version=$(node -p 'require("./config.json").version')
    short=$(git rev-parse HEAD | cut -c1-12)
    cp "dist/installer/axo-${version}-${short}-aarch64-apple-darwin.pkg" "$out/axo-aarch64-apple-darwin.pkg"
    cp "dist/installer/axo-${version}-${short}-aarch64-apple-darwin.dmg" "$out/axo-aarch64-apple-darwin.dmg"
    stage_host axo-aarch64-apple-darwin.tar.gz
    ;;
  x86_64-apple-darwin)
    node tools/rust/prepare.mjs
    pnpm --filter @axo/pi-axo build
    cargo build --release -p axod -p axo-cli
    stage_host axo-x86_64-apple-darwin.tar.gz
    ;;
  x86_64-unknown-linux-gnu|aarch64-unknown-linux-gnu)
    ./linux/build_runtime.sh
    cp dist/axo-linux.tar.gz "$out/axo-${target}.tar.gz"
    python3 linux/build_deb_test.py
    python3 linux/runtime_test.py dist/axo-linux.tar.gz crates/axod/testdata/pi-fixture.sh
    if [[ "$target" == "x86_64-unknown-linux-gnu" ]]; then
      git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main
      if [[ "${GITHUB_REF_TYPE:-}" == "tag" ]]; then
        [[ "$(git rev-parse refs/remotes/origin/main)" == "$(git rev-parse HEAD)" ]] || {
          echo "origin/main moved from the release tag source" >&2
          exit 1
        }
      fi
      mkdir -p dist/packaging
      python3 linux/packaging/build_packages.py \
        --source . --runtime dist/axo-linux.tar.gz \
        --cli target/release/axo --output dist/packaging --format all --candidate
      deb=$(find dist/packaging -maxdepth 1 -type f -name '*.candidate.deb' | head -n 1)
      rpm=$(find dist/packaging -maxdepth 1 -type f -name '*.candidate.rpm' | head -n 1)
      [[ -n "$deb" && -n "$rpm" ]]
      cp "$deb" "$out/axo-x86_64-unknown-linux-gnu.deb"
      cp "$rpm" "$out/axo-x86_64-unknown-linux-gnu.rpm"
      cp linux/packaging/install.sh "$out/axo-install-linux.sh"
      smoke=$(mktemp -d)
      trap 'rm -rf "$smoke"' EXIT
      tar -xzf dist/axo-linux.tar.gz -C "$smoke"
      test -x "$smoke/axo-askpass"
      python3 linux/smoke.py --bundled-resources "$smoke/axod"
      trap - EXIT
      rm -rf "$smoke"
    fi
    ;;
  *)
    echo "unsupported target: $target" >&2
    exit 2
    ;;
esac

echo "Packaged $target into $out"
