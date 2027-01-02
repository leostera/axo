#!/usr/bin/env python3
"""Build Axo Linux host packages (.deb and/or .rpm) from one validated runtime archive.

The builder never publishes, installs, signs or activates a package. Release mode
requires clean primary main matching origin/main; --candidate marks local artifacts
explicitly non-release-eligible without bypassing retention guards.
"""
import argparse
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
LINUX = HERE.parent
sys.path.insert(0, str(LINUX))
import build_deb as legacy  # noqa: E402  validated runtime unpack + release guards

BINARIES = legacy.BINARIES
ARCHES = {
    "x86_64": {"deb": "amd64", "rpm": "x86_64", "target": "x86_64-unknown-linux-gnu"},
    "aarch64": {"deb": "arm64", "rpm": "aarch64", "target": "aarch64-unknown-linux-gnu"},
}
MAINTAINER = "Axo <leandro@ostera.io>"
HOMEPAGE = "https://axo.leostera.dev"

UNIT = """# Managed by Axo packaging; see linux/packaging/README.md
[Unit]
Description=Axo personal host daemon
StartLimitIntervalSec=60
StartLimitBurst=3
After=network.target

[Service]
Type=simple
ExecStart={exec_start} --server-dir %h/.axo/server --socket %h/.axo/server/axod.sock --host-credentials files
WorkingDirectory=%h
Environment="PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin:{runtime_dir}"
UMask=0077
Restart=on-failure
RestartSec=2
TimeoutStopSec=20
KillMode=control-group
SendSIGKILL=no
LimitNOFILE=10240

[Install]
WantedBy=default.target
"""

GUIDE = """Axo headless Linux host ({format})
Verify the published SHA256 before installation. Stop a running daemon before updating.
Packages contain the CLI, daemon, helpers, Pi extension and an opt-in systemd user unit.
Installation never starts, stops or restarts services, changes pairing, or writes user state.

After installing (or upgrading), as your login user (not root):
  systemctl --user daemon-reload
  systemctl --user enable --now axod.service

Your agent executables (for example Pi) must be available in the user manager's PATH.
Axo state stays in ~/.axo and is preserved across upgrades and removal.
Existing ~/.local/bin commands and ~/.config/systemd/user overrides are not replaced.
No automatic updater, rollback, signed APT/DNF repository or native terminal is included.
"""


def run(*arguments, cwd=None, timeout=600, env=None):
    result = subprocess.run(arguments, cwd=cwd, text=True, capture_output=True,
                            timeout=timeout, env=env)
    if result.returncode:
        detail = result.stderr.strip() or result.stdout.strip()
        raise RuntimeError(f"{arguments[0]} failed ({result.returncode}): {detail}")
    return result.stdout.strip()


def digest(path):
    return legacy.digest(path)


def package_identity(config):
    version = config.get("version")
    build = config.get("builds", {}).get("axod")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+", version):
        raise ValueError("invalid config version (expected MAJOR.MINOR)")
    if type(build) is not int or build < 1:
        raise ValueError("invalid config builds.axod")
    return version + ".0", build


def elf_arch(path):
    with path.open("rb") as stream:
        header = stream.read(20)
    if len(header) < 20 or header[:4] != b"\x7fELF" or header[4] != 2 or header[5] != 1:
        raise ValueError(f"{path.name} is not a 64-bit little-endian ELF executable")
    machine = int.from_bytes(header[18:20], "little")
    arch = {62: "x86_64", 183: "aarch64"}.get(machine)
    if arch is None:
        raise ValueError(f"{path.name} has unsupported ELF machine {machine}")
    return arch


def runtime_arch(runtime):
    found = {elf_arch(runtime / name) for name in BINARIES}
    if len(found) != 1:
        raise ValueError("runtime executables have different architectures")
    arch = found.pop()
    if platform.machine() != arch:
        raise ValueError(f"native {arch} builder required (host is {platform.machine()})")
    return ARCHES[arch]


