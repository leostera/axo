#!/usr/bin/env bash
# Pure release identity helpers shared with publication tests. No network or installers.
release_version() { [[ "$1" =~ ^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]]; }
release_newer() {
  release_version "$1" && release_version "$2" || return 2
  local major=${1%%.*} minor=${1#*.} old_major=${2%%.*} old_minor=${2#*.}
  (( major > old_major || (major == old_major && minor > old_minor) ))
}
release_target() {
  case "$1" in
    arm64) printf '%s\n' aarch64-apple-darwin ;;
    x86_64) printf '%s\n' x86_64-apple-darwin ;;
    'arm64 x86_64'|'x86_64 arm64') printf '%s\n' universal-apple-darwin ;;
    *) echo "Unsupported archive architectures: $1" >&2; return 1 ;;
  esac
}
release_filename() {
  local version=$1 commit=$2 target=$3 format=${4:-zip}
  release_version "$version" && [[ "$commit" =~ ^[a-f0-9]{40}$ ]] && [[ "$target" =~ ^[a-z0-9_]+(-[a-z0-9]+){2,4}$ ]] || return 1
  case "$format" in
    zip) printf 'axo-%s-%.12s-%s.zip\n' "$version" "$commit" "$target" ;;
    tar.gz) printf 'axo-%s-%.12s-%s.tar.gz\n' "$version" "$commit" "$target" ;;
    pkg|dmg) printf 'axo-%s-%.12s-%s.%s\n' "$version" "$commit" "$target" "$format" ;;
    exe)
      [[ "$target" == x86_64-pc-windows-gnu || "$target" == x86_64-pc-windows-msvc ]] || return 1
      printf 'axo-setup-%s-%.12s-%s.exe\n' "$version" "$commit" "$target" ;;
    *) return 1 ;;
  esac
}
# Linux package filenames derive from upstream version + axod build + package architecture.
release_linux_package_filename() {
  local version=$1 axod=$2 target=$3 format=$4 arch rpm_arch
  release_version "$version" && [[ "$axod" =~ ^[1-9][0-9]{0,8}$ ]] || return 1
  case "$target" in
    x86_64-unknown-linux-gnu) arch=amd64; rpm_arch=x86_64 ;;
    aarch64-unknown-linux-gnu) arch=arm64; rpm_arch=aarch64 ;;
    *) return 1 ;;
  esac
  case "$format" in
    deb) printf 'axo_%s.0-%s_%s.deb\n' "$version" "$axod" "$arch" ;;
    rpm) printf 'axo-%s.0-%s.%s.rpm\n' "$version" "$axod" "$rpm_arch" ;;
    *) return 1 ;;
  esac
}
# The SHA-256 (lowercase hex) and size in bytes of an archive, as `release_manifest` takes them.
release_digest() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else sha256sum "$1" | cut -d' ' -f1
  fi
}
release_size() {
  case "$(uname -s)" in
    Darwin) stat -L -f %z "$1" ;;
    *) stat -L -c %s "$1" ;;
  esac
}
# `sha256` and `size` describe the exact bytes served at the artifact's URL (RFD0075).
release_manifest() {
  local output=$1 version=$2 build=$3 axod=$4 commit=$5 target=$6 sha256=$7 size=$8 filename
  filename=$(release_filename "$version" "$commit" "$target") || return 1
  [[ "$build" =~ ^[1-9][0-9]{0,8}$ && "$axod" =~ ^[1-9][0-9]{0,8}$ ]] || return 1
  [[ "$sha256" =~ ^[a-f0-9]{64}$ && "$size" =~ ^[1-9][0-9]{0,15}$ ]] || return 1
  /usr/bin/plutil -create xml1 "$output"
  /usr/bin/plutil -insert version -string "$version" "$output"
  /usr/bin/plutil -insert build -integer "$build" "$output"
  /usr/bin/plutil -insert axodBuild -integer "$axod" "$output"
  /usr/bin/plutil -insert commit -string "$commit" "$output"
  /usr/bin/plutil -insert artifacts -json '{}' "$output"
  /usr/bin/plutil -insert "artifacts.$target" -string "$filename" "$output"
  /usr/bin/plutil -insert integrity -json '{}' "$output"
  /usr/bin/plutil -insert "integrity.$target" -json "{\"sha256\":\"$sha256\",\"size\":$size}" "$output"
  /usr/bin/plutil -convert json "$output"
}
