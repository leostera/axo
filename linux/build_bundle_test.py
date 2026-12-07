#!/usr/bin/env python3
"""Synthetic offline boundaries; never installs or reads the person's app/state/models."""
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import build_bundle as bundle


class BundleBoundary(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="axo-gtk-bundle-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.sequence = 0
        self.source = self.root / "source"
        self.source.mkdir()
        (self.source / "config.json").write_text(json.dumps({"version": "0.105", "builds": {"axod": 117}}))
        self.provenance = {"source_commit": "a" * 40, "integrated_main": "b" * 40,
                           "dirty": False, "release_eligible": False, "retention_commits": ["synthetic ancestor"]}

    def payload(self, accelerator="cpu"):
        files = {name: b"owned synthetic fixture" for name in bundle.REQUIRED}
        files["inference-capabilities.json"] = json.dumps({"name": "llama.cpp", "commit": "c" * 40,
            "compiledAccelerator": accelerator, "recognizedArchitectures": ["llama"]}).encode()
        if accelerator == "cuda":
            files["licenses/cuda/LICENSE"] = b"Owned synthetic toolkit license fixture"
        return files

    def archive(self, files=None, extra=None):
        self.sequence += 1
        path = self.root / f"input-{self.sequence}.tar.gz"
        with tarfile.open(path, "w:gz") as archive:
            for name, data in (self.payload() if files is None else files).items():
                member = tarfile.TarInfo(name)
                member.size = len(data)
                member.mode = 0o600
                archive.addfile(member, io.BytesIO(data))
            if extra is not None:
                archive.addfile(extra, io.BytesIO(b"x" * extra.size))
        return path

    def build(self, accelerator=bundle.Accelerator.CPU, archive=None):
        needed = ["libcuda.so.1"] if accelerator == bundle.Accelerator.CUDA else []
        with patch.object(bundle, "source_provenance", return_value=self.provenance), \
             patch.object(bundle, "elf_dependencies", return_value={"needed": needed, "runpath": []}), \
             patch.object(bundle, "check_versions"), \
             patch.object(bundle.platform, "freedesktop_os_release", return_value={"PRETTY_NAME": "Fixture OS"}):
            return bundle.build_bundle(self.source, archive or self.archive(self.payload(accelerator.value)),
                                       self.root / "output", accelerator, candidate=True)

    def test_full_gtk_manifest_modes_and_candidate_provenance(self):
        result = self.build()
        archive = Path(result["artifact"])
        self.assertTrue(archive.name.endswith("-cpu.candidate.tar.gz"))
        manifest = bundle.verify_bundle(archive, result["sha256"])
        self.assertEqual(set(manifest["files"]), bundle.REQUIRED)
        self.assertEqual(manifest["source_commit"], self.provenance["source_commit"])
        self.assertFalse(manifest["release_eligible"])
        self.assertFalse(manifest["integration"]["automaticActivation"])
        self.assertEqual(manifest["integration"]["desktopState"], "preserve")
        self.assertEqual(manifest["files"]["AxoDesktop"]["mode"], 0o755)
        self.assertEqual(manifest["files"]["share/axo.png"]["mode"], 0o644)
        self.assertEqual(manifest["files"]["launch-desktop"]["mode"], 0o755)
        self.assertEqual(json.loads(Path(str(archive) + ".manifest.json").read_text()), manifest)

    def test_schema_version_is_not_a_boolean_or_float(self):
        result = self.build()
        manifest = bundle.verify_bundle(Path(result["artifact"]), result["sha256"])
        for version in (True, 1.0, "1"):
            with self.subTest(version=version), self.assertRaises(ValueError):
                bundle.parsed_manifest({**manifest, "schemaVersion": version})

    def test_cuda_is_explicit_and_recorded_without_loading_a_model(self):
        result = self.build(bundle.Accelerator.CUDA)
        manifest = bundle.verify_bundle(Path(result["artifact"]), result["sha256"])
        self.assertEqual(manifest["compiledAccelerator"], "cuda")
        self.assertEqual(manifest["inference"]["compiledAccelerator"], "cuda")
        with self.assertRaises(ValueError):
            bundle.Accelerator("automatic")

    def test_archive_paths_links_duplicates_and_manifest_smuggling_fail_before_extraction(self):
        for name, kind in [("../escape", tarfile.REGTYPE), ("/absolute", tarfile.REGTYPE),
                           ("share/ghostty/../escape", tarfile.REGTYPE), ("axod", tarfile.REGTYPE),
                           ("manifest.json", tarfile.REGTYPE), ("lib/link.so", tarfile.SYMTYPE),
                           ("share/ghostty/link", tarfile.LNKTYPE), ("share/ghostty/pipe", tarfile.FIFOTYPE),
                           ("axo.db", tarfile.REGTYPE), ("./axo", tarfile.REGTYPE),
                           ("share//ghostty/wrong", tarfile.REGTYPE), ("share/ghostty", tarfile.REGTYPE),
                           ("licenses/ghostty/private.db", tarfile.REGTYPE)]:
            with self.subTest(name=name, kind=kind):
                member = tarfile.TarInfo(name)
                member.type = kind
                member.linkname = "/etc/passwd"
                destination = self.root / "rejected"
                with self.assertRaises(ValueError):
                    bundle.unpack_payload(self.archive(extra=member), destination)
                self.assertFalse(destination.exists())

    def test_missing_desktop_helper_or_ghostty_resources_never_becomes_a_headless_bundle(self):
        for omitted in bundle.REQUIRED:
            with self.subTest(omitted=omitted):
                files = self.payload()
                del files[omitted]
                with self.assertRaises(ValueError):
                    bundle.unpack_payload(self.archive(files), self.root / "incomplete")
        self.assertFalse((self.root / "incomplete").exists())

    def test_size_and_member_bounds_precede_extraction(self):
        archive = self.archive()
        for constant in ("MAX_BYTES", "MAX_MEMBERS"):
            with self.subTest(constant=constant), patch.object(bundle, constant, 1):
                with self.assertRaises(ValueError):
                    bundle.unpack_payload(archive, self.root / "too-large")
        self.assertFalse((self.root / "too-large").exists())

    def test_negative_sizes_and_unsafe_directory_modes_are_rejected(self):
        negative = tarfile.TarInfo("AxoDesktop")
        negative.size = -1
        with self.assertRaises(ValueError):
            bundle.members_of([negative], manifested=False)
        for mode in (0o777, 0o4755, 0o700):
            with self.subTest(mode=mode):
                directory = tarfile.TarInfo("share/ghostty")
                directory.type = tarfile.DIRTYPE
                directory.mode = mode
                with self.assertRaises(ValueError):
                    bundle.members_of([directory], manifested=True)
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE):
            directory = tarfile.TarInfo("share/ghostty")
            directory.type = kind
            with self.assertRaises(ValueError):
                bundle.members_of([directory], manifested=True)

    def test_notices_are_nonempty_and_source_project_license_is_preserved(self):
        files = self.payload()
        files["licenses/cua/LICENSE.md"] = b""
        with self.assertRaises(ValueError):
            bundle.unpack_payload(self.archive(files), self.root / "empty-notice")
        (self.source / "LICENSE").write_text("Owned synthetic project license fixture")
        result = self.build()
        manifest = bundle.verify_bundle(Path(result["artifact"]), result["sha256"])
        self.assertEqual(manifest["project_license_files"], ["licenses/project/LICENSE"])
        self.assertIn("licenses/project/LICENSE", manifest["files"])

    def test_elf_and_metadata_cannot_silently_substitute_cpu_or_cuda(self):
        payload = self.root / "payload"
        bundle.unpack_payload(self.archive(), payload)
        for accelerator, needed in [(bundle.Accelerator.CUDA, []), (bundle.Accelerator.CPU, ["libcuda.so.1"])]:
            with self.subTest(accelerator=accelerator), self.assertRaises(ValueError):
                bundle.inference_capability(payload, accelerator, {"axod-infer": {"needed": needed}})
        with self.assertRaises(ValueError):
            self.build(bundle.Accelerator.CUDA, self.archive(self.payload("cpu")))

    def test_version_checks_are_required(self):
        identity = bundle.Identity("0.105.0", 117, "a" * 40, bundle.Accelerator.CPU)
        with patch.object(bundle, "run", return_value="wrong binary"), self.assertRaises(ValueError):
            bundle.check_versions(self.root, identity)
        with patch.object(bundle, "run", side_effect=["axod 0.105.0 (build 117)", "axo 0.105.0"]):
            bundle.check_versions(self.root, identity)
        for version, build, source in [("bad", 117, "a" * 40), ("0.105.0", True, "a" * 40),
                                       ("0.105.0", 117, "not-a-source")]:
            with self.assertRaises(ValueError):
                bundle.Identity(version, build, source, bundle.Accelerator.CPU)

    def test_release_guard_is_called_before_output_or_payload_effects(self):
        with patch.object(bundle, "source_provenance", side_effect=ValueError("release held")) as guard:
            with self.assertRaises(ValueError):
                bundle.build_bundle(self.source, self.root / "missing", self.root / "output",
                                    bundle.Accelerator.CPU, candidate=False)
            guard.assert_called_once_with(self.source, False)
        self.assertFalse((self.root / "output").exists())

    def test_outer_checksum_and_per_file_hash_are_both_required(self):
        result = self.build()
        archive = Path(result["artifact"])
        with self.assertRaises(ValueError):
            bundle.verify_bundle(archive, "0" * 64)
        modified = self.root / "tampered.tar.gz"
        with tarfile.open(archive) as original, tarfile.open(modified, "w:gz") as changed:
            for member in original:
                if member.isfile():
                    data = original.extractfile(member).read()
                    if member.name == "AxoDesktop":
                        data = b"replaced bytes"
                        member.size = len(data)
                    changed.addfile(member, io.BytesIO(data))
                else:
                    changed.addfile(member)
        with self.assertRaises(ValueError):
            bundle.verify_bundle(modified, bundle.digest(modified))

    def test_existing_artifact_is_never_overwritten(self):
        first = self.build()
        with self.assertRaises(FileExistsError):
            self.build()
        self.assertEqual(bundle.digest(Path(first["artifact"])), first["sha256"])

    def test_verifier_requires_the_explicit_expected_accelerator(self):
        result = self.build()
        arguments = ["build_bundle.py", "verify", result["artifact"], "--sha256", result["sha256"], "--accelerator", "cuda"]
        with patch.object(bundle.sys, "argv", arguments), self.assertRaises(ValueError):
            bundle.main()

    def test_candidate_verification_is_never_presented_as_release_acceptance(self):
        result = self.build()
        arguments = ["build_bundle.py", "verify", result["artifact"], "--sha256", result["sha256"], "--accelerator", "cpu"]
        with patch.object(bundle.sys, "argv", arguments), self.assertRaises(ValueError):
            bundle.main()
        output = io.StringIO()
        with patch.object(bundle.sys, "argv", arguments + ["--candidate"]), patch.object(bundle.sys, "stdout", output):
            bundle.main()
        self.assertFalse(json.loads(output.getvalue())["release_eligible"])

    def test_an_orphan_receipt_is_not_silently_reused(self):
        output = self.root / "output"
        output.mkdir()
        receipt = output / "axo-linux-gtk-0.105.0-117-cpu.candidate.tar.gz.json"
        receipt.write_text("prior attempt must be reconciled")
        with self.assertRaises(FileExistsError):
            self.build()
        self.assertEqual(receipt.read_text(), "prior attempt must be reconciled")
        self.assertEqual(list(output.iterdir()), [receipt])

    def test_launcher_uses_only_its_matching_runtime_and_existing_socket(self):
        launcher = Path(__file__).with_name("launch-desktop.sh").read_text()
        self.assertIn('"$root/share/ghostty"', launcher)
        self.assertIn('"$root/AxoDesktop" --socket "$HOME/.axo/server/axod.sock"', launcher)
        for mutation in ("systemctl", "sudo", "apt install", "kill "):
            self.assertNotIn(mutation, launcher)


if __name__ == "__main__":
    unittest.main()
