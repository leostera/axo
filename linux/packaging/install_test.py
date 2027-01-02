#!/usr/bin/env python3
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest

INSTALL = Path(__file__).resolve().with_name("install.sh")


def fake_axo(version, build):
    return f"""#!/bin/sh
if [ -n "${{AXO_TEST_AXO_LOG:-}}" ]; then printf '%s\\n' "$*" >> "$AXO_TEST_AXO_LOG"; fi
if [ "${{AXO_TEST_DAEMON_DOWN:-0}}" = 1 ]; then
  case " $* " in *" daemon status "*) exit 3 ;; esac
fi
case " $* " in
  *" --version "*) echo "axo {version}.0"; exit 0 ;;
  *" daemon status "*) printf '%s\\n' '{{"version":"{version}.0","buildNumber":{build},"status":"running","ready":true}}'; exit 0 ;;
  *" relay link "*) printf '%s\\n' '{{"linked":true}}'; exit 0 ;;
  *" relay unlink "*) printf '%s\\n' '{{"unlinked":true}}'; exit 0 ;;
esac
exit 0
"""


def fake_axod(version, build):
    return f"""#!/bin/sh
if [ "$1" = "--version" ]; then echo "axod {version}.0 (build {build})"; exit 0; fi
exit 0
"""


def runtime_archive(version, build, extra=None):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        directory = tarfile.TarInfo("AxoPi/")
        directory.type = tarfile.DIRTYPE
        directory.mode = 0o755
        archive.addfile(directory)
        for name, data, mode in (
            ("axo", fake_axo(version, build).encode(), 0o755),
            ("axod", fake_axod(version, build).encode(), 0o755),
            ("axo-askpass", b"#!/bin/sh\nexit 0\n", 0o755),
            ("AxoPi/index.js", b"// owned fixture\n", 0o644),
        ):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = mode
            archive.addfile(info, io.BytesIO(data))
        for member, data in (extra or []):
            archive.addfile(member, io.BytesIO(data))
    return buffer.getvalue()


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


