#!/usr/bin/env python3
"""Verify a newly published Axo GitHub release. Does not publish, install, or use credentials.

Supply the original release-tested artifact ZIP downloaded for the pinned run,
not a re-zipped copy. Its bytes must match the digest from the Actions API.
"""
import argparse
import hashlib
import io
import json
import lzma
import platform
import re
import struct
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

REPO = "leostera/axo"
GITHUB = f"https://api.github.com/repos/{REPO}"
REPO_ROOT = Path(__file__).resolve().parents[2]
MACOS_INSTALLER_VERIFY = REPO_ROOT / "tools/apple/installer/verify_macos_installer.sh"
ARCHIVES = {
    "axo-aarch64-apple-darwin.app.zip": "app",
    "axo-aarch64-apple-darwin.pkg": "pkg",
    "axo-aarch64-apple-darwin.dmg": "dmg",
    "axo-aarch64-apple-darwin.tar.gz": "host",
    "axo-x86_64-apple-darwin.tar.gz": "host",
    "axo-x86_64-unknown-linux-gnu.tar.gz": "host",
    "axo-x86_64-unknown-linux-gnu.deb": "deb",
    "axo-x86_64-unknown-linux-gnu.rpm": "rpm",
    "axo-aarch64-unknown-linux-gnu.tar.gz": "host",
    "axo-install-linux.sh": "script",
    "axo-x86_64-pc-windows-msvc.zip": "windows",
    "axo-setup-x86_64-pc-windows-gnu.exe": "windows-installer",
}
ARCHIVE_NAMES = [*ARCHIVES, "SHA256SUMS.txt"]
SUMS = "SHA256SUMS.txt"
MIB = 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def get(url, dest, cap=2 * MIB):
    # Fixed public endpoints only. Ignore curlrc and proxy/token environment;
    # release asset redirects are HTTPS and carry no client credentials.
    seconds = 120 if cap > 2 * MIB else 30
    result = subprocess.run([
        "/usr/bin/curl", "-q", "--fail", "--silent", "--location", "--max-redirs", "3",
        "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "8",
        "--max-time", str(seconds), "--max-filesize", str(cap),
        "--user-agent", "axo-release-verifier (https://github.com/leostera/axo)",
        "--write-out", "%{size_download} bytes in %{time_total}s", "--output", str(dest), url,
    ], env={"PATH": "/usr/bin:/bin"}, timeout=seconds + 4, capture_output=True, text=True)
    require(result.returncode == 0, f"GET failed for {url} (curl {result.returncode}, {result.stdout})")
    require(0 < dest.stat().st_size <= cap, f"unexpected response size for {url}")


def api(url, work):
    dest = work / "reply.json"
    get(url, dest)
    return json.loads(dest.read_bytes())


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def require_tag_and_run(release_tag, sha, run_id, work):
    ref = api(f"{GITHUB}/git/ref/tags/{release_tag}", work)
    require(ref["ref"] == f"refs/tags/{release_tag}", "wrong tag ref")
    obj = ref["object"]
    require(obj["type"] == "tag", "release tag must be annotated")
    tag = api(f"{GITHUB}/git/tags/{obj['sha']}", work)
    require(tag["sha"] == obj["sha"] and tag["tag"] == release_tag, "wrong annotated tag")
    obj = tag["object"]
    require(obj["type"] == "commit" and obj["sha"] == sha, "tag points at a different commit")
    run = api(f"{GITHUB}/actions/runs/{run_id}", work)
    require(run["id"] == run_id and run["run_attempt"] >= 1 and run["workflow_id"] > 0
            and run["head_sha"] == sha and run["event"] in ("push", "workflow_dispatch")
            and run["head_branch"] == release_tag
            and run["path"].split("@", 1)[0] == ".github/workflows/release.yml"
            and run["repository"]["full_name"] == REPO
            and run["head_repository"]["full_name"] == REPO
            and run["status"] == "completed" and run["conclusion"] == "success",
            "run is not the successful release tag-push for the pinned commit")
    print(f"GitHub tag {release_tag} → {sha}; successful release run {run_id}", flush=True)


