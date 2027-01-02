#!/usr/bin/env bash
# Exercise host artifact publication with fake CDN/upload commands. No network.
set -euo pipefail
publisher=$1 helper=$2
root=$(mktemp -d "${TEST_TMPDIR:-${TMPDIR:-/tmp}}/publish-host-test.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/bin" "$root/artifacts"
commit=0123456789abcdef0123456789abcdef01234567
cat > "$root/config.json" <<'JSON'
{"version":"0.71","builds":{"mac":342,"phone":1,"axod":94},"publish":{"bucket":"test-bucket","url":"https://axo.test/cdn/latest.json"}}
JSON
cat > "$root/current.json" <<'JSON'
{"version":"0.71","build":342,"axodBuild":94,"commit":"0123456789abcdef0123456789abcdef01234567","artifacts":{"aarch64-apple-darwin":"axo-0.71-0123456789ab-aarch64-apple-darwin.zip"},"integrity":{"aarch64-apple-darwin":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1024}}}
JSON
linux=axo-0.71-0123456789ab-x86_64-unknown-linux-gnu.tar.gz
windows=axo-0.71-0123456789ab-x86_64-pc-windows-gnu.zip
python3 - "$root/artifacts/$linux" "$root/artifacts/$windows" <<'PY'
import io, pathlib, sys, tarfile, zipfile
linux, windows = map(pathlib.Path, sys.argv[1:])
with tarfile.open(linux, "w:gz") as archive:
    for name, data in {"axo": b"axo", "axod": b"axod", "axo-askpass": b"askpass", "AxoPi/index.js": b"js"}.items():
        info = tarfile.TarInfo(name); info.size = len(data)
        archive.addfile(info, io.BytesIO(data))
with zipfile.ZipFile(windows, "w") as archive:
    for name, data in {"axod.exe": b"MZaxod", "README.md": b"readme", "licenses/Cua-LICENSE.md": b"license"}.items():
        archive.writestr(name, data)
PY
cat > "$root/bin/curl" <<'CURL'
#!/usr/bin/env bash
while [[ $# -gt 0 ]]; do
  case "$1" in -o) output=$2; shift 2 ;; -w) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac
done
if [[ "$url" == */latest.json ]]; then
  cp "$FIXTURE_ROOT/current.json" "$output"; printf 200
elif [[ -n "${POINTER_STATUS:-}" ]]; then
  printf '{}' > "$output"; printf '%s' "$POINTER_STATUS"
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
chmod +x "$root/bin/"*
export PATH="$root/bin:$PATH" FIXTURE_ROOT=$root BUILD_WORKSPACE_DIRECTORY=$root
publish() { bash "$publisher" "$@"; }
publish --target x86_64-unknown-linux-gnu --file "$root/artifacts/$linux" \
  --target x86_64-pc-windows-gnu --file "$root/artifacts/$windows" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json
expected='releases/axo-0.71-0123456789ab-x86_64-unknown-linux-gnu.tar.gz
releases/axo-0.71-0123456789ab-x86_64-pc-windows-gnu.zip
latest.json'
[[ "$(<"$root/uploads")" == "$expected" ]]
python3 - "$root/result.json" "$root/artifacts/$linux" "$root/artifacts/$windows" <<'PY'
import hashlib, json, pathlib, sys
result, linux, windows = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3])
release = json.loads(result.read_text())
assert release["artifacts"]["aarch64-apple-darwin"] == "axo-0.71-0123456789ab-aarch64-apple-darwin.zip"
assert release["integrity"]["aarch64-apple-darwin"]["size"] == 1024
for target, path in [("x86_64-unknown-linux-gnu", linux), ("x86_64-pc-windows-gnu", windows)]:
    entry = release["integrity"][target]
    assert entry["size"] == path.stat().st_size
    assert entry["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
PY
if publish --target x86_64-unknown-linux-gnu --file "$root/artifacts/$windows" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json >/dev/null 2>&1; then echo "wrong filename must fail" >&2; exit 1; fi
mkdir -p "$root/bad"
bad="$root/bad/$linux"
python3 - "$bad" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as archive:
    info = tarfile.TarInfo("axo"); info.size = 3; archive.addfile(info, io.BytesIO(b"axo"))
PY
if publish --target x86_64-unknown-linux-gnu --file "$bad" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json >/dev/null 2>&1; then echo "incomplete archive must fail" >&2; exit 1; fi
if publish --target x86_64-unknown-linux-gnu --file "$root/artifacts/$linux" --commit 1111111111111111111111111111111111111111 --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json >/dev/null 2>&1; then echo "wrong release commit must fail" >&2; exit 1; fi
if publish --target x86_64-unknown-linux-gnu --file "$root/artifacts/$linux" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json >/dev/null 2>&1; then echo "missing --commit must fail" >&2; exit 1; fi
mkdir -p "$root/cdn"; cp "$root/artifacts/$linux" "$root/cdn/$linux"; printf different > "$root/cdn/$linux"
if publish --target x86_64-unknown-linux-gnu --file "$root/artifacts/$linux" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json >/dev/null 2>&1; then echo "conflicting immutable content must fail" >&2; exit 1; fi
if POINTER_STATUS=503 publish --target x86_64-unknown-linux-gnu --file "$root/artifacts/$linux" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json >/dev/null 2>&1; then echo "pointer errors must fail closed" >&2; exit 1; fi
# Verified reuse: existing immutable objects with identical bytes need only the pointer update.
cp "$root/artifacts/$linux" "$root/cdn/$linux"
cp "$root/artifacts/$windows" "$root/cdn/$windows"
cp "$root/result.json" "$root/current.json"
rm -f "$root/uploads"
publish --target x86_64-unknown-linux-gnu --file "$root/artifacts/$linux" \
  --target x86_64-pc-windows-gnu --file "$root/artifacts/$windows" --commit "$commit" --cf "$root/bin/cf" --manifest-url https://axo.test/cdn/latest.json >/dev/null
[[ "$(<"$root/uploads")" == latest.json ]]
echo 'host publication ordering, manifest merge, validation and failure tests pass'
