#!/usr/bin/env bash
# Publish immutable Linux/Windows host archives into the current latest.json release.
# The Mac publisher creates latest.json first; this adds host artifacts to the same release
# without changing the Mac entry or any existing consumer.
set -euo pipefail
root=${BUILD_WORKSPACE_DIRECTORY:-$(git rev-parse --show-toplevel)}
helper=$(cd "$(dirname "$0")" && pwd)/release.sh
# shellcheck source=tools/release/release.sh
source "$helper"

usage() {
  cat >&2 <<'EOF'
usage: tools/release/publish_host.sh --commit SHA --target TARGET --file PATH
  [--target TARGET --file PATH ...] [--manifest-url URL] [--cf PATH] [--bucket NAME]
EOF
  exit 2
}

read_cfg() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1]));
for k in sys.argv[2].split("."): d=d[k]
print(d)' "$root/config.json" "$1"; }
version=$(read_cfg version)
build=$(read_cfg builds.mac)
axod_build=$(read_cfg builds.axod)
url=$(read_cfg publish.url)
bucket=$(read_cfg publish.bucket)
cf="$root/sites/axo.leostera.dev/node_modules/.bin/cf"
commit=""
targets=()
files=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) [[ $# -ge 2 ]] || usage; targets+=("$2"); shift 2 ;;
    --file) [[ $# -ge 2 ]] || usage; files+=("$2"); shift 2 ;;
    --commit) [[ $# -ge 2 ]] || usage; commit=$2; shift 2 ;;
    --manifest-url) [[ $# -ge 2 ]] || usage; url=$2; shift 2 ;;
    --cf) [[ $# -ge 2 ]] || usage; cf=$2; shift 2 ;;
    --bucket) [[ $# -ge 2 ]] || usage; bucket=$2; shift 2 ;;
    *) usage ;;
  esac
done
[[ ${#targets[@]} -gt 0 && ${#targets[@]} -eq ${#files[@]} ]] || usage
[[ -n "$commit" ]] || { echo "Pass --commit with the published release commit" >&2; exit 1; }
if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  [[ -z "$(git -C "$root" status --porcelain)" ]] || { echo "Commit checkout changes before publishing host artifacts." >&2; exit 1; }
  [[ "$(git -C "$root" rev-parse HEAD)" == "$(git -C "$root" rev-parse origin/main)" ]] || { echo "Push integrated main before publishing host artifacts" >&2; exit 1; }
  git -C "$root" cat-file -e "$commit^{commit}" 2>/dev/null || { echo "Release commit is not in this repository: $commit" >&2; exit 1; }
  git -C "$root" merge-base --is-ancestor "$commit" HEAD || { echo "Release commit is not integrated in HEAD: $commit" >&2; exit 1; }
  git -C "$root" diff --quiet "$commit" HEAD -- crates Cargo.toml Cargo.lock third_party packages/pi-axo linux/build_runtime.sh windows/build.ps1 tools/rust || { echo "Host artifacts must be built from the release commit (source differs between $commit and HEAD)" >&2; exit 1; }
fi
cdn=${url%/*}
work=$(mktemp -d "${TMPDIR:-/tmp}/axo-host-publish.XXXXXX")
trap 'rm -rf "$work"' EXIT

status=$(curl -sS -o "$work/current.json" -w '%{http_code}' "$url")
[[ "$status" == 200 ]] || { echo "Could not inspect published release (HTTP $status)" >&2; exit 1; }
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || { echo "Invalid release commit" >&2; exit 1; }
python3 - "$work/current.json" "$version" "$build" "$axod_build" "$commit" <<'PY'
import json, sys
path, version, build, axod_build, commit = sys.argv[1:]
current = json.load(open(path))
if (current.get("version"), current.get("build"), current.get("axodBuild"), current.get("commit")) != (version, int(build), int(axod_build), commit):
    raise SystemExit("Published release identity differs from config/commit; publish Mac first or reconcile")
if not isinstance(current.get("artifacts"), dict) or not isinstance(current.get("integrity"), dict):
    raise SystemExit("Published release lacks artifacts/integrity")
PY

printf '' > "$work/additions.tsv"
for index in "${!targets[@]}"; do
  target=${targets[$index]}
  file=${files[$index]}
  [[ -f "$file" ]] || { echo "Host artifact not found: $file" >&2; exit 1; }
  case "$target" in
    *-apple-darwin) echo "Use publish.sh for Mac artifacts: $target" >&2; exit 1 ;;
    *-linux-*) format=tar.gz; content_type=application/gzip ;;
    *-windows-*) format=zip; content_type=application/zip ;;
    *) echo "Unsupported host target: $target" >&2; exit 1 ;;
  esac
  filename=$(release_filename "$version" "$commit" "$target" "$format") || { echo "Invalid host target: $target" >&2; exit 1; }
  [[ "$(basename "$file")" == "$filename" ]] || { echo "Artifact filename must be $filename (got $(basename "$file"))" >&2; exit 1; }
  python3 - "$target" "$file" <<'PY'
import pathlib, sys, tarfile, zipfile
target, raw = sys.argv[1:]
path = pathlib.Path(raw)
if target.endswith("-linux-gnu") or target.endswith("-linux-musl"):
    with tarfile.open(path, "r:gz") as archive:
        names = []
        for member in archive:
            name = member.name
            parts = pathlib.PurePosixPath(name).parts
            if not name or name.startswith("/") or ".." in parts:
                raise SystemExit(f"unsafe runtime path: {name}")
            if member.isdir() and name == "AxoPi":
                continue
            if not member.isfile():
                raise SystemExit(f"unexpected runtime member: {name}")
            allowed = name in {"axo", "axod", "axo-askpass"} or (
                len(parts) == 2 and parts[0] == "AxoPi" and pathlib.PurePosixPath(name).suffix in {".js", ".mjs", ".json"}
            )
            if not allowed:
                raise SystemExit(f"unexpected runtime member: {name}")
            names.append(name)
        required = {"axo", "axod", "axo-askpass", "AxoPi/index.js"}
        if not required <= set(names):
            raise SystemExit("incomplete Linux runtime")
elif target.endswith("-windows-gnu") or target.endswith("-windows-msvc"):
    with zipfile.ZipFile(path) as archive:
        names = []
        for info in archive.infolist():
            name = info.filename
            parts = pathlib.PurePosixPath(name).parts
            if not name or name.startswith("/") or ".." in parts:
                raise SystemExit(f"unsafe Windows archive path: {name}")
            if info.is_dir():
                continue
            if name == "README.md" or name == "build-manifest.json" or name.startswith("licenses/"):
                names.append(name)
                continue
            if name not in {"axod.exe", "axo.exe", "atxf-0.2.0.exe"}:
                raise SystemExit(f"unexpected Windows archive member: {name}")
            if archive.read(name)[:2] != b"MZ":
                raise SystemExit(f"not a Windows PE executable: {name}")
            names.append(name)
        if "axod.exe" not in names:
            raise SystemExit("incomplete Windows runtime: missing axod.exe")
else:
    raise SystemExit(f"unsupported host target: {target}")
PY
  sha=$(release_digest "$file")
  size=$(release_size "$file")
  status=$(curl -sS -o "$work/existing-$index" -w '%{http_code}' "$cdn/$filename")
  if [[ "$status" == 200 ]]; then
    [[ "$(release_digest "$work/existing-$index")" == "$sha" && "$(release_size "$work/existing-$index")" == "$size" ]] || { echo "Immutable artifact already exists with different content: $filename" >&2; exit 1; }
    echo "Reusing verified immutable archive: $filename"
  elif [[ "$status" == 404 ]]; then
    "$cf" r2 objects put "releases/$filename" --bucket-name "$bucket" --file "$file" \
      --content-type "$content_type" --content-length "$size" --quiet >/dev/null
    echo "Uploaded: $filename"
  else
    echo "Could not inspect immutable artifact (HTTP $status): $filename" >&2; exit 1
  fi
  printf '%s\t%s\t%s\t%s\n' "$target" "$filename" "$sha" "$size" >> "$work/additions.tsv"
done

# Refuse to overwrite a pointer that another publisher changed while artifacts uploaded.
status=$(curl -sS -o "$work/current-again.json" -w '%{http_code}' "$url")
[[ "$status" == 200 ]] || { echo "Could not re-check published release (HTTP $status)" >&2; exit 1; }
cmp -s "$work/current.json" "$work/current-again.json" || { echo "latest.json changed during host publication; rerun to merge without overwriting" >&2; exit 1; }
python3 - "$work/current.json" "$work/additions.tsv" "$work/latest.json" <<'PY'
import json, pathlib, sys
current = json.loads(pathlib.Path(sys.argv[1]).read_text())
artifacts = dict(current["artifacts"])
integrity = dict(current["integrity"])
for line in pathlib.Path(sys.argv[2]).read_text().splitlines():
    if not line: continue
    target, filename, sha, size = line.split("\t")
    if target in artifacts and artifacts[target] != filename:
        raise SystemExit(f"release already names another {target} artifact: {artifacts[target]}")
    entry = {"sha256": sha, "size": int(size)}
    if target in integrity and integrity[target] != entry:
        raise SystemExit(f"release integrity for {target} differs from artifact bytes")
    artifacts[target] = filename
    integrity[target] = entry
current["artifacts"] = artifacts
current["integrity"] = integrity
pathlib.Path(sys.argv[3]).write_text(json.dumps(current, separators=(",", ":")) + "\n")
PY
"$cf" r2 objects put latest.json --bucket-name "$bucket" --file "$work/latest.json" \
  --content-type application/json --content-length "$(release_size "$work/latest.json")" --quiet >/dev/null
echo "Published host artifacts into latest.json: $url"
cat "$work/latest.json"
