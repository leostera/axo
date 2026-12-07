#!/usr/bin/env python3
"""Package/verify an immutable Linux GTK runtime. Never installs, activates or publishes."""
import argparse
from dataclasses import dataclass
from enum import StrEnum
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import sys
import tarfile
import tempfile

from build_deb import BINARIES, digest, run, source_provenance

EXECUTABLES = (*BINARIES, "AxoDesktop", "launch-desktop")
REQUIRED_LICENSES = {"licenses/THIRD_PARTY_NOTICES.md", "licenses/cua/LICENSE.md",
                     "licenses/cua/THIRD_PARTY_NOTICES.md", "licenses/ghostty/LICENSE",
                     "licenses/ghostty/vendor/nerd-fonts/LICENSE", "licenses/llama.cpp/LICENSE"}
PROJECT_LICENSE_NAMES = ("LICENSE", "LICENSE.md", "LICENSE.txt", "LICENSE.rst", "COPYING", "COPYING.md", "COPYING.txt", "NOTICE", "NOTICE.md", "NOTICE.txt")
REQUIRED = {*EXECUTABLES, *REQUIRED_LICENSES, "AxoPi/index.js", "lib/libaxo-ghostty-gtk.so",
            "share/axo.png", "inference-capabilities.json",
            "share/ghostty/shell-integration/bash/ghostty.bash", "share/terminfo/x/xterm-ghostty"}
MAX_BYTES = 2 * 1024**3
MAX_MEMBERS = 4096
MANIFEST = "manifest.json"


class Accelerator(StrEnum):
    CPU = "cpu"
    CUDA = "cuda"


@dataclass(frozen=True)
class Identity:
    version: str
    build: int
    source_commit: str
    accelerator: Accelerator

    def __post_init__(self):
        if not re.fullmatch(r"\d+\.\d+\.\d+", self.version):
            raise ValueError("invalid bundle version")
        if type(self.build) is not int or self.build < 1:
            raise ValueError("invalid bundle build")
        if not re.fullmatch(r"[0-9a-f]{40}", self.source_commit):
            raise ValueError("invalid bundle source commit")
        if not isinstance(self.accelerator, Accelerator):
            raise ValueError("explicit CPU or CUDA accelerator required")


def license_path(path, directory):
    if str(path) in REQUIRED_LICENSES or str(path) == "licenses/cuda/LICENSE":
        return True
    if directory and str(path) in {"licenses", "licenses/cua", "licenses/llama.cpp", "licenses/cuda", "licenses/project"}:
        return True
    if path.parts[:2] == ("licenses", "project") and len(path.parts) == 3:
        return path.name in PROJECT_LICENSE_NAMES
    if path.parts[:2] == ("licenses", "ghostty"):
        return directory or bool(re.fullmatch(r"(?:licen[cs]e|copying|notice|ofl|ftl)(?:[._-].*)?", path.name, re.IGNORECASE))
    return False


def payload_path(name, directory=False):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or "\\" in name or str(path) != name.rstrip("/"):
        raise ValueError("non-canonical bundle path")
    allowed = str(path) in REQUIRED or str(path) == MANIFEST
    allowed |= path.parts[:1] == ("AxoPi",) and len(path.parts) == 2 and path.suffix in (".js", ".mjs", ".json")
    allowed |= path.parts[:1] == ("lib",) and len(path.parts) == 2 and bool(re.fullmatch(r"lib[^/]+\.so(?:\.\d+)*", path.name))
    allowed |= path.parts[:2] in (("share", "ghostty"), ("share", "terminfo"))
    allowed |= license_path(path, directory)
    directories = {"AxoPi", "lib", "share"}
    if not allowed and str(path) not in directories:
        raise ValueError(f"unexpected bundle member: {name}")
    return str(path)