def tested_artifact(run_id, archive, release_tag, sha, version, work):
    require(archive.is_file() and archive.stat().st_size <= 512 * MIB, "missing or oversized Actions ZIP")
    data = api(f"{GITHUB}/actions/runs/{run_id}/artifacts?name=release-tested&per_page=100", work)
    rows = data["artifacts"]
    require(data["total_count"] == len(rows) == 1, "expected exactly one release-tested artifact")
    artifact = rows[0]
    require(artifact["name"] == "release-tested" and not artifact["expired"]
            and artifact["size_in_bytes"] == archive.stat().st_size
            and artifact.get("digest") == "sha256:" + sha256(archive),
            "local ZIP does not match the pinned run's release-tested artifact digest/size")
    print(f"Actions artifact {artifact['id']} digest verified", flush=True)
    with zipfile.ZipFile(archive) as z:
        files = {info.filename: z.read(info) for info in z.infolist() if not info.is_dir()}
    expected = {"manifest.json"} | {f"archives/{name}" for name in ARCHIVE_NAMES}
    require(set(files) == expected, "unexpected release-tested artifact contents")
    manifest = json.loads(files["manifest.json"])
    require(manifest["schema"] == 1 and manifest["tag"] == release_tag
            and manifest["version"] == version and manifest["source"] == sha
            and str(manifest["runId"]) == str(run_id)
            and manifest.get("productionCdnUntouched") is True,
            "tested manifest identity differs")
    require(sorted(manifest["archives"]) == sorted(ARCHIVE_NAMES), "tested manifest inventory differs")
    require(isinstance(manifest.get("builds"), dict) and isinstance(manifest.get("signing"), dict)
            and all(manifest["signing"].get(name) for name in ARCHIVES),
            "tested manifest lacks builds/signing metadata")
    archives = {}
    for name in ARCHIVE_NAMES:
        data_bytes = files[f"archives/{name}"]
        entry = manifest["archives"][name]
        require(entry["path"] == f"target/release-ci/archives/{name}", f"unexpected manifest path: {name}")
        require(entry["size"] == len(data_bytes) and entry["sha256"] == sha256_bytes(data_bytes),
                f"tested archive differs from manifest: {name}")
        archives[name] = data_bytes
    sums = "".join(f"{manifest['archives'][name]['sha256']}  {name}\n"
                   for name in sorted(ARCHIVES)).encode("ascii")
    require(archives[SUMS] == sums, "tested SHA256SUMS.txt differs from manifest")
    return manifest, archives


