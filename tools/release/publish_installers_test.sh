#!/usr/bin/env bash
# Exercise signed/notarized installer publication with fake CDN/upload/verify commands. No network.
set -euo pipefail
publisher=$1 helper=$2
root=$(mktemp -d "${TEST_TMPDIR:-${TMPDIR:-/tmp}}/publish-installers-test.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/bin" "$root/artifacts"
commit=0123456789abcdef0123456789abcdef01234567
cat > "$root/config.json" <<'JSON'
{"version":"0.71","builds":{"mac":342,"phone":1,"axod":94},"apple":{"team":"TESTTEAM"},"windows":{"authenticode_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"linux":{"allow_unsigned_packages":false},"publish":{"bucket":"test-bucket","url":"https://axo.test/cdn/latest.json"}}
JSON
cat > "$root/current.json" <<'JSON'
{"version":"0.71","build":342,"axodBuild":94,"commit":"0123456789abcdef0123456789abcdef01234567","artifacts":{"aarch64-apple-darwin":"axo-0.71-0123456789ab-aarch64-apple-darwin.zip"},"integrity":{"aarch64-apple-darwin":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1024}}}
JSON
pkg="$root/artifacts/axo-0.71-0123456789ab-aarch64-apple-darwin.pkg"
dmg="$root/artifacts/axo-0.71-0123456789ab-aarch64-apple-darwin.dmg"
printf 'signed notarized pkg bytes' > "$pkg"
printf 'signed notarized dmg bytes' > "$dmg"
cat > "$root/bin/curl" <<'CURL'
#!/usr/bin/env bash
while [[ $# -gt 0 ]]; do
  case "$1" in -o) output=$2; shift 2 ;; -w) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac
done
if [[ "$url" == */latest.json ]]; then
  cp "$FIXTURE_ROOT/current.json" "$output"; printf 200
elif [[ -n "${POINTER_CHANGED:-}" && -f "$FIXTURE_ROOT/changed" ]]; then
  printf '{}' > "$output"; printf 503
elif [[ -f "$FIXTURE_ROOT/cdn/$(basename "$url")" ]]; then
  cp "$FIXTURE_ROOT/cdn/$(basename "$url")" "$output"; printf 200
else
  printf '{}' > "$output"; printf 404
fi
CURL
cat > "$root/bin/cf" <<'CF'
#!/usr/bin/env bash
key=$4
printf '%s\n' "$key" >> "$FIXTURE_ROOT/uploads"
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --file ]]; then file=$2; break; fi
  shift