def members_of(archive, manifested):
    members, seen, total = [], set(), 0
    for member in archive:
        name = payload_path(member.name, directory=member.isdir())
        if member.size < 0:
            raise ValueError("negative bundle member size")
        if member.isdir() and manifested and (member.mode != 0o755 or member.size != 0):
            raise ValueError("unsafe bundle directory mode")
        if member.isfile() and name in REQUIRED_LICENSES and member.size == 0:
            raise ValueError("required redistribution notice is empty")
        if not manifested and name.startswith("licenses/project/"):
            raise ValueError("root project notices must come from the checked source checkout")
        if name in seen or not (member.isfile() or member.isdir()):
            raise ValueError("duplicate, linked or special bundle member")
        if member.isdir() and name in REQUIRED:
            raise ValueError("required bundle file is a directory")
        if not manifested and name == MANIFEST:
            raise ValueError("raw build input must not contain a manifest")
        seen.add(name)
        total += member.size
        members.append(member)
        if total > MAX_BYTES or len(members) > MAX_MEMBERS:
            raise ValueError("bundle exceeds size/member limits")
    files = {m.name for m in members if m.isfile()}
    if any(str(parent) in files for name in files for parent in PurePosixPath(name).parents):
        raise ValueError("bundle file is also used as a parent directory")
    if not REQUIRED <= files or (manifested and MANIFEST not in files):
        raise ValueError("incomplete GTK runtime; headless substitution is forbidden")
    return members


def unpack_payload(path, destination):
    with tarfile.open(path) as archive:
        members = members_of(archive, manifested=False)
        archive.extractall(destination, members=members, filter="data")
    for path in destination.rglob("*"):
        executable = path.relative_to(destination).as_posix() in EXECUTABLES or path.parent == destination / "lib"
        path.chmod(0o755 if path.is_dir() or executable else 0o644)


def elf_dependencies(path):
    dynamic = run("readelf", "--dynamic", "--wide", str(path))
    return {"needed": re.findall(r"\(NEEDED\).*?\[([^]]+)\]", dynamic),
            "runpath": re.findall(r"\((?:RUNPATH|RPATH)\).*?\[([^]]+)\]", dynamic)}


def inference_capability(root, accelerator, dependencies):
    capability = json.loads((root / "inference-capabilities.json").read_text())
    if capability.get("name") != "llama.cpp" or capability.get("compiledAccelerator") != accelerator.value:
        raise ValueError("inference metadata does not match the explicitly selected accelerator")
    if not re.fullmatch(r"[0-9a-f]{40}", capability.get("commit", "")):
        raise ValueError("inference metadata lacks the exact runtime pin")
    cuda_license = root / "licenses/cuda/LICENSE"
    if accelerator == Accelerator.CUDA and (not cuda_license.is_file() or cuda_license.stat().st_size == 0):
        raise ValueError("CUDA bundle requires the toolkit's redistribution license")
    uses_cuda = "libcuda.so.1" in dependencies["axod-infer"]["needed"]
    if uses_cuda != (accelerator == Accelerator.CUDA):
        raise ValueError("helper ELF and accelerator metadata disagree")
    return capability


def check_versions(root, identity):
    if run(str(root / "axod"), "--version") != f"axod {identity.version} (build {identity.build})":
        raise ValueError("daemon does not match source version/build")
    if run(str(root / "axo"), "--version") != f"axo {identity.version}":
        raise ValueError("CLI does not match source version")


def copy_project_licenses(source, root):
    copied = []
    for name in PROJECT_LICENSE_NAMES:
        path = source / name
        if not path.exists():
            continue
        if path.is_symlink() or not path.is_file() or path.stat().st_size == 0:
            raise ValueError("project license must be a nonempty regular source file")
        directory = root / "licenses/project"
        directory.mkdir(exist_ok=True)
        directory.chmod(0o755)
        destination = directory / name
        shutil.copyfile(path, destination)
        destination.chmod(0o644)
        copied.append(destination.relative_to(root).as_posix())
    return copied


def manifest_for(root, identity, provenance, input_sha256, project_licenses):
    dependencies = {name: elf_dependencies(root / name) for name in (*BINARIES, "AxoDesktop", "lib/libaxo-ghostty-gtk.so")}
    capability = inference_capability(root, identity.accelerator, dependencies)
    check_versions(root, identity)
    files = {}
    for path in sorted(root.rglob("*")):
        if path.is_file():
            name = path.relative_to(root).as_posix()
            files[name] = {"sha256": digest(path), "size": path.stat().st_size, "mode": path.stat().st_mode & 0o777}
    return {"schemaVersion": 1, "product": "Axo", "shape": "linux-gtk-runtime", "platform": "linux",
            "architecture": "x86_64", "version": identity.version, "build": identity.build,
            **provenance, "compiledAccelerator": identity.accelerator.value,
            "inference": capability, "elf": dependencies, "input_archive_sha256": input_sha256,
            "project_license_files": project_licenses,
            "integration": {"daemonUnit": "axod.service", "desktopUnit": "axo-desktop.service",
                            "desktopEntry": "dev.leostera.AxoDesktop.Prototype.desktop",
                            "desktopState": "preserve", "stateDirectory": "%h/.axo/server",
                            "automaticActivation": False}, "files": files}