def verify_public_release(release_tag, version, sha, manifest, tested, work):
    release = api(f"{GITHUB}/releases/tags/{release_tag}", work)
    require(release["tag_name"] == release_tag and not release["draft"],
            "expected published release")
    body = release.get("body") or ""
    require("NOT notarized" in body and "cdn/latest.json" in body,
            "release notes must label unsigned/not-notarized artifacts")
    assets = {a["name"]: a for a in release["assets"]}
    require(set(assets) == set(ARCHIVE_NAMES) and len(release["assets"]) == len(assets),
            "release asset names do not match the archive matrix plus SHA256SUMS.txt")
    public = {}
    for name, asset in sorted(assets.items()):
        dest = work / name
        url = f"https://github.com/{REPO}/releases/download/{release_tag}/{name}"
        require(asset["state"] == "uploaded" and asset["browser_download_url"] == url,
                f"unexpected asset metadata for {name}")
        get(url, dest, 512 * MIB if name != SUMS else 8192)
        require(dest.stat().st_size == asset["size"], f"asset size mismatch for {name}")
        require(asset.get("digest") == "sha256:" + sha256(dest), f"missing or wrong GitHub asset digest: {name}")
        public[name] = dest.read_bytes()
        require(public[name] == tested[name], f"public release asset differs from tested artifact: {name}")
    sums = {}
    for line in public[SUMS].decode("ascii").splitlines():
        m = re.fullmatch(r"([0-9a-f]{64}) [ *]([A-Za-z0-9_.-]+)", line)
        require(m is not None, "invalid SHA256SUMS.txt line")
        digest, name = m.groups()
        require(name not in sums, f"duplicate SHA256SUMS entry: {name}")
        sums[name] = digest
    require(set(sums) == set(ARCHIVES), "checksum names do not match the archive matrix")
    for name, digest in sorted(sums.items()):
        require(sha256_bytes(public[name]) == digest, f"checksum mismatch: {name}")
    verify_payloads(version, manifest["builds"], sha, public)
    script_check = subprocess.run(["/bin/sh", "-n", str(work / "axo-install-linux.sh")],
                                  capture_output=True, text=True, timeout=30)
    require(script_check.returncode == 0, f"Linux install script syntax failed: {script_check.stderr.strip()}")
    pkg = work / "axo-aarch64-apple-darwin.pkg"
    dmg = work / "axo-aarch64-apple-darwin.dmg"
    require(MACOS_INSTALLER_VERIFY.is_file(), f"missing macOS installer verifier: {MACOS_INSTALLER_VERIFY}")
    verify = subprocess.run([
        "/bin/bash", str(MACOS_INSTALLER_VERIFY),
        "--pkg", str(pkg), "--dmg", str(dmg),
        "--expected-version", version, "--expected-build", str(manifest["builds"]["mac"]),
        "--expected-commit", sha,
    ], capture_output=True, text=True, timeout=180)
    require(verify.returncode == 0, f"macOS installer verification failed: {verify.stderr.strip()}")
    print("Public release assets and SHA-256 verified: " + ", ".join(sorted(ARCHIVES)), flush=True)


def tar_members(blob):
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as archive:
        return {m.name.lstrip("./"): m for m in archive.getmembers() if m.isfile()}


def tar_member(blob, name, cap=256 * MIB):
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as archive:
        for member in archive:
            if member.name.lstrip("./") == name:
                require(member.isfile() and 0 < member.size <= cap, f"invalid tar member: {name}")
                return archive.extractfile(member).read(cap + 1)
    raise ValueError(f"missing tar member: {name}")


def zip_files(blob):
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        return {info.filename: z.read(info) for info in z.infolist() if not info.is_dir()}


def check_macho(binary, platform_name):
    header = {"darwin-arm64": "cffaedfe0c000001", "darwin-x64": "cffaedfe07000001"}[platform_name]
    require(len(binary) >= 8 and binary[:8].hex() == header, f"wrong Mach-O architecture: {platform_name}")


def check_elf(binary, platform_name):
    machine = {"linux-arm64": 183, "linux-x64": 62}[platform_name]
    require(len(binary) >= 20 and binary[:6] == bytes.fromhex("7f454c460201")
            and int.from_bytes(binary[18:20], "little") == machine,
            f"wrong ELF architecture: {platform_name}")


def check_pe(binary, platform_name):
    require(platform_name == "win32-x64" and len(binary) >= 0x40 and binary[:2] == b"MZ",
            "bad Windows PE header")
    pe = int.from_bytes(binary[0x3c:0x40], "little")
    require(pe + 6 <= len(binary) and binary[pe:pe + 6] == b"PE\x00\x00\x64\x86",
            f"wrong PE architecture: {platform_name}")


def deb_members(blob):
    require(blob[:8] == b"!<arch>\n", "invalid Debian ar archive")
    offset = 8
    data = None
    while offset + 60 <= len(blob):
        header = blob[offset:offset + 60]
        name = header[:16].decode("ascii").strip().rstrip("/")
        size = int(header[48:58].decode("ascii").strip())
        offset += 60
        body = blob[offset:offset + size]
        offset += size + (size % 2)
        if name.startswith("data.tar"):
            data = body
            break
    require(data is not None, "Debian package has no data archive")
    if data[:6] == b"\xfd7zXZ\x00":
        raw = lzma.decompress(data)
    else:
        raise ValueError("unexpected Debian data compression")
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        files = {}
        for member in archive.getmembers():
            if member.isfile():
                files[member.name.lstrip("./")] = archive.extractfile(member).read()
        return files


