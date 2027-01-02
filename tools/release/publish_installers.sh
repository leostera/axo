#!/usr/bin/env bash
# Publish signed installer artifacts (macOS .pkg/.dmg, Windows .exe) into the
# current latest.json release. Unsigned or unstapled installers are refused;
# existing ZIP and /install consumers are untouched.
set -euo pipefail
root=${BUILD_WORKSPACE_DIRECTORY:-$(git rev-parse --show-toplevel)}
helper=$(cd "$(dirname "$0")" && pwd)/release.sh
# shellcheck source=tools/release/release.sh
source "$helper"

usage() {
  cat >&2 <<'EOF'
usage: tools/release/publish_installers.sh --commit SHA --target TARGET
  [--pkg PATH] [--dmg PATH] [--exe PATH] [--deb PATH] [--rpm PATH]
  [--manifest-url URL] [--cf PATH] [--bucket NAME] [--verify PATH]
EOF
  exit 2
}

read_cfg() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1]));
for k in sys.argv[2].split("."): d=d[k]
print(d)' "$root/config.json" "$1"; }
version=$(read_cfg version)
build=$(read_cfg builds.mac)
axod_build=$(read_cfg builds.axod)
team=$(read_cfg apple.team)
url=$(read_cfg publish.url)
bucket=$(read_cfg publish.bucket)
cf="$root/sites/axo.leostera.dev/node_modules/.bin/cf"
verify=""
commit=""
target=""
pkg=""
dmg=""
exe=""
deb=""
rpm=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) [[ $# -ge 2 ]] || usage; target=$2; shift 2 ;;
    --pkg) [[ $# -ge 2 ]] || usage; pkg=$2; shift 2 ;;
    --dmg) [[ $# -ge 2 ]] || usage; dmg=$2; shift 2 ;;
    --exe) [[ $# -ge 2 ]] || usage; exe=$2; shift 2 ;;
    --deb) [[ $# -ge 2 ]] || usage; deb=$2; shift 2 ;;
    --rpm) [[ $# -ge 2 ]] || usage; rpm=$2; shift 2 ;;
    --commit) [[ $# -ge 2 ]] || usage; commit=$2; shift 2 ;;
    --manifest-url) [[ $# -ge 2 ]] || usage; url=$2; shift 2 ;;
    --cf) [[ $# -ge 2 ]] || usage; cf=$2; shift 2 ;;
    --bucket) [[ $# -ge 2 ]] || usage; bucket=$2; shift 2 ;;
    --verify) [[ $# -ge 2 ]] || usage; verify=$2; shift 2 ;;
    *) usage ;;
  esac
done
[[ -n "$commit" && -n "$target" ]] || usage
[[ -n "$pkg" || -n "$dmg" || -n "$exe" || -n "$deb" || -n "$rpm" ]] || usage
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || { echo "Invalid release commit" >&2; exit 1; }
case "$target" in
  *-apple-darwin)
    [[ -z "$exe" && -z "$deb" && -z "$rpm" ]] || { echo "--exe/--deb/--rpm are not valid for macOS targets" >&2; exit 1; }
    [[ -z "$dmg" || -n "$pkg" ]] || { echo "Publishing a DMG requires --pkg so the inner package is verified" >&2; exit 1; }
    verify=${verify:-"$root/tools/apple/installer/verify_macos_installer.sh"}
    ;;
  x86_64-pc-windows-gnu|x86_64-pc-windows-msvc)
    [[ -n "$exe" && -z "$pkg" && -z "$dmg" && -z "$deb" && -z "$rpm" ]] || { echo "Windows installer publication requires --exe only" >&2; exit 1; }
    windows_signer=$(read_cfg windows.authenticode_sha256 2>/dev/null || true)
    [[ "$windows_signer" =~ ^[a-f0-9]{64}$ ]] || { echo "config.json windows.authenticode_sha256 is not configured; refusing to publish an unsigned Windows installer" >&2; exit 1; }
    verify=${verify:-"$root/tools/release/verify_windows_installer.sh"}
    ;;
  x86_64-unknown-linux-gnu|aarch64-unknown-linux-gnu)
    [[ -z "$pkg" && -z "$dmg" && -z "$exe" ]] || { echo "Linux package publication requires --deb/--rpm only" >&2; exit 1; }
    [[ -n "$deb" || -n "$rpm" ]] || { echo "Linux package publication requires --deb and/or --rpm" >&2; exit 1; }
    allow_unsigned=$(read_cfg linux.allow_unsigned_packages 2>/dev/null | tr "[:upper:]" "[:lower:]" || echo false)
    [[ "$allow_unsigned" == true ]] || { echo "config.json linux.allow_unsigned_packages is not true; unsigned Linux packages require explicit policy confirmation" >&2; exit 1; }
    verify=${verify:-"$root/tools/release/verify_linux_packages.sh"}
    ;;
  *) echo "Unsupported installer target: $target" >&2; exit 1 ;;
esac
if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  [[ -z "$(git -C "$root" status --porcelain)" ]] || { echo "Commit checkout changes before publishing installer artifacts." >&2; exit 1; }
  [[ "$(git -C "$root" rev-parse HEAD)" == "$(git -C "$root" rev-parse origin/main)" ]] || { echo "Push integrated main before publishing installer artifacts" >&2; exit 1; }
  git -C "$root" cat-file -e "$commit^{commit}" 2>/dev/null || { echo "Release commit is not in this repository: $commit" >&2; exit 1; }
  git -C "$root" merge-base --is-ancestor "$commit" HEAD || { echo "Release commit is not integrated in HEAD: $commit" >&2; exit 1; }
  git -C "$root" diff --quiet "$commit" HEAD -- crates Cargo.toml Cargo.lock third_party packages/pi-axo apple tools/apple tools/release windows linux || { echo "Installer artifacts must be built from the release commit (source differs between $commit and HEAD)" >&2; exit 1; }
fi
[[ -x "$verify" ]] || { echo "Missing installer verifier: $verify" >&2; exit 1; }
cdn=${url%/*}
work=$(mktemp -d "${TMPDIR:-/tmp}/axo-installer-publish.XXXXXX")
trap 'rm -rf "$work"' EXIT

status=$(curl -sS -o "$work/current.json" -w '%{http_code}' "$url")
[[ "$status" == 200 ]] || { echo "Could not inspect published release (HTTP $status)" >&2; exit 1; }
python3 - "$work/current.json" "$version" "$build" "$axod_build" "$commit" <<'PY'
import json, sys
path, version, build, axod_build, commit = sys.argv[1:]
current = json.load(open(path))
if (current.get("version"), current.get("build"), current.get("axodBuild"), current.get("commit")) != (version, int(build), int(axod_build), commit):
    raise SystemExit("Published release identity differs from config/commit; publish the ZIP release first or reconcile")
if not isinstance(current.get("artifacts"), dict) or not isinstance(current.get("integrity"), dict):
    raise SystemExit("Published release lacks artifacts/integrity")
PY

# Public installer artifacts must carry Developer ID signatures, secure timestamps,
# valid notarization staples and the configured team. The verifier is the gate;
# unsigned local test artifacts are never advertised.
verify_args=()
if [[ "$target" == *-apple-darwin ]]; then
  verify_args+=(
    --expected-version "$version"
    --expected-build "$build"
    --expected-commit "$commit"
    --expected-team "$team"
    --require-stapled
  )
  if [[ -n "$pkg" ]]; then
    [[ -f "$pkg" ]] || { echo "Installer pkg not found: $pkg" >&2; exit 1; }
    verify_args+=(--pkg "$pkg" --require-pkg-signed)
  fi
  if [[ -n "$dmg" ]]; then
    [[ -f "$dmg" ]] || { echo "Installer dmg not found: $dmg" >&2; exit 1; }
    verify_args+=(--dmg "$dmg" --require-dmg-signed)
  fi
elif [[ "$target" == *-windows-* ]]; then
  [[ -f "$exe" ]] || { echo "Windows installer not found: $exe" >&2; exit 1; }
  verify_args+=(--exe "$exe" --expected-sha256 "$windows_signer")
else
  verify_args+=(
    --expected-version "$version"
    --expected-build "$axod_build"
    --expected-commit "$commit"
    --expected-target "$target"
  )
  if [[ -n "$deb" ]]; then
    [[ -f "$deb" ]] || { echo "Linux deb package not found: $deb" >&2; exit 1; }
    verify_args+=(--deb "$deb")
  fi
  if [[ -n "$rpm" ]]; then
    [[ -f "$rpm" ]] || { echo "Linux rpm package not found: $rpm" >&2; exit 1; }
    verify_args+=(--rpm "$rpm")
  fi
fi
"$verify" "${verify_args[@]}"

printf '' > "$work/additions.tsv"
add_artifact() {
  local format=$1 file=$2 content_type=$3 filename sha size status existing
  if [[ "$format" == deb || "$format" == rpm ]]; then
    filename=$(release_linux_package_filename "$version" "$axod_build" "$target" "$format") || { echo "Invalid Linux package filename for $format" >&2; exit 1; }
  else
    filename=$(release_filename "$version" "$commit" "$target" "$format") || { echo "Invalid installer filename for $format" >&2; exit 1; }
  fi
  [[ "$(basename "$file")" == "$filename" ]] || { echo "Installer filename must be $filename (got $(basename "$file"))" >&2; exit 1; }
  sha=$(release_digest "$file")
  size=$(release_size "$file")
  existing="$work/existing-$format"
  status=$(curl -sS -o "$existing" -w '%{http_code}' "$cdn/$filename")
  if [[ "$status" == 200 ]]; then
    [[ "$(release_digest "$existing")" == "$sha" && "$(release_size "$existing")" == "$size" ]] || { echo "Immutable artifact already exists with different content: $filename" >&2; exit 1; }
    echo "Reusing verified immutable archive: $filename"
  elif [[ "$status" == 404 ]]; then
    "$cf" r2 objects put "releases/$filename" --bucket-name "$bucket" --file "$file" \
      --content-type "$content_type" --content-length "$size" --quiet >/dev/null
    echo "Uploaded: $filename"
  else
    echo "Could not inspect immutable artifact (HTTP $status): $filename" >&2; exit 1
  fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$target" "$format" "$filename" "$sha" "$size" >> "$work/additions.tsv"
}
if [[ -n "$pkg" ]]; then add_artifact pkg "$pkg" application/octet-stream; fi
if [[ -n "$dmg" ]]; then add_artifact dmg "$dmg" application/x-apple-diskimage; fi
if [[ -n "$exe" ]]; then add_artifact exe "$exe" application/vnd.microsoft.portable-executable; fi
if [[ -n "$deb" ]]; then add_artifact deb "$deb" application/vnd.debian.binary-package; fi
if [[ -n "$rpm" ]]; then add_artifact rpm "$rpm" application/x-rpm; fi

status=$(curl -sS -o "$work/current-again.json" -w '%{http_code}' "$url")
[[ "$status" == 200 ]] || { echo "Could not re-check published release (HTTP $status)" >&2; exit 1; }
cmp -s "$work/current.json" "$work/current-again.json" || { echo "latest.json changed during installer publication; rerun to merge without overwriting" >&2; exit 1; }
python3 - "$work/current.json" "$work/additions.tsv" "$work/latest.json" <<'PY'
import json, pathlib, sys
current = json.loads(pathlib.Path(sys.argv[1]).read_text())
installers = {target: dict(formats) for target, formats in (current.get("installers") or {}).items()}
for line in pathlib.Path(sys.argv[2]).read_text().splitlines():
    if not line: continue
    target, format, filename, sha, size = line.split("\t")
    entry = installers.setdefault(target, {})
    artifact = {"filename": filename, "sha256": sha, "size": int(size)}
    if format in entry and entry[format] != artifact:
        raise SystemExit(f"release already names another {target} {format} installer: {entry[format]['filename']}")
    entry[format] = artifact
if installers:
    current["installers"] = installers
pathlib.Path(sys.argv[3]).write_text(json.dumps(current, separators=(",", ":")) + "\n")
PY
"$cf" r2 objects put latest.json --bucket-name "$bucket" --file "$work/latest.json" \
  --content-type application/json --content-length "$(release_size "$work/latest.json")" --quiet >/dev/null
echo "Published verified installer artifacts into latest.json: $url"
cat "$work/latest.json"