def write_archive(root, destination):
    with (destination.open("wb") as output,
          gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as compressed,
          tarfile.open(fileobj=compressed, mode="w") as archive):
        for path in sorted(root.rglob("*")):
            info = archive.gettarinfo(path, arcname=path.relative_to(root).as_posix())
            info.uid = info.gid = info.mtime = 0
            info.uname = info.gname = ""
            if not path.is_file():
                archive.addfile(info)
                continue
            with path.open("rb") as stream:
                archive.addfile(info, stream)


def parsed_manifest(value):
    try:
        identity = Identity(value["version"], value["build"], value["source_commit"], Accelerator(value["compiledAccelerator"]))
        if type(value["schemaVersion"]) is not int or (value["schemaVersion"], value["product"], value["shape"], value["platform"], value["architecture"]) != (1, "Axo", "linux-gtk-runtime", "linux", "x86_64"):
            raise ValueError("unsupported bundle manifest")
        if type(value["release_eligible"]) is not bool or type(value["dirty"]) is not bool:
            raise ValueError("invalid release provenance")
        if value["release_eligible"] and (value["dirty"] or value["integrated_main"] != identity.source_commit):
            raise ValueError("release provenance is inconsistent")
        if value["inference"]["compiledAccelerator"] != identity.accelerator.value:
            raise ValueError("inconsistent accelerator provenance")
        project_licenses = value["project_license_files"]
        if not isinstance(project_licenses, list) or not all(isinstance(name, str) for name in project_licenses):
            raise ValueError("invalid project license inventory")
        if not isinstance(value["files"], dict):
            raise ValueError("invalid file inventory")
        return identity
    except (KeyError, TypeError) as error:
        raise ValueError("incomplete bundle manifest") from error


def verify_bundle(path, expected_sha256):
    if not re.fullmatch(r"[0-9a-f]{64}", expected_sha256) or digest(path) != expected_sha256:
        raise ValueError("bundle SHA256 differs from the independently pinned checksum")
    with tarfile.open(path) as archive:
        members = members_of(archive, manifested=True)
        manifest_member = next(m for m in members if m.name == MANIFEST)
        if manifest_member.size > 4 * 1024**2:
            raise ValueError("manifest exceeds size limit")
        value = json.load(archive.extractfile(manifest_member))
        identity = parsed_manifest(value)
        capability_member = next(m for m in members if m.name == "inference-capabilities.json")
        if capability_member.size > 256 * 1024:
            raise ValueError("inference metadata exceeds size limit")
        if json.load(archive.extractfile(capability_member)) != value["inference"]:
            raise ValueError("manifest and packaged inference metadata disagree")
        uses_cuda = "libcuda.so.1" in value["elf"]["axod-infer"]["needed"]
        if uses_cuda != (identity.accelerator == Accelerator.CUDA):
            raise ValueError("manifest ELF and accelerator provenance disagree")
        files = {m.name: m for m in members if m.isfile() and m.name != MANIFEST}
        if set(files) != set(value["files"]):
            raise ValueError("manifest does not describe every payload file exactly once")
        if identity.accelerator == Accelerator.CUDA and (
                "licenses/cuda/LICENSE" not in files or files["licenses/cuda/LICENSE"].size == 0):
            raise ValueError("CUDA redistribution license is missing")
        if {name for name in files if name.startswith("licenses/project/")} != set(value["project_license_files"]):
            raise ValueError("project license inventory differs from packaged source notices")
        for name, member in files.items():
            record = value["files"][name]
            executable = name in EXECUTABLES or PurePosixPath(name).parts[0] == "lib"
            expected_mode = 0o755 if executable else 0o644
            if (not isinstance(record, dict) or type(record.get("size")) is not int
                    or type(record.get("mode")) is not int or member.mode != expected_mode):
                raise ValueError("invalid file inventory or unsafe file mode")
            with archive.extractfile(member) as stream:
                actual = hashlib.file_digest(stream, "sha256").hexdigest()
            if record != {"sha256": actual, "size": member.size, "mode": member.mode}:
                raise ValueError(f"bundle file differs from manifest: {name}")
        return value