def package_filename(fmt, upstream, build, arch, candidate):
    suffix = ".candidate" if candidate else ""
    if fmt == "deb":
        return f"axo_{upstream}-{build}_{arch['deb']}{suffix}.deb"
    return f"axo-{upstream}-{build}.{arch['rpm']}{suffix}.rpm"


def write_release_metadata(docs, provenance, fmt, upstream, build, arch, runtime):
    hashes = {name: digest(runtime / name) for name in BINARIES}
    (docs / "release.json").write_text(json.dumps({
        **provenance,
        "package_format": fmt,
        "package_version": f"{upstream}-{build}",
        "upstream_version": upstream,
        "build": build,
        "platform": "linux",
        "architecture": arch[fmt],
        "binary_sha256": hashes,
    }, indent=2) + "\n")


def normalize_tree(root, executables):
    for path in [root, *root.rglob("*")]:
        if path.is_symlink():
            continue
        if path.is_dir() or path in executables:
            path.chmod(0o755)
        else:
            path.chmod(0o644)


def assemble_deb_tree(payload, root, upstream, build, provenance, arch):
    destination = root / "usr/lib/axo"
    destination.parent.mkdir(parents=True)
    shutil.copytree(payload, destination)
    bindir = root / "usr/bin"
    bindir.mkdir(parents=True)
    for name in ("axo", "axod"):
        (bindir / name).symlink_to(f"../lib/axo/{name}")
    unit = root / "usr/lib/systemd/user/axod.service"
    unit.parent.mkdir(parents=True)
    unit.write_text(UNIT.format(exec_start="/usr/lib/axo/axod", runtime_dir="/usr/lib/axo"))
    docs = root / "usr/share/doc/axo"
    docs.mkdir(parents=True)
    (docs / "README.Debian").write_text(GUIDE.format(format="Debian/Ubuntu"))
    write_release_metadata(docs, provenance, "deb", upstream, build, arch, destination)
    normalize_tree(root, {destination / name for name in BINARIES})


def assemble_rpm_tree(payload, root, upstream, build, provenance, arch):
    destination = root / "usr/libexec/axo"
    destination.parent.mkdir(parents=True)
    shutil.copytree(payload, destination)
    bindir = root / "usr/bin"
    bindir.mkdir(parents=True)
    for name in ("axo", "axod"):
        (bindir / name).symlink_to(f"../libexec/axo/{name}")
    unit = root / "usr/lib/systemd/user/axod.service"
    unit.parent.mkdir(parents=True)
    unit.write_text(UNIT.format(exec_start="/usr/libexec/axo/axod", runtime_dir="/usr/libexec/axo"))
    docs = root / "usr/share/doc/axo"
    docs.mkdir(parents=True)
    (docs / "README.md").write_text(GUIDE.format(format="Fedora/RHEL"))
    write_release_metadata(docs, provenance, "rpm", upstream, build, arch, destination)
    normalize_tree(root, {destination / name for name in BINARIES})


def deb_dependencies(root, work):
    debian = work / "debian"
    debian.mkdir(parents=True)
    (debian / "control").write_text(
        "Source: axo\nSection: utils\nPriority: optional\n"
        f"Maintainer: {MAINTAINER}\n\n"
        "Package: axo\nArchitecture: any\nDescription: Axo host\n")
    result = run("dpkg-shlibdeps", "-O",
                 *("-e" + str(root / "usr/lib/axo" / name) for name in BINARIES), cwd=work)
    shlibs = next(line.removeprefix("shlibs:Depends=") for line in result.splitlines()
                  if line.startswith("shlibs:Depends="))
    packages = [entry.strip() for entry in shlibs.split(",") if entry.strip()]
    if not any(entry.split()[0] == "ca-certificates" for entry in packages):
        packages.append("ca-certificates")
    return ", ".join(packages)


