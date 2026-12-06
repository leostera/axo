"""Run with python3 and an optional path to the semguard CLI. Never edits product files."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


RULE = "axo-clipboard-no-run-modal"
APP = Path("apple/AxoMac/Sources/AxoMac")
CLIPBOARD = [APP / "Terminal" / name for name in ("TerminalClipboard.swift", "GhosttyRuntime+Clipboard.swift")]
UPGRADE = APP / "App/AppUpgradeModel.swift"


def prompt(root, path, body):
    file = root / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(f"import AppKit\nfunc prompt(_ alert: NSAlert, in window: NSWindow) {{\n  {body}\n}}\n")


def check(root, cli, expected):
    run = subprocess.run(
        [cli, "check", "--root", str(root), "--no-cache", "--no-server", "--format", "json"],
        stdout=subprocess.PIPE, text=True, timeout=30,
    )
    result = json.loads(run.stdout)
    actual = sorted((v["rule"], v["severity"], v["file"], v["line"]) for v in result["violations"])
    wanted = sorted((RULE, "error", path.as_posix(), 3) for path in expected)
    if actual != wanted or run.returncode != int(bool(expected)):
        raise SystemExit(f"Expected {wanted}; got {actual} (exit {run.returncode})")


def main():
    cli = sys.argv[1] if len(sys.argv) > 1 else "semguard"
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        rules = root / ".semguard/rules"
        rules.mkdir(parents=True)
        shutil.copy(Path(__file__).resolve().parents[1] / "rules" / f"{RULE}.dl", rules)
        (root / "semguard.toml").write_text('[project]\nlanguages = ["swift"]\n')

        for path in CLIPBOARD:
            prompt(root, path, "_ = alert.runModal()")
        prompt(root, UPGRADE, "_ = alert.runModal()")
        check(root, cli, CLIPBOARD)
        print("C1: both clipboard calls reported at line 3; C2: upgrade prompt not reported")

        for path in CLIPBOARD:
            prompt(root, path, "alert.beginSheetModal(for: window) { _ in } // not alert.runModal()")
        check(root, cli, [])
        print("C3: sheets and comments allowed; zero findings")


if __name__ == "__main__":
    main()