@unittest.skipUnless(platform.system() == "Linux", "Linux installer tests run on Linux")
class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="axo-installer-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.prefix = self.root / "prefix with space"
        self.fakebin = self.root / "fakebin"
        self.fakebin.mkdir()
        self.tmpdir = self.root / "tmp"
        self.tmpdir.mkdir()
        self.served = self.root / "served"
        (self.served / "cdn").mkdir(parents=True)
        self.axo_log = self.root / "axo.log"
        self.systemctl_log = self.root / "systemctl.log"
        systemctl = self.fakebin / "systemctl"
        systemctl.write_text("""#!/bin/sh
printf '%s\\n' "$*" >> "$AXO_TEST_SYSTEMCTL_LOG"
case " $* " in
  *" show-environment "*) exit 0 ;;
  *" is-active "*) echo active; exit 0 ;;
  *" restart "*) if [ "${AXO_TEST_RESTART_FAIL:-0}" = 1 ]; then exit 1; fi ;;
esac
exit 0
""")
        systemctl.chmod(0o755)
        self.server = None
        self.thread = None

    def tearDown(self):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
        if self.thread is not None:
            self.thread.join(timeout=5)

    def start_server(self):
        if self.server is not None:
            return
        handler = lambda *args, **kwargs: QuietHandler(*args, directory=str(self.served), **kwargs)
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def serve(self, version="0.133", build=145, axod_build=None, commit="abcdefabcdefabcdefabcdefabcdefabcdefabcd",
              archive=None, extra=None, integrity_override=None):
        self.start_server()
        axod_build = build if axod_build is None else axod_build
        archive = runtime_archive(version, axod_build, extra) if archive is None else archive
        target = "x86_64-unknown-linux-gnu"
        filename = f"axo-{version}-{commit[:12]}-{target}.tar.gz"
        (self.served / "cdn" / filename).write_bytes(archive)
        integrity = integrity_override or {
            "sha256": hashlib.sha256(archive).hexdigest(),
            "size": len(archive),
        }
        latest = {
            "version": version,
            "build": build,
            "axodBuild": axod_build,
            "commit": commit,
            "artifacts": {target: filename},
            "integrity": {target: integrity},
        }
        (self.served / "cdn" / "latest.json").write_text(json.dumps(latest, separators=(",", ":")) + "\n")
        return filename

    def env(self, extra=None):
        env = {
            "HOME": str(self.home),
            "XDG_CONFIG_HOME": str(self.home / ".config"),
            "TMPDIR": str(self.tmpdir),
            "PATH": f"{self.fakebin}:/usr/bin:/bin",
            "AXO_ORIGIN": f"http://127.0.0.1:{self.server.server_address[1]}" if self.server else "http://127.0.0.1:9",
            "AXO_TEST_AXO_LOG": str(self.axo_log),
            "AXO_TEST_SYSTEMCTL_LOG": str(self.systemctl_log),
        }
        if extra:
            env.update(extra)
        return env

    def run_installer(self, *args, env_extra=None):
        return subprocess.run(["sh", str(INSTALL), *args], env=self.env(env_extra),
                              text=True, capture_output=True, timeout=60)

    def log_text(self, path):
        return path.read_text() if path.exists() else ""

    def test_fresh_install_version_reinstall_and_uninstall(self):
        sentinel = self.home / ".axo" / "sentinel"
        sentinel.parent.mkdir(parents=True)
        sentinel.write_text("keep\n")
        legacy = self.home / ".local/lib/axo-linux-runtimes/old/axo"
        legacy.parent.mkdir(parents=True)
        legacy.write_text("old\n")
        self.serve()
        result = self.run_installer("--prefix", str(self.prefix), "--no-start")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.log_text(self.systemctl_log), "", "--no-start must not call systemctl")
        runtime_root = self.prefix / "lib/axo"
        self.assertTrue((runtime_root / "current").is_symlink())
        self.assertEqual(os.readlink(runtime_root / "current"), "0.133.0-145-abcdefabcdef")
        installed = runtime_root / "current"
        self.assertTrue((installed / "axod").is_file())
        self.assertTrue((installed / "AxoPi/index.js").is_file())
        self.assertEqual((runtime_root / "0.133.0-145-abcdefabcdef").stat().st_mode & 0o777, 0o755)
        self.assertEqual((runtime_root / "0.133.0-145-abcdefabcdef/AxoPi").stat().st_mode & 0o777, 0o755)
        self.assertEqual(os.readlink(self.prefix / "bin/axo"), str(runtime_root / "current/axo"))
        unit = self.home / ".config/systemd/user/axod.service"
        text = unit.read_text()
        self.assertIn("# Managed by Axo installer", text)
        self.assertIn("--server-dir %h/.axo/server", text)
        self.assertIn("--socket %h/.axo/server/axod.sock", text)
        self.assertIn("--host-credentials files", text)
        self.assertIn(f'ExecStart="{runtime_root}/current/axod"', text)
        self.assertIn(f"PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin:{runtime_root}/current", text)
        self.assertNotIn("User=root", text)
        self.assertEqual(sentinel.read_text(), "keep\n")
        self.assertTrue(legacy.exists())

        version = self.run_installer("--version", "--prefix", str(self.prefix))
        self.assertEqual(version.returncode, 0, version.stderr)
        self.assertIn("axo 0.133.0", version.stdout)
        self.assertIn("runtime 0.133.0-145-abcdefabcdef", version.stdout)

        again = self.run_installer("--prefix", str(self.prefix), "--no-start")
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(os.readlink(runtime_root / "current"), "0.133.0-145-abcdefabcdef")

        removed = self.run_installer("--uninstall", "--prefix", str(self.prefix))
        self.assertEqual(removed.returncode, 0, removed.stderr)
        self.assertFalse(runtime_root.exists())
        self.assertFalse((self.prefix / "bin/axo").exists())
        self.assertFalse(unit.exists())
        self.assertEqual(sentinel.read_text(), "keep\n")
        self.assertTrue(legacy.exists())
        self.assertIn("Preserved user state", removed.stdout)

    def test_sha_size_and_archive_members_are_checked_before_install(self):
        cases = []
        good = runtime_archive("0.133", 145)
        cases.append(("sha", good, {"sha256": "0" * 64, "size": len(good)}, "SHA-256"))
        cases.append(("size", good, {"sha256": hashlib.sha256(good).hexdigest(), "size": len(good) + 10}, "size"))
        for label, archive, integrity, expected in cases:
            with self.subTest(label=label):
                prefix = self.root / f"bad-{label}"
                self.serve(archive=archive, integrity_override=integrity)
                result = self.run_installer("--prefix", str(prefix), "--no-start")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stderr)
                self.assertFalse((prefix / "lib/axo").exists())
                self.assertFalse((prefix / "bin/axo").exists())
        extra_file = tarfile.TarInfo("evil")
        extra_file.size = 1
        extra_link = tarfile.TarInfo("AxoPi/link.js")
        extra_link.type = tarfile.SYMTYPE
        extra_link.linkname = "/etc/passwd"
        extra_parent = tarfile.TarInfo("../escape")
        extra_parent.size = 1
        for label, extra, expected in (
            ("extra", [(extra_file, b"x")], "unexpected archive member"),
            ("link", [(extra_link, b"")], "non-file archive member"),
            ("escape", [(extra_parent, b"x")], "unexpected archive member"),
        ):
            with self.subTest(label=label):
                prefix = self.root / f"archive-{label}"
                self.serve(extra=extra)
                result = self.run_installer("--prefix", str(prefix), "--no-start")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stderr)
                self.assertFalse((prefix / "lib/axo").exists())

    def test_unmanaged_conflicts_are_refused(self):
        self.serve()
        prefix = self.root / "conflict"
        (prefix / "bin").mkdir(parents=True)
        foreign = prefix / "bin/axo"
        foreign.write_text("mine\n")
        result = self.run_installer("--prefix", str(prefix), "--no-start")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("refusing to replace existing", result.stderr)
        self.assertEqual(foreign.read_text(), "mine\n")
        self.assertFalse((prefix / "lib/axo").exists())

        prefix = self.root / "conflict-unit"
        unit = self.home / ".config/systemd/user/axod.service"
        unit.parent.mkdir(parents=True)
        unit.write_text("[Service]\nExecStart=/usr/bin/other\n")
        result = self.run_installer("--prefix", str(prefix), "--no-start")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("refusing to replace existing systemd unit", result.stderr)
        self.assertEqual(unit.read_text(), "[Service]\nExecStart=/usr/bin/other\n")
        self.assertFalse((prefix / "lib/axo").exists())

        unit.unlink()
        prefix = self.root / "conflict-runtime"
        (prefix / "lib").mkdir(parents=True)
        (prefix / "lib/axo").symlink_to(self.root)
        result = self.run_installer("--prefix", str(prefix), "--no-start")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("symlinked runtime directory", result.stderr)

    def test_legacy_manual_install_migrates_and_uninstall_restores_it(self):
        legacy_dir = self.home / ".local/lib/axo-linux-runtimes/0.132.0-144-old"
        legacy_dir.mkdir(parents=True)
        legacy_axo = legacy_dir / "axo"
        legacy_axo.write_text("#!/bin/sh\n")
        legacy_axo.chmod(0o755)
        bin_dir = self.home / ".local/bin"
        bin_dir.mkdir(parents=True)
        (bin_dir / "axo").symlink_to(legacy_axo)
        unit = self.home / ".config/systemd/user/axod.service"
        unit.parent.mkdir(parents=True)
        old_unit = f"[Service]\nExecStart={legacy_dir}/axod\n"
        unit.write_text(old_unit)
        self.serve()
        result = self.run_installer("--no-start")
        self.assertEqual(result.returncode, 0, result.stderr)
        runtime_root = self.home / ".local/lib/axo"
        self.assertEqual(os.readlink(bin_dir / "axo"), str(runtime_root / "current/axo"))
        self.assertIn("# Managed by Axo installer", unit.read_text())
        self.assertEqual((unit.parent / "axod.service.pre-installer").read_text(), old_unit)
        self.assertTrue(legacy_dir.exists())

        removed = self.run_installer("--uninstall")
        self.assertEqual(removed.returncode, 0, removed.stderr)
        self.assertEqual(unit.read_text(), old_unit)
        self.assertFalse((unit.parent / "axod.service.pre-installer").exists())
        self.assertEqual(os.readlink(bin_dir / "axo"), str(legacy_axo))
        self.assertFalse(runtime_root.exists())
        self.assertTrue(legacy_dir.exists())

    def test_systemd_activation_upgrade_pair_unpair_uninstall(self):
        sentinel = self.home / ".axo/sentinel"
        sentinel.parent.mkdir(parents=True)
        sentinel.write_text("keep\n")
        self.serve()
        result = self.run_installer("--prefix", str(self.prefix))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("axod is running", result.stdout)
        log = self.log_text(self.systemctl_log)
        for expected in ("--user stop axod.service", "--user daemon-reload",
                         "--user enable axod.service", "--user restart axod.service"):
            self.assertIn(expected, log)
        runtime_root = self.prefix / "lib/axo"
        self.assertEqual(os.readlink(runtime_root / "current"), "0.133.0-145-abcdefabcdef")

        self.serve(version="0.134", build=146, commit="1234567890abcdef1234567890abcdef12345678")
        upgrade = self.run_installer("--prefix", str(self.prefix))
        self.assertEqual(upgrade.returncode, 0, upgrade.stderr)
        self.assertEqual(os.readlink(runtime_root / "current"), "0.134.0-146-1234567890ab", upgrade.stdout + upgrade.stderr)
        self.assertTrue((runtime_root / "0.133.0-145-abcdefabcdef").is_dir())
        self.assertGreaterEqual(self.log_text(self.systemctl_log).count("--user restart axod.service"), 2)

        paired = self.run_installer("--pair", "abcd-2345", "--prefix", str(self.prefix))
        self.assertEqual(paired.returncode, 0, paired.stderr)
        self.assertIn("relay link ABCD-2345", self.log_text(self.axo_log))
        self.assertNotIn("abcd-2345", self.log_text(self.axo_log))

        unpair = self.run_installer("--unpair", "--prefix", str(self.prefix))
        self.assertEqual(unpair.returncode, 0, unpair.stderr)
        axo_log = self.log_text(self.axo_log)
        self.assertIn("--yes", axo_log)
        self.assertIn("relay unlink", axo_log)

        down = self.run_installer("--unpair", "--prefix", str(self.prefix),
                                  env_extra={"AXO_TEST_DAEMON_DOWN": "1"})
        self.assertNotEqual(down.returncode, 0)
        self.assertIn("not running", down.stderr)

        invalid = self.run_installer("--pair", "ABCD-ILKO", "--prefix", str(self.prefix))
        self.assertNotEqual(invalid.returncode, 0)
        self.assertIn("pairing code", invalid.stderr)

        removed = self.run_installer("--uninstall", "--prefix", str(self.prefix))
        self.assertEqual(removed.returncode, 0, removed.stderr)
        self.assertIn("--user disable --now axod.service", self.log_text(self.systemctl_log))
        self.assertFalse(runtime_root.exists())
        self.assertFalse((self.prefix / "bin/axo").exists())
        self.assertFalse((self.home / ".config/systemd/user/axod.service").exists())
        self.assertEqual(sentinel.read_text(), "keep\n")


    def test_failed_service_start_rolls_back_previous_install(self):
        self.serve()
        result = self.run_installer("--prefix", str(self.prefix))
        self.assertEqual(result.returncode, 0, result.stderr)
        runtime_root = self.prefix / "lib/axo"
        self.assertEqual(os.readlink(runtime_root / "current"), "0.133.0-145-abcdefabcdef")
        unit = self.home / ".config/systemd/user/axod.service"
        old_unit = unit.read_text()
        self.serve(version="0.134", build=146, commit="1234567890abcdef1234567890abcdef12345678")
        failed = self.run_installer("--prefix", str(self.prefix),
                                    env_extra={"AXO_TEST_RESTART_FAIL": "1"})
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("could not start axod.service", failed.stderr)
        self.assertEqual(os.readlink(runtime_root / "current"), "0.133.0-145-abcdefabcdef")
        self.assertTrue((runtime_root / "0.133.0-145-abcdefabcdef").is_dir())
        self.assertFalse((runtime_root / "0.134.0-146-1234567890ab").exists())
        self.assertEqual(unit.read_text(), old_unit)
        self.assertEqual(self.log_text(self.axo_log).count("relay link"), 0)


    def test_plain_http_origin_is_refused_and_dollar_is_escaped(self):
        prefix = self.root / "dollar $prefix"
        self.serve()
        refused = self.run_installer("--prefix", str(prefix), "--no-start",
                                     env_extra={"AXO_ORIGIN": "http://example.test"})
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("https://", refused.stderr)
        self.assertFalse((prefix / "lib/axo").exists())
        result = self.run_installer("--prefix", str(prefix), "--no-start")
        self.assertEqual(result.returncode, 0, result.stderr)
        runtime_root = prefix / "lib/axo"
        unit = (self.home / ".config/systemd/user/axod.service").read_text()
        escaped = str(runtime_root).replace("$", "$$")
        self.assertIn(f'ExecStart="{escaped}/current/axod"', unit)
        self.assertIn(f"PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin:{runtime_root}/current", unit)

    def test_uninstall_refuses_foreign_runtime_and_keeps_unit_and_link(self):
        self.serve()
        prefix = self.root / "uninstall-conflict"
        result = self.run_installer("--prefix", str(prefix), "--no-start")
        self.assertEqual(result.returncode, 0, result.stderr)
        runtime_root = prefix / "lib/axo"
        shutil.rmtree(runtime_root)
        runtime_root.symlink_to(self.root)
        unit = self.home / ".config/systemd/user/axod.service"
        removed = self.run_installer("--uninstall", "--prefix", str(prefix))
        self.assertNotEqual(removed.returncode, 0)
        self.assertIn("symlinked runtime path", removed.stderr)
        self.assertTrue(unit.is_file())
        self.assertTrue((prefix / "bin/axo").is_symlink())


    def test_fresh_install_failure_stops_started_service_and_cleans_up(self):
        self.serve()
        prefix = self.root / "fresh-fail"
        prefix.mkdir()
        (prefix / "bin").write_text("not a directory\n")
        result = self.run_installer("--prefix", str(prefix))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("could not create", result.stderr)
        log = self.log_text(self.systemctl_log)
        self.assertIn("--user disable --now axod.service", log)
        self.assertFalse((prefix / "lib/axo").exists())
        self.assertFalse((self.home / ".config/systemd/user/axod.service").exists())
        self.assertEqual((prefix / "bin").read_text(), "not a directory\n")

    def test_syntax_and_help(self):
        check = subprocess.run(["sh", "-n", str(INSTALL)], capture_output=True, text=True)
        self.assertEqual(check.returncode, 0, check.stderr)
        help_result = self.run_installer("--help")
        self.assertEqual(help_result.returncode, 0)
        for option in ("--pair", "--unpair", "--uninstall", "--version", "--system", "--prefix"):
            self.assertIn(option, help_result.stdout)


if __name__ == "__main__":
    unittest.main()