def write_deb_control(root, upstream, build, arch, dependencies):
    control = root / "DEBIAN"
    control.mkdir()
    (control / "control").write_text(
        "Package: axo\n"
        f"Version: {upstream}-{build}\n"
        "Section: utils\n"
        "Priority: optional\n"
        f"Architecture: {arch['deb']}\n"
        f"Maintainer: {MAINTAINER}\n"
        f"Homepage: {HOMEPAGE}\n"
        f"Depends: {dependencies}\n"
        "Description: Axo personal host daemon and CLI\n"
        " Headless user-session host with an opt-in systemd user unit.\n")


def rpm_files(root):
    owned_dirs = {"usr/libexec/axo", "usr/libexec/axo/AxoPi", "usr/share/doc/axo"}
    entries = []
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if path.is_symlink():
            entries.append("/" + rel)
        elif path.is_dir():
            if rel in owned_dirs:
                entries.append("/" + rel)
        else:
            entries.append("/" + rel)
    return entries


def rpm_spec(upstream, build, arch, files):
    file_lines = "\n".join(files)
    return f"""%global debug_package %{{nil}}
%define __os_install_post %{{nil}}
%define _buildhost localhost

Name: axo
Version: {upstream}
Release: {build}
Summary: Axo personal host daemon and CLI
License: Proprietary
URL: {HOMEPAGE}
Vendor: Axo
Packager: {MAINTAINER}
BuildArch: {arch['rpm']}
Requires: ca-certificates

%description
Headless Axo host daemon and CLI with an opt-in systemd user unit.

%prep

%install
rm -rf %{{buildroot}}
mkdir -p %{{buildroot}}
cp -a %{{_sourcedir}}/stage/. %{{buildroot}}/

%files
%defattr(-,root,root,-)
{file_lines}
"""


def build_deb_package(runtime, work, output_dir, upstream, build, provenance, arch, candidate):
    root = work / "deb-root"
    assemble_deb_tree(runtime, root, upstream, build, provenance, arch)
    dependencies = deb_dependencies(root, work / "deb-deps")
    write_deb_control(root, upstream, build, arch, dependencies)
    filename = package_filename("deb", upstream, build, arch, candidate)
    output = output_dir / filename
    if output.exists():
        raise ValueError(f"refusing to overwrite existing package: {output}")
    descriptor, temporary = tempfile.mkstemp(prefix=".axo-deb-", suffix=".deb", dir=output_dir)
    os.close(descriptor)
    staged = Path(temporary)
    env = dict(os.environ, SOURCE_DATE_EPOCH="0")
    try:
        subprocess.run(["dpkg-deb", "--root-owner-group", "--threads-max=2", "-Zxz", "-z3",
                        "--build", str(root), str(staged)],
                       env=env, check=True, timeout=300)
        staged.chmod(0o644)
        os.link(staged, output)
    finally:
        staged.unlink(missing_ok=True)
    return output, {"dependencies": dependencies, "rpm_version": None, "rpm_release": None}


