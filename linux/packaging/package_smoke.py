#!/usr/bin/env python3
"""Real apt/dnf install, upgrade and remove smoke for a built Axo Linux package.

Run inside a disposable target container as root with the repository mounted:
  python3 linux/packaging/package_smoke.py --manager apt \
    --package /work/axo_0.133.0-145_amd64.candidate.deb \
    --old-runtime /work/old-runtime --pi-fixture crates/axod/testdata/pi-fixture.sh \
    --output /work/deb-real-smoke.json

The script builds a fixture package from the older real runtime, installs it,
seeds private daemon state, upgrades to the supplied package, verifies state and
binary hashes, runs the bundled runtime smoke, then removes the package and
checks that user state survived. It never uses a real account or host state.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(REPO / "linux"))
import build_packages as bp  # noqa: E402
from smoke import rpc, wait_for  # noqa: E402


def run(*args, **kwargs):
    timeout = kwargs.pop("timeout", 600)
    result = subprocess.run(args, text=True, capture_output=True, timeout=timeout, **kwargs)
    if result.returncode:
        raise RuntimeError(f"{args[0]} failed ({result.returncode}): {result.stderr.strip()}\n{result.stdout.strip()}")
    return result.stdout.strip()


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def build_old_package(manager, old_runtime, work):
    payload = work / "old-payload"
    shutil.copytree(old_runtime, payload)
    for item in list(payload.iterdir()):
        if item.name not in {"axo", "axod", "axo-askpass", "AxoPi"}:
            shutil.rmtree(item) if item.is_dir() else item.unlink()
    for item in list((payload / "AxoPi").iterdir()):
        if item.suffix not in {".js", ".mjs", ".json"}:
            item.unlink()
    arch = bp.ARCHES["x86_64"]
    provenance = {"test_fixture": True, "release_eligible": False}
    if manager == "apt":
        root = work / "old-deb-root"
        bp.assemble_deb_tree(payload, root, "0.132.0", 144, provenance, arch)
        dependencies = bp.deb_dependencies(root, work / "old-deb-deps")
        bp.write_deb_control(root, "0.132.0", 144, arch, dependencies)
        output = work / "axo_0.132.0-144_amd64.deb"
        subprocess.run(["dpkg-deb", "--root-owner-group", "--build", str(root), str(output)],
                       check=True, stdout=subprocess.DEVNULL)
        return output
    root = work / "old-rpm-root"
    bp.assemble_rpm_tree(payload, root, "0.132.0", 144, provenance, arch)
    files = bp.rpm_files(root)
    top = work / "old-rpmbuild"
    (top / "SOURCES").mkdir(parents=True)
    shutil.copytree(root, top / "SOURCES/stage", symlinks=True)
    spec = top / "axo.spec"
    spec.write_text(bp.rpm_spec("0.132.0", 144, arch, files))
    run("rpmbuild", "-bb", "--define", f"_topdir {top}", "--define", f"_sourcedir {top}/SOURCES",
        "--define", "_buildhost localhost", str(spec))
    built = sorted((top / "RPMS").rglob("*.rpm"))
    if len(built) != 1:
        raise RuntimeError("fixture rpmbuild did not produce one package")
    output = work / "axo-0.132.0-144.x86_64.rpm"
    shutil.copyfile(built[0], output)
    return output


def host_context(axod, fixture, work, home):
    environment = {key: os.environ[key] for key in ("PATH", "LANG", "LC_ALL", "LD_LIBRARY_PATH")
                   if key in os.environ}
    environment.update(HOME=str(home), AXO_PI_EXECUTABLE=str(fixture))
    for key, sub in (("XDG_RUNTIME_DIR", "run"), ("XDG_CONFIG_HOME", "config"),
                     ("XDG_STATE_HOME", "state"), ("XDG_DATA_HOME", "data"), ("XDG_CACHE_HOME", "cache")):
        directory = home / sub
        directory.mkdir(mode=0o700, exist_ok=True)
        environment[key] = str(directory)
    socket = home / ".axo/server/axod.sock"
    log = (work / f"{home.name}.log").open("a+")
    daemon = subprocess.Popen([
        str(axod), "--server-dir", str(home / ".axo/server"), "--socket", str(socket),
        "--relay-url", "http://127.0.0.1:9", "--host-credentials", "files",
    ], env=environment, stdin=subprocess.DEVNULL, stdout=log, stderr=log)

    def ready():
        try:
            health = rpc(socket, "axo.daemon.health", {})
            return health if health["ready"] else None
        except (OSError, RuntimeError):
            return None

    try:
        health = wait_for("installed daemon readiness", ready, daemon, timeout=25)
        yield environment, socket, health
    finally:
        if daemon.poll() is None:
            daemon.send_signal(signal.SIGTERM)
            status = daemon.wait(timeout=15)
            if status != 0:
                raise RuntimeError(f"installed daemon did not stop cleanly ({status})")
        log.close()


def identity(home):
    with sqlite3.connect(f"file:{home / '.axo/server/axo.db'}?mode=ro", uri=True) as database:
        return database.execute("SELECT value FROM daemon_metadata WHERE key='host_id'").fetchone()[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manager", choices=("apt", "dnf"), required=True)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--old-runtime", type=Path, required=True)
    parser.add_argument("--pi-fixture", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if platform.system() != "Linux" or os.geteuid() != 0:
        parser.error("run as root on Linux inside a disposable target container")
    package = args.package.resolve(strict=True)
    fixture = args.pi_fixture.resolve(strict=True)
    old_runtime = args.old_runtime.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="axo-package-smoke-") as temporary:
        work = Path(temporary)
        old = build_old_package(args.manager, old_runtime, work)
        if args.manager == "apt":
            run("apt-get", "update", "-qq")
            env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
            run("apt-get", "install", "-y", "-qq", "--no-install-recommends", str(old), env=env)
            runtime = Path("/usr/lib/axo")
            unit = Path("/usr/lib/systemd/user/axod.service")
            control = work / "control"
            subprocess.run(["dpkg-deb", "--control", str(package), str(control)], check=True)
            if {path.name for path in control.iterdir()} != {"control"}:
                raise RuntimeError("unexpected deb control files")
            install_new = lambda: run("apt-get", "install", "-y", "-qq", "--no-install-recommends", str(package), env=env)
            remove = lambda: run("apt-get", "remove", "-y", "-qq", "axo", env=env)
        else:
            run("dnf", "install", "-y", "-q", str(old))
            runtime = Path("/usr/libexec/axo")
            unit = Path("/usr/lib/systemd/user/axod.service")
            if run("rpm", "-qp", "--scripts", str(package)):
                raise RuntimeError("rpm package contains maintainer scripts")
            install_new = lambda: run("dnf", "upgrade", "-y", "-q", str(package))
            remove = lambda: run("dnf", "remove", "-y", "-q", "axo")
        if run(str(runtime / "axod"), "--version") != "axod 0.132.0 (build 144)":
            raise RuntimeError("old fixture daemon version mismatch")
        if run(str(runtime / "axo"), "--version") != "axo 0.132.0":
            raise RuntimeError("old fixture CLI version mismatch")
        home = work / "home"
        home.mkdir()
        sentinel = home / ".axo/install-preservation-sentinel"
        sentinel.parent.mkdir(parents=True)
        sentinel.write_text("owned disposable state\n")
        generator = host_context(runtime / "axod", fixture, work, home)
        environment, socket, old_health = next(generator)
        try:
            rpc(socket, "axo.config.set", {"key": "shell.command", "value": "/bin/sh -l"})
            session = rpc(socket, "axo.session.create", {"folder": str(home)})
            rpc(socket, "axo.session.rename", {"sessionId": session["id"], "name": "Owned native update"})
            before = {"host_id": identity(home), "session_id": session["id"],
                      "pane_ids": sorted(pane["id"] for pane in session["shells"])}
        finally:
            try:
                next(generator)
            except StopIteration:
                pass
        install_new()
        if run(str(runtime / "axod"), "--version") != "axod 0.133.0 (build 145)":
            raise RuntimeError("upgraded daemon version mismatch")
        if run(str(runtime / "axo"), "--version") != "axo 0.133.0":
            raise RuntimeError("upgraded CLI version mismatch")
        if not Path("/usr/bin/axo").is_symlink() or os.readlink("/usr/bin/axo") not in (
                "../lib/axo/axo", "../libexec/axo/axo"):
            raise RuntimeError("CLI symlink missing or unexpected")
        if not unit.is_file() or "--server-dir %h/.axo/server" not in unit.read_text():
            raise RuntimeError("systemd user unit missing or unexpected")
        metadata = json.loads(Path("/usr/share/doc/axo/release.json").read_text())
        if metadata["package_version"] != "0.133.0-145":
            raise RuntimeError("release metadata version mismatch")
        for name, expected in metadata["binary_sha256"].items():
            if digest(runtime / name) != expected:
                raise RuntimeError(f"packaged {name} bytes differ from release metadata")
        generator = host_context(runtime / "axod", fixture, work, home)
        environment, socket, new_health = next(generator)
        try:
            if identity(home) != before["host_id"]:
                raise RuntimeError("host identity changed across upgrade")
            session = next(row for row in rpc(socket, "axo.session.catalog", {})["sessions"]
                           if row["id"] == before["session_id"])
            if session["manualName"] != "Owned native update":
                raise RuntimeError("session name changed across upgrade")
            if sorted(pane["id"] for pane in session["shells"]) != before["pane_ids"]:
                raise RuntimeError("pane IDs changed across upgrade")
            if rpc(socket, "axo.config.get", {"key": "shell.command"})["value"] != "/bin/sh -l":
                raise RuntimeError("setting changed across upgrade")
            if sentinel.read_text() != "owned disposable state\n":
                raise RuntimeError("user-state sentinel changed across upgrade")
            cli = subprocess.check_output([
                str(runtime / "axo"), "--socket", str(socket), "--json", "daemon", "status",
            ], text=True, env=environment, timeout=10)
            if json.loads(cli) != new_health:
                raise RuntimeError("CLI daemon status mismatch")
        finally:
            try:
                next(generator)
            except StopIteration:
                pass
        smoke = json.loads(run("python3", str(REPO / "linux/smoke.py"), "--bundled-resources",
                               str(runtime / "axod"), timeout=120))
        remove()
        if (runtime / "axod").exists() or Path("/usr/bin/axo").exists() or unit.exists():
            raise RuntimeError("package removal left program files behind")
        if Path("/usr/share/doc/axo").exists():
            raise RuntimeError("package removal left docs behind")
        if sentinel.read_text() != "owned disposable state\n":
            raise RuntimeError("user state did not survive package removal")
        result = {
            "status": "passed", "manager": args.manager, "package": str(package),
            "sha256": digest(package),
            "environment": {"distribution": platform.freedesktop_os_release().get("PRETTY_NAME"),
                            "kernel": platform.release()},
            "checks": ["old fixture install", "old daemon seed", "upgrade to new package",
                       "version change", "installed binary hashes match release.json",
                       "CLI/daemon readiness", "host identity", "session and pane IDs",
                       "settings", "user-state sentinel", "bundled runtime smoke",
                       "no maintainer scripts", "remove deletes programs", "state preserved after remove"],
            "from": old_health, "to": new_health, "smoke": smoke,
        }
        args.output.write_text(json.dumps(result, indent=2) + "\n")
        print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