done
mkdir -p "$FIXTURE_ROOT/uploaded/$(dirname "$key")"
cp "$file" "$FIXTURE_ROOT/uploaded/$key"
if [[ "$key" == latest.json ]]; then cp "$file" "$FIXTURE_ROOT/result.json"; fi
CF
cat > "$root/bin/verify" <<'VERIFY'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FIXTURE_ROOT/verify.log"
if [[ "${VERIFY_FAIL:-0}" == 1 ]]; then echo "unsigned installer refused" >&2; exit 1; fi
case "$*" in *--require-pkg-signed*|*--require-dmg-signed*) ;; *) echo "missing signed requirement" >&2; exit 1 ;; esac
case "$*" in *--require-stapled*) ;; *) echo "missing staple requirement" >&2; exit 1 ;; esac
case "$*" in *--expected-team\ TESTTEAM*) ;; *) echo "missing team" >&2; exit 1 ;; esac
exit 0
VERIFY
chmod +x "$root/bin/"* "$root/bin/verify"
export PATH="$root/bin:$PATH" FIXTURE_ROOT=$root BUILD_WORKSPACE_DIRECTORY=$root
publish() { bash "$publisher" --target aarch64-apple-darwin --pkg "$pkg" --dmg "$dmg" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json --verify "$root/bin/verify" "$@"; }
if VERIFY_FAIL=1 publish >/dev/null 2>&1; then echo "unsigned installer must not publish" >&2; exit 1; fi
[[ ! -e "$root/uploads" ]]
if bash "$publisher" --target aarch64-apple-darwin --dmg "$dmg" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json --verify "$root/bin/verify" >/dev/null 2>&1; then echo "DMG without PKG must fail" >&2; exit 1; fi
[[ ! -e "$root/uploads" ]]
# A wrong filename is refused before upload.
cp "$pkg" "$root/artifacts/wrong.pkg"
if bash "$publisher" --target aarch64-apple-darwin --pkg "$root/artifacts/wrong.pkg" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json --verify "$root/bin/verify" >/dev/null 2>&1; then echo "wrong filename must fail" >&2; exit 1; fi
[[ ! -e "$root/uploads" ]]
publish
expected='releases/axo-0.71-0123456789ab-aarch64-apple-darwin.pkg
releases/axo-0.71-0123456789ab-aarch64-apple-darwin.dmg
latest.json'
[[ "$(<"$root/uploads")" == "$expected" ]]
python3 - "$root/result.json" "$pkg" "$dmg" <<'PY'
import hashlib, json, pathlib, sys
result, pkg, dmg = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3])
release = json.loads(result.read_text())
assert release["artifacts"]["aarch64-apple-darwin"] == "axo-0.71-0123456789ab-aarch64-apple-darwin.zip"
assert release["integrity"]["aarch64-apple-darwin"]["size"] == 1024
for fmt, path in [("pkg", pkg), ("dmg", dmg)]:
    entry = release["installers"]["aarch64-apple-darwin"][fmt]
    assert entry["filename"] == f"axo-0.71-0123456789ab-aarch64-apple-darwin.{fmt}"
    assert entry["size"] == path.stat().st_size
    assert entry["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
PY
grep -q -- '--require-pkg-signed' "$root/verify.log"
grep -q -- '--require-dmg-signed' "$root/verify.log"
grep -q -- '--require-stapled' "$root/verify.log"
# Verified reuse of existing immutable objects updates only latest.json.
mkdir -p "$root/cdn"; cp "$pkg" "$root/cdn/$(basename "$pkg")"; cp "$dmg" "$root/cdn/$(basename "$dmg")"; cp "$root/result.json" "$root/current.json"; rm -f "$root/uploads"
publish >/dev/null
[[ "$(<"$root/uploads")" == latest.json ]]
# Conflicting immutable content fails closed.
printf different > "$root/cdn/$(basename "$pkg")"; rm -f "$root/uploads"
if publish >/dev/null 2>&1; then echo "conflicting immutable content must fail" >&2; exit 1; fi
[[ ! -e "$root/uploads" ]]
# Pointer changing between upload and final write aborts before overwriting.
cp "$pkg" "$root/cdn/$(basename "$pkg")"; rm -f "$root/uploads" "$root/result.json"
cp "$root/current.json" "$root/saved-current.json"
printf '{"version":"0.71","changed":true}\n' > "$root/changed.json"
cat > "$root/bin/curl-once" <<'CURL2'
#!/usr/bin/env bash
count_file="$FIXTURE_ROOT/pointer-count"
n=$(cat "$count_file" 2>/dev/null || echo 0)
n=$((n + 1)); printf '%s' "$n" > "$count_file"
while [[ $# -gt 0 ]]; do
  case "$1" in -o) output=$2; shift 2 ;; -w) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac
done
if [[ "$url" == */latest.json ]]; then
  if [[ "$n" -ge 4 ]]; then cp "$FIXTURE_ROOT/changed.json" "$output"; else cp "$FIXTURE_ROOT/current.json" "$output"; fi
  printf 200
elif [[ -f "$FIXTURE_ROOT/cdn/$(basename "$url")" ]]; then cp "$FIXTURE_ROOT/cdn/$(basename "$url")" "$output"; printf 200
else printf '{}' > "$output"; printf 404; fi
CURL2
chmod +x "$root/bin/curl-once"
mkdir -p "$root/swap"; cp "$root/bin/curl-once" "$root/swap/curl"; chmod +x "$root/swap/curl"
rm -f "$root/uploads" "$root/pointer-count"
if PATH="$root/swap:$PATH" publish >/dev/null 2>&1; then echo "pointer change must abort" >&2; exit 1; fi
[[ ! -e "$root/result.json" ]]
# Windows signed installer support (Authenticode verifier gate; unsigned refused).
cat > "$root/bin/verify-win" <<'VWIN'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FIXTURE_ROOT/verify-win.log"
if [[ "${VERIFY_FAIL:-0}" == 1 ]]; then echo "unsigned Windows installer refused" >&2; exit 1; fi
case "$*" in *--exe*) ;; *) echo "missing --exe" >&2; exit 1 ;; esac
case "$*" in *--expected-sha256\ aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa*) ;; *) echo "missing expected signer" >&2; exit 1 ;; esac
exit 0
VWIN
chmod +x "$root/bin/verify-win"
win_exe="$root/artifacts/axo-setup-0.71-0123456789ab-x86_64-pc-windows-gnu.exe"
python3 - "$win_exe" <<'PY'
import pathlib, sys
pathlib.Path(sys.argv[1]).write_bytes(b"MZ" + b"\0" * 120 + b"AXOSETU1")
PY
win_publish() { bash "$publisher" --target x86_64-pc-windows-gnu --exe "$win_exe" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json --verify "$root/bin/verify-win" "$@"; }
rm -f "$root/uploads" "$root/result.json"
if VERIFY_FAIL=1 win_publish >/dev/null 2>&1; then echo "unsigned Windows installer must not publish" >&2; exit 1; fi
[[ ! -e "$root/uploads" ]]
win_publish
expected_win='releases/axo-setup-0.71-0123456789ab-x86_64-pc-windows-gnu.exe
latest.json'
[[ "$(<"$root/uploads")" == "$expected_win" ]]
python3 - "$root/result.json" "$win_exe" <<'PY'
import hashlib, json, pathlib, sys
release = json.loads(pathlib.Path(sys.argv[1]).read_text())
exe = pathlib.Path(sys.argv[2])
entry = release["installers"]["x86_64-pc-windows-gnu"]["exe"]
assert entry["filename"] == "axo-setup-0.71-0123456789ab-x86_64-pc-windows-gnu.exe"
assert entry["size"] == exe.stat().st_size
assert entry["sha256"] == hashlib.sha256(exe.read_bytes()).hexdigest()
assert "pkg" in release["installers"]["aarch64-apple-darwin"]
PY
cp "$root/result.json" "$root/current.json"
grep -q -- '--exe' "$root/verify-win.log"
# Default Windows verifier refuses unsigned / unverifiable public artifacts.
if bash "$publisher" --target x86_64-pc-windows-gnu --exe "$win_exe" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json >/dev/null 2>&1; then echo "default unsigned Windows verifier must fail closed" >&2; exit 1; fi
# Linux unsigned-package policy is gated by config; opt-in publishes deb/rpm with provenance verifier.
cat > "$root/bin/verify-linux" <<'VL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FIXTURE_ROOT/verify-linux.log"
if [[ "${VERIFY_FAIL:-0}" == 1 ]]; then echo "linux package verification failed" >&2; exit 1; fi
case "$*" in *--expected-target\ x86_64-unknown-linux-gnu*) ;; *) echo "missing target" >&2; exit 1 ;; esac
case "$*" in *--deb*|*--rpm*) ;; *) echo "missing package" >&2; exit 1 ;; esac
exit 0
VL
chmod +x "$root/bin/verify-linux"
linux_deb="$root/artifacts/axo_0.71.0-94_amd64.deb"
linux_rpm="$root/artifacts/axo-0.71.0-94.x86_64.rpm"
printf 'deb package bytes' > "$linux_deb"
printf 'rpm package bytes' > "$linux_rpm"
linux_publish() { bash "$publisher" --target x86_64-unknown-linux-gnu --deb "$linux_deb" --rpm "$linux_rpm" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json --verify "$root/bin/verify-linux" "$@"; }
rm -f "$root/uploads" "$root/result.json"
if linux_publish >/dev/null 2>&1; then echo "unsigned Linux packages must stay gated by default" >&2; exit 1; fi
[[ ! -e "$root/uploads" ]]
python3 - "$root/config.json" <<'PY'
import json, pathlib, sys
path = pathlib.Path(sys.argv[1]); data = json.loads(path.read_text()); data["linux"]["allow_unsigned_packages"] = True
path.write_text(json.dumps(data))
PY
if VERIFY_FAIL=1 linux_publish >/dev/null 2>&1; then echo "failed Linux package verification must not publish" >&2; exit 1; fi
[[ ! -e "$root/uploads" ]]
linux_publish
expected_linux='releases/axo_0.71.0-94_amd64.deb
releases/axo-0.71.0-94.x86_64.rpm
latest.json'
[[ "$(<"$root/uploads")" == "$expected_linux" ]]
python3 - "$root/result.json" "$linux_deb" "$linux_rpm" <<'PY'
import hashlib, json, pathlib, sys
release = json.loads(pathlib.Path(sys.argv[1]).read_text())
for fmt, path in [("deb", pathlib.Path(sys.argv[2])), ("rpm", pathlib.Path(sys.argv[3]))]:
    entry = release["installers"]["x86_64-unknown-linux-gnu"][fmt]
    assert entry["size"] == path.stat().st_size
    assert entry["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
assert "pkg" in release["installers"]["aarch64-apple-darwin"]
assert "exe" in release["installers"]["x86_64-pc-windows-gnu"]
PY
grep -q -- '--expected-target x86_64-unknown-linux-gnu' "$root/verify-linux.log"
echo 'installer publication gate, ordering, manifest merge, immutability and failure tests pass'