def build_rpm_package(runtime, work, output_dir, upstream, build, provenance, arch, candidate):
    if shutil.which("rpmbuild") is None:
        raise RuntimeError("rpmbuild is required for --format rpm "
                           "(Fedora: dnf install rpm-build; Debian/Ubuntu: build in a Fedora container)")
    root = work / "rpm-root"
    assemble_rpm_tree(runtime, root, upstream, build, provenance, arch)
    files = rpm_files(root)
    top = work / "rpmbuild"
    sources = top / "SOURCES"
    sources.mkdir(parents=True)
    shutil.copytree(root, sources / "stage", symlinks=True)
    spec = top / "axo.spec"
    spec.write_text(rpm_spec(upstream, build, arch, files))
    env = dict(os.environ, SOURCE_DATE_EPOCH="0")
    run("rpmbuild", "-bb",
        "--define", f"_topdir {top}",
        "--define", f"_sourcedir {sources}",
        "--define", "_buildhost localhost",
        str(spec), env=env, timeout=600)
    built = sorted((top / "RPMS").rglob("*.rpm"))
    if len(built) != 1:
        raise RuntimeError(f"rpmbuild produced {len(built)} packages, expected 1")
    filename = package_filename("rpm", upstream, build, arch, candidate)
    output = output_dir / filename
    if output.exists():
        raise ValueError(f"refusing to overwrite existing package: {output}")
    descriptor, temporary = tempfile.mkstemp(prefix=".axo-rpm-", suffix=".rpm", dir=output_dir)
    os.close(descriptor)
    staged = Path(temporary)
    try:
        shutil.copyfile(built[0], staged)
        staged.chmod(0o644)
        os.link(staged, output)
    finally:
        staged.unlink(missing_ok=True)
    requires = None
    if shutil.which("rpm"):
        requires = [line for line in run("rpm", "-qp", "--requires", str(output)).splitlines() if line]
    return output, {"dependencies": None, "requires": requires,
                    "rpm_version": upstream, "rpm_release": str(build)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--format", choices=("deb", "rpm", "all"), default="all")
    parser.add_argument("--candidate", action="store_true",
                        help="non-publishable local artifact; never bypasses retention checks")
    args = parser.parse_args()
    if platform.system() != "Linux":
        parser.error("native Linux builder required")
    source = args.source.resolve(strict=True)
    provenance = legacy.source_provenance(source, args.candidate)
    upstream, build = package_identity(json.loads((source / "config.json").read_text()))
    formats = ("deb", "rpm") if args.format == "all" else (args.format,)
    with tempfile.TemporaryDirectory(prefix="axo-packages-") as temporary:
        work = Path(temporary)
        runtime = work / "runtime"
        runtime.mkdir()
        legacy.unpack_runtime(args.runtime.resolve(strict=True), runtime)
        if (runtime / "axo").exists() and digest(runtime / "axo") != digest(args.cli):
            raise ValueError("archive and supplied CLI differ")
        shutil.copy2(args.cli, runtime / "axo")
        (runtime / "axo").chmod(0o755)
        if run(str(runtime / "axod"), "--version") != f"axod {upstream} (build {build})":
            raise ValueError("daemon does not match package config")
        if run(str(runtime / "axo"), "--version") != f"axo {upstream}":
            raise ValueError("CLI does not match package config")
        arch = runtime_arch(runtime)
        args.output.mkdir(parents=True, exist_ok=True)
        environment = {
            "kernel": platform.release(), "python": platform.python_version(),
            "machine": platform.machine(),
            "distribution": platform.freedesktop_os_release().get("PRETTY_NAME"),
            "libc": platform.libc_ver(),
        }
        for fmt in formats:
            if fmt == "deb":
                if shutil.which("dpkg-deb") is None or shutil.which("dpkg-shlibdeps") is None:
                    raise RuntimeError("dpkg-deb and dpkg-shlibdeps are required for --format deb")
                output, extra = build_deb_package(
                    runtime, work, args.output, upstream, build, provenance, arch, args.candidate)
            else:
                output, extra = build_rpm_package(
                    runtime, work, args.output, upstream, build, provenance, arch, args.candidate)
            result = {
                **provenance,
                "package_format": fmt,
                "package_version": f"{upstream}-{build}",
                "upstream_version": upstream,
                "build": build,
                "architecture": arch[fmt],
                "artifact": str(output.resolve()),
                "sha256": digest(output),
                "size": output.stat().st_size,
                **extra,
                "environment": environment,
                "packager_sha256": digest(Path(__file__)),
                "legacy_packager_sha256": digest(LINUX / "build_deb.py"),
                "runtime_archive_sha256": digest(args.runtime),
            }
            output.with_suffix(output.suffix + ".json").write_text(json.dumps(result, indent=2) + "\n")
            output.with_suffix(output.suffix + ".sha256").write_text(f"{result['sha256']}  {output.name}\n")
            print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
