#!/usr/bin/env bash
# Exercise the fail-closed Windows Authenticode verifier with fake PE bytes and osslsigncode.
set -euo pipefail
verifier=$1
root=$(mktemp -d "${TEST_TMPDIR:-${TMPDIR:-/tmp}}/verify-win-installer-test.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/bin"
expected=$(printf 'a%.0s' $(seq 1 64))
python3 - "$root/good.exe" "$root/bad.exe" <<'PY'
import pathlib, struct, sys
def pe():
    return b"MZ" + b"\0" * 0x3a + struct.pack("<I", 0x40) + b"PE\0\0" + b"\0" * 40
inner = pe()
good = pe() + inner + struct.pack("<Q", len(inner)) + b"AXOSETU1" + b"trailing-authenticode-certificate-table"
pathlib.Path(sys.argv[1]).write_bytes(good)
pathlib.Path(sys.argv[2]).write_bytes(pe() + b"not an axo launcher")
PY
cat > "$root/bin/osslsigncode" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FIXTURE_ROOT/osslsigncode.log"
case "${FAKE_MODE:-good}" in
  good) printf 'Leaf hash match: ok\n\nTimestamp Server Signature verification: ok\nSignature verification: ok\n\n' ;;
  wrong-signer) printf 'Leaf hash match: failed\n\nTimestamp Server Signature verification: ok\nSignature verification: ok\n\n' ;;
  no-timestamp) printf 'Leaf hash match: ok\n\nTimestamp is not available\nSignature verification: ok\n\n' ;;
  bad-signature) printf 'Leaf hash match: ok\n\nSignature verification: failed\n\n'; exit 1 ;;
  *) exit 1 ;;
esac
FAKE
chmod +x "$root/bin/osslsigncode"
export PATH="$root/bin:$PATH" FIXTURE_ROOT=$root
verify() { bash "$verifier" --exe "$1" --expected-sha256 "$expected"; }
verify "$root/good.exe" >/dev/null
grep -q -- "-require-leaf-hash sha256:$expected" "$root/osslsigncode.log"
if verify "$root/bad.exe" >/dev/null 2>&1; then echo "missing AXOSETU1 footer must fail" >&2; exit 1; fi
for mode in wrong-signer no-timestamp bad-signature; do
  if FAKE_MODE=$mode verify "$root/good.exe" >/dev/null 2>&1; then echo "$mode must fail" >&2; exit 1; fi
done
# PowerShell fallback: SHA-256 over RawData, env binding, and timestamp requirement.
mkdir -p "$root/psbin"
cat > "$root/psbin/powershell.exe" <<'PSFAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FIXTURE_ROOT/ps.log"
[[ -n "${AXO_WIN_EXE:-}" && -n "${AXO_WIN_EXPECTED_SHA256:-}" ]] || { echo "missing env" >&2; exit 1; }
if [[ "${FAKE_PS_FAIL:-0}" == 1 ]]; then exit 1; fi
exit 0
PSFAKE
chmod +x "$root/psbin/powershell.exe"
PATH="$root/psbin:/usr/bin:/bin" bash "$verifier" --exe "$root/good.exe" --expected-sha256 "$expected" >/dev/null
grep -q 'RawData' "$root/ps.log"
grep -q 'SHA256' "$root/ps.log"
if FAKE_PS_FAIL=1 PATH="$root/psbin:/usr/bin:/bin" bash "$verifier" --exe "$root/good.exe" --expected-sha256 "$expected" >/dev/null 2>&1; then
  echo "invalid PowerShell signature must fail" >&2; exit 1
fi
# Without osslsigncode/powershell, the verifier refuses rather than allowing unsigned artifacts.
if PATH="/usr/bin:/bin" bash "$verifier" --exe "$root/good.exe" --expected-sha256 "$expected" >/dev/null 2>&1; then
  echo "missing Authenticode verifier must fail closed" >&2; exit 1
fi
echo 'windows installer Authenticode, signer, timestamp, footer and fail-closed tests pass'
