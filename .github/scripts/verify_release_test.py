"""Cross-checks for verify_release.py against the canonical release model.

The verifier's archive inventory and the CI release model's ARCHIVES list must
stay identical, otherwise a published release fails verification with
"tested manifest inventory differs" after the artifacts are already public.
"""
import json
import subprocess
import sys
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS.parents[1]
sys.path.insert(0, str(SCRIPTS))

import verify_release  # noqa: E402


def model_archives():
    script = (
        "import(" + json.dumps((SCRIPTS / "release" / "model.mjs").as_uri()) + ")"
        ".then((m) => process.stdout.write(JSON.stringify(m.ARCHIVES)))"
    )
    result = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=REPO_ROOT, capture_output=True, text=True, timeout=60, check=True,
    )
    return json.loads(result.stdout)


class VerifyReleaseInventoryTest(unittest.TestCase):
    def test_inventory_matches_release_model(self):
        self.assertEqual(sorted(verify_release.ARCHIVES), sorted(model_archives()))

    def test_inventory_has_installers_and_checksums(self):
        self.assertEqual(verify_release.ARCHIVES["axo-aarch64-apple-darwin.pkg"], "pkg")
        self.assertEqual(verify_release.ARCHIVES["axo-aarch64-apple-darwin.dmg"], "dmg")
        self.assertEqual(len(verify_release.ARCHIVES), 12)
        self.assertEqual(
            verify_release.ARCHIVE_NAMES, [*verify_release.ARCHIVES, "SHA256SUMS.txt"]
        )
        self.assertEqual(len(verify_release.ARCHIVE_NAMES), 13)

    def test_installer_verifier_resolves_from_repo_not_cwd(self):
        expected = REPO_ROOT / "tools/apple/installer/verify_macos_installer.sh"
        self.assertEqual(verify_release.MACOS_INSTALLER_VERIFY, expected)
        self.assertTrue(verify_release.MACOS_INSTALLER_VERIFY.is_file())


if __name__ == "__main__":
    unittest.main()
