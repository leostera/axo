#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_packages


class PackageAssembly(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="axo-packages-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.payload = self.root / "payload"
        self.payload.mkdir()
        for name in build_packages.BINARIES:
            (self.payload / name).write_bytes(b"owned executable fixture")
        (self.payload / "AxoPi").mkdir()
        (self.payload / "AxoPi/index.js").write_text("// owned fixture\n")
        self.arch = build_packages.ARCHES["x86_64"]

    def test_deb_tree_control_unit_and_metadata(self):
        package = self.root / "deb"
        build_packages.assemble_deb_tree(
            self.payload, package, "0.133.0", 145, {"release_eligible": False}, self.arch)
        build_packages.write_deb_control(package, "0.133.0", 145, self.arch, "libc6, ca-certificates")
        self.assertEqual({path.name for path in (package / "DEBIAN").iterdir()}, {"control"})
        control = (package / "DEBIAN/control").read_text()
        self.assertIn("Version: 0.133.0-145", control)
        self.assertIn("Architecture: amd64", control)
        self.assertIn("Depends: libc6, ca-certificates", control)
        self.assertEqual((package / "usr/bin/axo").readlink(), Path("../lib/axo/axo"))
        self.assertEqual((package / "usr/bin/axod").readlink(), Path("../lib/axo/axod"))
        self.assertEqual((package / "usr/lib/axo/axod").stat().st_mode & 0o777, 0o755)
        self.assertEqual((package / "usr/lib/axo/AxoPi/index.js").stat().st_mode & 0o777, 0o644)
        unit = (package / "usr/lib/systemd/user/axod.service").read_text()
        self.assertIn("# Managed by Axo packaging", unit)
        self.assertIn("ExecStart=/usr/lib/axo/axod --server-dir %h/.axo/server", unit)
        self.assertIn("--host-credentials files", unit)
        self.assertIn("Environment=\"PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/lib/axo\"", unit)
        self.assertNotIn("User=root", unit)
        self.assertFalse((package / "etc/systemd/system").exists())
        self.assertFalse((package / "home").exists())
        metadata = json.loads((package / "usr/share/doc/axo/release.json").read_text())
        self.assertEqual(metadata["package_format"], "deb")
        self.assertEqual(metadata["package_version"], "0.133.0-145")
        self.assertEqual(metadata["architecture"], "amd64")
        self.assertEqual(set(metadata["binary_sha256"]), set(build_packages.BINARIES))
        self.assertFalse(any((package / "DEBIAN").glob("pre*")))
        self.assertFalse(any((package / "DEBIAN").glob("post*")))

    def test_rpm_tree_spec_and_files(self):
        package = self.root / "rpm"
        build_packages.assemble_rpm_tree(
            self.payload, package, "0.133.0", 145, {"release_eligible": False}, self.arch)
        self.assertEqual((package / "usr/bin/axo").readlink(), Path("../libexec/axo/axo"))
        self.assertEqual((package / "usr/bin/axod").readlink(), Path("../libexec/axo/axod"))
        unit = (package / "usr/lib/systemd/user/axod.service").read_text()
        self.assertIn("ExecStart=/usr/libexec/axo/axod --server-dir %h/.axo/server", unit)
        files = build_packages.rpm_files(package)
        spec = build_packages.rpm_spec("0.133.0", 145, self.arch, files)
        self.assertIn("Name: axo\nVersion: 0.133.0\nRelease: 145\n", spec)
        self.assertIn("BuildArch: x86_64", spec)
        self.assertIn("Requires: ca-certificates", spec)
        self.assertIn("%global debug_package %{nil}", spec)
        self.assertIn("%define __os_install_post %{nil}", spec)
        for forbidden in ("%pre", "%post", "%preun", "%postun"):
            self.assertNotIn("\n" + forbidden + "\n", spec)
        for required in ("/usr/libexec/axo", "/usr/libexec/axo/AxoPi",
                         "/usr/libexec/axo/axod", "/usr/libexec/axo/AxoPi/index.js",
                         "/usr/bin/axo", "/usr/bin/axod",
                         "/usr/lib/systemd/user/axod.service",
                         "/usr/share/doc/axo/README.md", "/usr/share/doc/axo/release.json"):
            self.assertIn(required, files)
        for rel in files:
            self.assertIn(rel, spec)
        for system_dir in ("/usr", "/usr/bin", "/usr/libexec", "/usr/lib/systemd/user"):
            self.assertNotIn("\n" + system_dir + "\n", spec)

    def test_identity_and_names(self):
        self.assertEqual(build_packages.package_identity({"version": "0.133", "builds": {"axod": 145}}),
                         ("0.133.0", 145))
        for config in ({"version": "0.133.0", "builds": {"axod": 1}},
                       {"version": "0.133", "builds": {"axod": 0}},
                       {"version": "0.133", "builds": {"axod": "1"}}):
            with self.assertRaises(ValueError):
                build_packages.package_identity(config)
        self.assertEqual(build_packages.package_filename("deb", "0.133.0", 145, self.arch, False),
                         "axo_0.133.0-145_amd64.deb")
        self.assertEqual(build_packages.package_filename("deb", "0.133.0", 145, self.arch, True),
                         "axo_0.133.0-145_amd64.candidate.deb")
        self.assertEqual(build_packages.package_filename("rpm", "0.133.0", 145, self.arch, False),
                         "axo-0.133.0-145.x86_64.rpm")
        self.assertEqual(build_packages.package_filename("rpm", "0.133.0", 145, self.arch, True),
                         "axo-0.133.0-145.x86_64.candidate.rpm")

    def test_elf_arch_rejects_wrong_or_unsupported_binaries(self):
        good = self.root / "good"
        header = bytearray(20)
        header[:6] = b"\x7fELF\x02\x01"
        header[18:20] = (62).to_bytes(2, "little")
        good.write_bytes(header)
        self.assertEqual(build_packages.elf_arch(good), "x86_64")
        header[18:20] = (183).to_bytes(2, "little")
        good.write_bytes(header)
        self.assertEqual(build_packages.elf_arch(good), "aarch64")
        header[18:20] = (3).to_bytes(2, "little")
        good.write_bytes(header)
        with self.assertRaises(ValueError):
            build_packages.elf_arch(good)
        good.write_bytes(b"not an elf")
        with self.assertRaises(ValueError):
            build_packages.elf_arch(good)

    def test_umask_is_normalized(self):
        package = self.root / "umask-deb"
        previous = os.umask(0o077)
        try:
            build_packages.assemble_deb_tree(
                self.payload, package, "0.133.0", 145, {"release_eligible": False}, self.arch)
        finally:
            os.umask(previous)
        self.assertEqual((package / "usr/lib/axo/axod").stat().st_mode & 0o777, 0o755)
        self.assertEqual((package / "usr/lib/axo/AxoPi/index.js").stat().st_mode & 0o777, 0o644)
        self.assertEqual((package / "usr/lib/systemd/user").stat().st_mode & 0o777, 0o755)


if __name__ == "__main__":
    unittest.main()
