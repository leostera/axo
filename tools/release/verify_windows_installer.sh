#!/usr/bin/env bash
# Verify a Windows host installer before public advertisement. Refuses unsigned,
# untrusted, wrongly signed or untimestamped executables; there is no unsigned override.
set -euo pipefail
exe=""
expected_sha256=""
die() { printf 'axo windows installer verify: %s\n' "$*" >&2; exit 1; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --exe) [[ $# -ge 2 ]] || die "--exe requires a path"; exe=$2; shift 2 ;;
    --expected-sha256) [[ $# -ge 2 ]] || die "--expected-sha256 requires a value"; expected_sha256=$2; shift 2 ;;
    -h|--help) echo "usage: tools/release/verify_windows_installer.sh --exe PATH --expected-sha256 CERT_SHA256"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[[ -f "$exe" ]] || die "missing exe: $exe"
[[ "$expected_sha256" =~ ^[a-f0-9]{64}$ ]] || die "expected signer SHA-256 thumbprint is required"

# The launcher appends AXOSETU1 + 8-byte payload length after the Inno payload.
# Authenticode appends its certificate table after that, so scan backwards like
# windows/installer/launcher/src/main.rs does.
python3 - "$exe" <<'PY'
import pathlib, struct, sys
path = pathlib.Path(sys.argv[1])
data = path.read_bytes()
if len(data) < 0x40 or data[:2] != b"MZ":
    raise SystemExit("not a Windows PE executable")
pe_offset = struct.unpack_from("<I", data, 0x3c)[0]
if pe_offset + 4 > len(data) or data[pe_offset:pe_offset + 4] != b"PE\0\0":
    raise SystemExit("not a Windows PE executable (missing PE header)")
magic = b"AXOSETU1"
pos = data.rfind(magic)
found = False
while pos >= 16:
    length_at = pos - 8
    payload_len = struct.unpack_from("<Q", data, length_at)[0]
    if 0 < payload_len < length_at:
        start = length_at - payload_len
        if start > 0:
            inner = data[start:length_at]
            if len(inner) >= 0x40 and inner[:2] == b"MZ":
                inner_pe = struct.unpack_from("<I", inner, 0x3c)[0]
                if inner_pe + 4 <= len(inner) and inner[inner_pe:inner_pe + 4] == b"PE\0\0":
                    found = True
                    break
    pos = data.rfind(magic, 0, pos)
if not found:
    raise SystemExit("not an Axo setup launcher (missing valid AXOSETU1 payload)")
PY

if command -v osslsigncode >/dev/null 2>&1; then
  output=$(osslsigncode verify -in "$exe" -require-leaf-hash "sha256:$expected_sha256" 2>&1) || die "Windows installer Authenticode signature, signer or timestamp is invalid"
  grep -q 'Leaf hash match: ok' <<<"$output" || die "Windows installer Authenticode signer does not match windows.authenticode_sha256"
  grep -q 'Timestamp Server Signature verification: ok' <<<"$output" || die "Windows installer Authenticode signature lacks a valid timestamp"
  ! grep -q 'Timestamp is not available' <<<"$output" || die "Windows installer Authenticode signature lacks a valid timestamp"
  grep -q 'Signature verification: ok' <<<"$output" || die "Windows installer Authenticode signature is invalid"
elif command -v powershell.exe >/dev/null 2>&1; then
  AXO_WIN_EXE="$exe" AXO_WIN_EXPECTED_SHA256="$expected_sha256" powershell.exe -NoProfile -Command '$s = Get-AuthenticodeSignature -LiteralPath $env:AXO_WIN_EXE; if ($s.Status -ne "Valid") { Write-Error "invalid Authenticode signature"; exit 1 }; if ($null -eq $s.SignerCertificate) { Write-Error "missing signer certificate"; exit 1 }; $sha = [System.Security.Cryptography.SHA256]::Create(); $hash = -join ($sha.ComputeHash($s.SignerCertificate.RawData) | ForEach-Object { $_.ToString("x2") }); if ($hash -ne $env:AXO_WIN_EXPECTED_SHA256) { Write-Error "signer SHA-256 mismatch"; exit 1 }; if ($null -eq $s.TimeStamperCertificate) { Write-Error "missing timestamp"; exit 1 }' || die "Windows installer Authenticode signature, signer or timestamp is invalid"
else
  die "Authenticode verifier unavailable (install osslsigncode or run on Windows); refusing to publish an unsigned Windows installer"
fi
printf 'ok: signed Windows installer %s (signer sha256 %s)\n' "$exe" "$expected_sha256"