def verify_payloads(version, builds, sha, archives):
    app = zip_files(archives["axo-aarch64-apple-darwin.app.zip"])
    for member in ("Axo.app/Contents/Info.plist", "Axo.app/Contents/MacOS/Axo",
                   "Axo.app/Contents/Helpers/axod", "Axo.app/Contents/Helpers/axo",
                   "Axo.app/Contents/Helpers/axo-askpass"):
        require(member in app, f"app bundle is missing {member}")
    require(any(name.startswith("Axo.app/Contents/Resources/AxoPi/") and name.endswith(".js") for name in app),
            "app bundle is missing the Pi extension")
    import plistlib
    plist = plistlib.loads(app["Axo.app/Contents/Info.plist"])
    require(plist.get("CFBundleIdentifier") == "dev.leostera.axo", "app bundle identifier differs")
    require(plist.get("CFBundleShortVersionString") == version, "app version differs")
    require(str(plist.get("CFBundleVersion")) == str(builds["mac"]), "app build number differs")
    require(str(plist.get("AXODBuildNumber")) == str(builds["axod"]), "app axod build number differs")
    embedded = str(plist.get("AXOGitCommit", ""))
    require(len(embedded) >= 7 and sha.startswith(embedded), "app embedded commit differs")
    for member in ("Axo.app/Contents/MacOS/Axo", "Axo.app/Contents/Helpers/axod",
                   "Axo.app/Contents/Helpers/axo", "Axo.app/Contents/Helpers/axo-askpass"):
        check_macho(app[member], "darwin-arm64")
    require(archives["axo-aarch64-apple-darwin.pkg"][:4] == b"xar!",
            "macOS installer pkg is not a xar product archive")
    require(archives["axo-aarch64-apple-darwin.dmg"][-512:-508] == b"koly",
            "macOS installer dmg is not a UDIF disk image")

    for name, platform_name in (
        ("axo-aarch64-apple-darwin.tar.gz", "darwin-arm64"),
        ("axo-x86_64-apple-darwin.tar.gz", "darwin-x64"),
        ("axo-x86_64-unknown-linux-gnu.tar.gz", "linux-x64"),
        ("axo-aarch64-unknown-linux-gnu.tar.gz", "linux-arm64"),
    ):
        members = tar_members(archives[name])
        for member in ("axod", "axo", "axo-askpass", "AxoPi/index.js"):
            require(member in members, f"{name} is missing {member}")
        for binary in ("axod", "axo", "axo-askpass"):
            payload = tar_member(archives[name], binary)
            if platform_name.startswith("darwin-"):
                check_macho(payload, platform_name)
            else:
                check_elf(payload, platform_name)

    deb = deb_members(archives["axo-x86_64-unknown-linux-gnu.deb"])
    for member in ("usr/lib/axo/axod", "usr/lib/axo/axo", "usr/lib/axo/axo-askpass",
                   "usr/lib/axo/AxoPi/index.js", "usr/bin/axo", "usr/bin/axod"):
        require(member in deb, f"Debian package is missing {member}")
    check_elf(deb["usr/lib/axo/axod"], "linux-x64")

    require(archives["axo-x86_64-unknown-linux-gnu.rpm"][:4] == bytes.fromhex("edabeedb"),
            "Linux RPM package has wrong magic")
    require(archives["axo-install-linux.sh"][:9] == b"#!/bin/sh",
            "Linux install script has wrong shebang")

    setup = archives["axo-setup-x86_64-pc-windows-gnu.exe"]
    check_pe(setup, "win32-x64")
    magic = b"AXOSETU1"
    pos = setup.rfind(magic)
    found_inner = False
    while pos >= 16:
        length_at = pos - 8
        payload_len = int.from_bytes(setup[length_at:pos], "little")
        if 0 < payload_len < length_at:
            start = length_at - payload_len
            inner = setup[start:length_at]
            if len(inner) >= 0x40 and inner[:2] == b"MZ":
                inner_pe = int.from_bytes(inner[0x3c:0x40], "little")
                if inner_pe + 6 <= len(inner) and inner[inner_pe:inner_pe + 6] == b"PE\x00\x00\x64\x86":
                    found_inner = True
                    break
        pos = setup.rfind(magic, 0, pos)
    require(found_inner, "Windows setup launcher has no valid AXOSETU1 inner payload")

    windows = zip_files(archives["axo-x86_64-pc-windows-msvc.zip"])
    for member in ("axod.exe", "build-manifest.json"):
        require(member in windows, f"Windows package is missing {member}")
    build_manifest = json.loads(windows["build-manifest.json"])
    require(build_manifest.get("version") == f"{version}.0", "Windows package version differs")
    require(build_manifest.get("gitCommit") == sha, "Windows package commit differs")
    require(build_manifest.get("signature") == "NotSigned", "Windows package signature differs")
    check_pe(windows["axod.exe"], "win32-x64")
    if "axo.exe" in windows:
        check_pe(windows["axo.exe"], "win32-x64")
    print("Archive payloads, architectures and source metadata verified", flush=True)


