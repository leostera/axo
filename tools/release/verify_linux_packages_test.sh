#!/usr/bin/env bash
# Exercise Linux package provenance verification with synthetic .deb/.rpm payloads.
set -euo pipefail
verifier=$1
root=$(mktemp -d "${TEST_TMPDIR:-${TMPDIR:-/tmp}}/verify-linux-packages-test.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/bin"
commit=0123456789abcdef0123456789abcdef01234567
python3 - "$root/axo_0.71.0-94_amd64.deb" "$root/wrong.deb" <<'PY'
import io, json, lzma, pathlib, sys, tarfile

def make(path, commit, build=94, arch="amd64"):
    meta = {
        "source_commit": commit, "integrated_main": commit, "dirty": False,
        "release_eligible": True, "package_format": "deb", "package_version": f"0.71.0-{build}",
        "upstream_version": "0.71.0", "build": build, "architecture": arch,
    }
    tar = io.BytesIO()
    with tarfile.open(fileobj=tar, mode="w") as archive:
        payload = json.dumps(meta).encode()
        info = tarfile.TarInfo("./usr/share/doc/axo/release.json")
        info.size = len(payload)
        archive.addfile(info, io.BytesIO(payload))
    xz = lzma.compress(tar.getvalue())

    def member(name, body):
        header = f"{name:<16}{0:<12}{0:<6}{0:<6}{100644:<8}{len(body):<10}`\n".encode()
        assert len(header) == 60
        return header + body + (b"\n" if len(body) % 2 else b"")

    deb = b"!<arch>\n" + member("debian-binary", b"2.0\n") + member("control.tar.xz", xz) + member("data.tar.xz", xz)
    pathlib.Path(path).write_bytes(deb)

make(sys.argv[1], "0123456789abcdef0123456789abcdef01234567")
make(sys.argv[2], "1111111111111111111111111111111111111111")
PY
bash "$verifier" --deb "$root/axo_0.71.0-94_amd64.deb" --expected-version 0.71 --expected-build 94 --expected-commit "$commit" --expected-target x86_64-unknown-linux-gnu >/dev/null
if bash "$verifier" --deb "$root/wrong.deb" --expected-version 0.71 --expected-build 94 --expected-commit "$commit" --expected-target x86_64-unknown-linux-gnu >/dev/null 2>&1; then echo "wrong deb commit must fail" >&2; exit 1; fi
if bash "$verifier" --deb "$root/axo_0.71.0-94_amd64.deb" --expected-version 0.71 --expected-build 95 --expected-commit "$commit" --expected-target x86_64-unknown-linux-gnu >/dev/null 2>&1; then echo "wrong deb build must fail" >&2; exit 1; fi
# RPM path with synthetic provenance.
printf '\xed\xab\xee\xdb' > "$root/axo-0.71.0-94.x86_64.rpm"
python3 - "$root/rpm-release.json" "$commit" <<'PY'
import json, pathlib, sys
pathlib.Path(sys.argv[1]).write_text(json.dumps({
    "source_commit": sys.argv[2], "dirty": False, "release_eligible": True,
    "package_format": "rpm", "package_version": "0.71.0-94", "upstream_version": "0.71.0",
    "build": 94, "architecture": "x86_64",
}))
PY
cat > "$root/bin/rpm2cpio" <<'SH'
#!/usr/bin/env bash
cat "$FIXTURE_ROOT/rpm-release.json"
SH
cat > "$root/bin/cpio" <<'SH'
#!/usr/bin/env bash
case "$*" in *"./usr/share/doc/axo/release.json"*) ;; *) echo "wrong cpio path: $*" >&2; exit 1 ;; esac
cat "$FIXTURE_ROOT/rpm-release.json"
SH
chmod +x "$root/bin/rpm2cpio" "$root/bin/cpio"
PATH="$root/bin:$PATH" FIXTURE_ROOT=$root bash "$verifier" --rpm "$root/axo-0.71.0-94.x86_64.rpm" --expected-version 0.71 --expected-build 94 --expected-commit "$commit" --expected-target x86_64-unknown-linux-gnu >/dev/null
if PATH="$root/bin:$PATH" FIXTURE_ROOT=$root bash "$verifier" --rpm "$root/axo-0.71.0-94.x86_64.rpm" --expected-version 0.71 --expected-build 94 --expected-commit 1111111111111111111111111111111111111111 --expected-target x86_64-unknown-linux-gnu >/dev/null 2>&1; then echo "wrong rpm commit must fail" >&2; exit 1; fi
echo 'linux package provenance tests pass'
