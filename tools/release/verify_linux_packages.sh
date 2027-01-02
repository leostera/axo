#!/usr/bin/env bash
# Verify Linux .deb/.rpm package identity and embedded release provenance before
# optional public advertisement. Packages are unsigned direct downloads; the
# publisher additionally requires linux.allow_unsigned_packages=true.
set -euo pipefail
deb=""
rpm=""
expected_version=""
expected_build=""
expected_commit=""
expected_target=""
die() { printf 'axo linux package verify: %s\n' "$*" >&2; exit 1; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --deb) [[ $# -ge 2 ]] || die "--deb requires a path"; deb=$2; shift 2 ;;
    --rpm) [[ $# -ge 2 ]] || die "--rpm requires a path"; rpm=$2; shift 2 ;;
    --expected-version) [[ $# -ge 2 ]] || die "--expected-version requires a value"; expected_version=$2; shift 2 ;;
    --expected-build) [[ $# -ge 2 ]] || die "--expected-build requires a value"; expected_build=$2; shift 2 ;;
    --expected-commit) [[ $# -ge 2 ]] || die "--expected-commit requires a value"; expected_commit=$2; shift 2 ;;
    --expected-target) [[ $# -ge 2 ]] || die "--expected-target requires a value"; expected_target=$2; shift 2 ;;
    -h|--help) echo "usage: tools/release/verify_linux_packages.sh --expected-version V --expected-build N --expected-commit SHA --expected-target TARGET [--deb PATH] [--rpm PATH]"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[[ -n "$deb" || -n "$rpm" ]] || die "provide --deb and/or --rpm"
[[ "$expected_version" =~ ^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]] || die "invalid expected version"
[[ "$expected_build" =~ ^[1-9][0-9]{0,8}$ ]] || die "invalid expected build"
[[ "$expected_commit" =~ ^[a-f0-9]{40}$ ]] || die "invalid expected commit"
case "$expected_target" in
  x86_64-unknown-linux-gnu) deb_arch=amd64; rpm_arch=x86_64 ;;
  aarch64-unknown-linux-gnu) deb_arch=arm64; rpm_arch=aarch64 ;;
  *) die "unsupported Linux target: $expected_target" ;;
esac

if [[ -n "$deb" ]]; then
  [[ -f "$deb" ]] || die "missing deb: $deb"
  python3 - "$deb" "$expected_version" "$expected_build" "$expected_commit" "$deb_arch" <<'PY'
import io, json, lzma, pathlib, sys, tarfile
path = pathlib.Path(sys.argv[1]); version, build, commit, arch = sys.argv[2:]
data = path.read_bytes()
if data[:8] != b"!<arch>\n":
    raise SystemExit("not a Debian ar archive")
offset = 8; payload = None
while offset + 60 <= len(data):
    header = data[offset:offset + 60]
    name = header[:16].decode("ascii", "replace").strip().rstrip("/")
    size = int(header[48:58].decode("ascii").strip())
    offset += 60
    body = data[offset:offset + size]
    offset += size + (size % 2)
    if name.startswith("data.tar"):
        payload = body; break
if payload is None:
    raise SystemExit("Debian package has no data archive")
if payload[:6] == b"\xfd7zXZ\x00":
    raw = lzma.decompress(payload)
elif payload[:2] == b"\x1f\x8b":
    import gzip
    raw = gzip.decompress(payload)
else:
    raise SystemExit("unexpected Debian data compression")
with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
    member = next((m for m in archive.getmembers() if m.name.lstrip("./") == "usr/share/doc/axo/release.json"), None)
    if member is None or not member.isfile():
        raise SystemExit("Debian package is missing usr/share/doc/axo/release.json")
    meta = json.loads(archive.extractfile(member).read())
checks = {
    "package_format": "deb", "upstream_version": f"{version}.0", "build": int(build),
    "source_commit": commit, "release_eligible": True, "dirty": False,
    "architecture": arch, "package_version": f"{version}.0-{build}",
}
for key, expected in checks.items():
    if meta.get(key) != expected:
        raise SystemExit(f"deb provenance mismatch for {key}: {meta.get(key)!r} != {expected!r}")
PY
fi

if [[ -n "$rpm" ]]; then
  [[ -f "$rpm" ]] || die "missing rpm: $rpm"
  python3 - "$rpm" <<'PY'
import pathlib, sys
data = pathlib.Path(sys.argv[1]).read_bytes()
if data[:4] != b"\xed\xab\xee\xdb":
    raise SystemExit("not an RPM package")
PY
  command -v rpm2cpio >/dev/null 2>&1 || die "rpm2cpio is required to verify the RPM payload"
  command -v cpio >/dev/null 2>&1 || die "cpio is required to verify the RPM payload"
  # Stage the decompressed payload in a file instead of a pipe: a pipe consumer
  # that exits after extracting the one file we need can close early and kill
  # rpm2cpio with SIGPIPE, which pipefail would surface as a verification failure
  # even though the extracted provenance is complete.
  payload=$(mktemp "${TMPDIR:-/tmp}/axo-rpm-payload.XXXXXX") || die "could not create temporary file for RPM payload"
  trap 'rm -f "$payload"' EXIT
  rpm2cpio "$rpm" > "$payload" || die "could not read RPM release provenance"
  meta=$(cpio -i --to-stdout --quiet ./usr/share/doc/axo/release.json < "$payload" 2>/dev/null) || die "could not read RPM release provenance"
  rm -f "$payload"
  trap - EXIT
  python3 - "$expected_version" "$expected_build" "$expected_commit" "$rpm_arch" "$meta" <<'PY'
import json, sys
version, build, commit, arch, meta_json = sys.argv[1:]
meta = json.loads(meta_json)
checks = {
    "package_format": "rpm", "upstream_version": f"{version}.0", "build": int(build),
    "source_commit": commit, "release_eligible": True, "dirty": False,
    "architecture": arch, "package_version": f"{version}.0-{build}",
}
for key, expected in checks.items():
    if meta.get(key) != expected:
        raise SystemExit(f"rpm provenance mismatch for {key}: {meta.get(key)!r} != {expected!r}")
PY
fi
printf 'ok: verified Linux package provenance (%s)\n' "$expected_target"