def smoke_native(version, sha, builds, host_tar, work):
    smoke = work / "smoke"
    smoke.mkdir()
    for name in ("axo", "axod", "axo-askpass"):
        binary = smoke / name
        binary.write_bytes(tar_member(host_tar, name))
        binary.chmod(0o700)
    (smoke / "AxoPi").mkdir()
    (smoke / "AxoPi/index.js").write_bytes(tar_member(host_tar, "AxoPi/index.js"))
    env = {"PATH": "/usr/bin:/bin", "HOME": str(smoke), "NO_COLOR": "1"}

    def run(*args):
        result = subprocess.run([str(smoke / args[0]), *args[1:]], cwd=smoke, env=env, timeout=15,
                                capture_output=True, text=True)
        require(result.returncode == 0, f"native command {args[0]} exited {result.returncode}")
        return result.stdout.strip()

    require(run("axo", "--version") == f"axo {version}.0", "wrong axo binary version")
    require(run("axod", "--version") == f"axod {version}.0 (build {builds['axod']})",
            "wrong axod binary version")
    require(run("axo", "--help") != "", "axo --help produced no output")
    print(f"macOS ARM64 smoke passed for axo {version} and axod build {builds['axod']}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", required=True, help="release tag, e.g. v0.133")
    parser.add_argument("--commit", required=True, help="pinned 40-character tag commit")
    parser.add_argument("--run-id", required=True, type=int, help="pinned GitHub Release workflow run ID")
    parser.add_argument("--tested-zip", required=True, type=Path, help="original CI artifact ZIP")
    parser.add_argument("--go", action="store_true", help="explicitly enable public reads and the local smoke run")
    args = parser.parse_args()
    require(args.go, "wait for GO before invoking with --go")
    match = re.fullmatch(r"v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))", args.tag)
    require(match is not None, "provide a canonical vMAJOR.MINOR release tag")
    version = match.group(1)
    require(re.fullmatch(r"[0-9a-f]{40}", args.commit) is not None and args.run_id > 0,
            "provide exact tag commit and run ID")
    require(platform.system() == "Darwin" and platform.machine() == "arm64", "requires native macOS ARM64")
    with tempfile.TemporaryDirectory(prefix="axo-release-") as tmp:
        work = Path(tmp).resolve()
        require_tag_and_run(args.tag, args.commit, args.run_id, work)
        manifest, tested = tested_artifact(args.run_id, args.tested_zip, args.tag, args.commit, version, work)
        verify_public_release(args.tag, version, args.commit, manifest, tested, work)
        smoke_native(version, args.commit, manifest["builds"], tested["axo-aarch64-apple-darwin.tar.gz"], work)
    print(f"PASS: {args.tag} release verification")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired,
            zipfile.BadZipFile, tarfile.TarError, lzma.LZMAError) as error:
        print(f"FAIL: {error}", file=sys.stderr)
        sys.exit(1)