def build_bundle(source, runtime, output, accelerator, candidate):
    provenance = source_provenance(source, candidate)
    config = json.loads((source / "config.json").read_text())
    identity = Identity(config["version"] + ".0", config["builds"]["axod"], provenance["source_commit"], accelerator)
    with tempfile.TemporaryDirectory(prefix="axo-gtk-bundle-") as temporary:
        root = Path(temporary) / "payload"
        unpack_payload(runtime, root)
        project_licenses = copy_project_licenses(source, root)
        manifest = manifest_for(root, identity, provenance, digest(runtime), project_licenses)
        (root / MANIFEST).write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
        (root / MANIFEST).chmod(0o644)
        output.mkdir(parents=True, exist_ok=True)
        suffix = ".candidate.tar.gz" if candidate else ".tar.gz"
        artifact = output / f"axo-linux-gtk-{identity.version}-{identity.build}-{accelerator.value}{suffix}"
        outputs = [artifact, *(Path(str(artifact) + suffix) for suffix in (".json", ".sha256", ".manifest.json"))]
        if any(path.exists() or path.is_symlink() for path in outputs):
            raise FileExistsError("refusing to overwrite a bundle or existing receipt; reconcile prior attempts")
        descriptor, temporary_output = tempfile.mkstemp(prefix=".axo-gtk-", suffix=".tar.gz", dir=output)
        os.close(descriptor)
        staged = Path(temporary_output)
        try:
            write_archive(root, staged)
            sha256 = digest(staged)
            verify_bundle(staged, sha256)
            staged.chmod(0o644)
            os.link(staged, artifact)  # Atomic no-replace publication to the local output directory only.
        finally:
            staged.unlink(missing_ok=True)
        result = {**provenance, "version": identity.version, "build": identity.build,
                  "compiledAccelerator": accelerator.value, "artifact": str(artifact.resolve()),
                  "sha256": sha256, "size": artifact.stat().st_size,
                  "manifest_sha256": digest(root / MANIFEST), "packager_sha256": digest(Path(__file__)),
                  "environment": {"distribution": platform.freedesktop_os_release().get("PRETTY_NAME"),
                                  "kernel": platform.release(), "python": platform.python_version(), "libc": platform.libc_ver()}}
        for suffix, contents in ((".json", json.dumps(result, indent=2) + "\n"),
                                 (".sha256", f"{sha256}  {artifact.name}\n"),
                                 (".manifest.json", (root / MANIFEST).read_text())):
            with Path(str(artifact) + suffix).open("x") as stream:
                stream.write(contents)
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("build")
    for name in ("source", "runtime", "output"):
        build.add_argument("--" + name, type=Path, required=True)
    build.add_argument("--accelerator", choices=list(Accelerator), required=True)
    build.add_argument("--candidate", action="store_true", help="explicitly non-release-eligible artifact")
    verify = commands.add_parser("verify")
    verify.add_argument("archive", type=Path)
    verify.add_argument("--sha256", required=True, help="independently pinned archive SHA256")
    verify.add_argument("--accelerator", choices=list(Accelerator), required=True, help="expected accelerator; never infer a downgrade")
    verify.add_argument("--candidate", action="store_true", help="verify non-release bytes only; grants no installation authority")
    args = parser.parse_args()
    if args.command == "verify":
        value = verify_bundle(args.archive, args.sha256)
        if value["compiledAccelerator"] != args.accelerator:
            raise ValueError("bundle differs from the explicitly expected accelerator")
        if not args.candidate and not value["release_eligible"]:
            raise ValueError("candidate is not a release; explicit --candidate is required for isolated verification")
        result = {"verified": True, "source_commit": value["source_commit"], "compiledAccelerator": value["compiledAccelerator"],
                  "release_eligible": value["release_eligible"], "files": len(value["files"])}
    else:
        if platform.system() != "Linux" or platform.machine() != "x86_64":
            parser.error("native Linux x86_64 builder required")
        result = build_bundle(args.source.resolve(strict=True), args.runtime.resolve(strict=True), args.output,
                              Accelerator(args.accelerator), args.candidate)
    sys.stdout.write(json.dumps(result) + "\n")


if __name__ == "__main__":
    main()
