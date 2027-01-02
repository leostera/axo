#!/usr/bin/env bash
# CI-only workaround: upstream ziglang.org changed the aarch64-linux 0.16.0
# archive bytes from the hash pinned in crates/axo-vt/build.rs. Build the same
# pinned libghostty-vt here and point build.rs at it with AXO_GHOSTTY_VT_LIB_DIR.
set -euo pipefail

work="${RUNNER_TEMP:-/tmp}/axo-ghostty-vt-aarch64"
zig_asset=zig-aarch64-linux-0.16.0.tar.xz
zig_sha=ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17
ghostty_commit=81598385d608dda4946093d6d6a234d204a2f225
ghostty_sha=1bb165d1e9458c8694370039cc1a8f2a2958929760bb80f6251499158ad6b694

mkdir -p "$work/zig" "$work/src" "$work/lib"
if [[ ! -x "$work/zig/zig" ]]; then
  curl -fsSL --retry 3 -o "$work/$zig_asset" "https://ziglang.org/download/0.16.0/$zig_asset"
  echo "$zig_sha  $work/$zig_asset" | sha256sum --check --strict
  tar -xf "$work/$zig_asset" -C "$work/zig" --strip-components=1
fi
if [[ ! -f "$work/lib/libghostty-vt.a" ]]; then
  curl -fsSL --retry 3 -o "$work/ghostty.tar.gz" \
    "https://github.com/ghostty-org/ghostty/archive/$ghostty_commit.tar.gz"
  echo "$ghostty_sha  $work/ghostty.tar.gz" | sha256sum --check --strict
  tar -xzf "$work/ghostty.tar.gz" -C "$work/src"
  (
    cd "$work/src/ghostty-$ghostty_commit"
    ZIG_GLOBAL_CACHE_DIR="$work/zig-cache" "$work/zig/zig" build \
      -Doptimize=ReleaseFast -Demit-lib-vt=true -Demit-xcframework=false
  )
  cp "$work/src/ghostty-$ghostty_commit/zig-out/lib/libghostty-vt.a" "$work/lib/"
fi
echo "AXO_GHOSTTY_VT_LIB_DIR=$work/lib" >> "${GITHUB_ENV:-/dev/null}"
