#!/usr/bin/env python3
"""Run repeatable native Apple/Rust/web release gates and retain source-bound build evidence."""
import argparse
import hashlib
import json
import os
import plistlib
import subprocess
import sys
import zipfile
from pathlib import Path
from common import Release, exclusive_json, git, private_directory, require, source_sha


# The rust-* commands are those of gates-rust-linux in .github/workflows/ci.yml; test_tools.py compares them.
GATE_COMMANDS = [
    ("rust-prepare", ["node", "tools/rust/prepare.mjs"]),
    # Tests launch the fake agents and sudo from target/debug; cargo test alone does not build them all.
    ("rust-fixtures", ["cargo", "build", "--workspace", "--bins", "--exclude", "axod-loadtest"]),
    ("rust-workspace", ["cargo", "test", "--workspace", "--exclude", "axo-sudo", "--exclude", "axo-server",
                        "--exclude", "axod", "--exclude", "axod-loadtest", "--",
                        "--skip", "busy_and_malformed_queries_do_not_start_discovery_or_echo_values",
                        "--skip", "stopping_the_guard_stops_its_program_and_a_program_that_exits_ends_the_guard"]),
    ("rust-axod", ["cargo", "test", "-p", "axod", "--", "--test-threads=1",
                   "--skip", "local_protocol_streams_events_and_controls_the_pty"]),
    ("rust-server", ["cargo", "test", "-p", "axo-server", "--", "--test-threads=1",
                     "--skip", "scenarios::prompts::a_pane_that_takes_no_input_holds_up_only_its_own_writers",
                     "--skip", "scenarios::prompts::stopping_axod_ends_a_blocked_input_writer"]),
    # CI also sets AXO_TEST_SUDO and AXO_TEST_ASKPASS; only the Linux tests read them.
    ("rust-sudo", ["cargo", "test", "-p", "axo-sudo"]),
    ("apple-swiftpm", ["swift", "test", "--package-path", "apple"]),
    ("js-packages", ["pnpm", "run", "test:js"]),
    ("spock-specs", ["pnpm", "run", "test:spock"]),
    ("site-typecheck", ["pnpm", "--dir", "sites/axo.leostera.dev", "run", "typecheck"]),
    ("worker-typecheck", ["pnpm", "--dir", "packages/axo-api-worker", "run", "typecheck"]),
    ("tools-tests", ["pnpm", "run", "test:tools"]),
    ("mac-app-build", ["./tools/apple/build_mac_app.sh"]),
]


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=source_sha, required=True)
    parser.add_argument("--run-dir", type=Path, required=True)
    parser.add_argument("--repository", type=Path, default=Path(__file__).resolve().parents[2])
    return parser.parse_args(argv)


def gate_commands():
    return list(GATE_COMMANDS)


def main(argv=None):
    args = parse_args(argv)
    os.umask(0o077)
    repository = args.repository.resolve()
    output = private_directory(args.run_dir)
    require(not (output / "build-evidence.json").exists(), "Retain completed evidence; choose a fresh gate run")
    release = Release.read(repository, args.source)
    status = output / "gates-status.json"
    status.write_text(json.dumps({"source": args.source, "status": "running"}))

    def unchanged():
        require(not git(repository, "status", "--porcelain") and git(repository, "rev-parse", "HEAD") == args.source,
                "Gate source changed or is dirty")

    try:
        for _name, cmd in gate_commands():
            unchanged()
            subprocess.run(cmd, cwd=repository, check=True)
        unchanged()
        mac_zip = repository / "dist" / "Axo.app.zip"
        require(mac_zip.is_file(), f"Expected macOS release archive at {mac_zip}")
        mac = {"path": str(mac_zip), "sha256": hashlib.sha256(mac_zip.read_bytes()).hexdigest()}
        with zipfile.ZipFile(mac["path"]) as archive:
            info = plistlib.loads(archive.read("Axo.app/Contents/Info.plist"))
        require((info["CFBundleShortVersionString"], int(info["CFBundleVersion"]), int(info["AXODBuildNumber"])) ==
                (release.version, release.mac_build, release.daemon_build), "Mac release metadata differs")
        embedded = info.get("AXOGitCommit", "")
        require(len(embedded) >= 7 and args.source.startswith(embedded), "Mac archive source differs")
        unchanged()
        exclusive_json(output / "build-evidence.json", {"source": args.source, "version": release.version,
                       "macBuild": release.mac_build, "mobileBuild": release.mobile_build,
                       "daemonBuild": release.daemon_build, "artifacts": {"mac": mac}})
        status.write_text(json.dumps({"source": args.source, "status": "passed"}))
        print("Verified source-bound release gates and retained build-evidence.json")
        return 0
    except Exception as error:
        status.write_text(json.dumps({"source": args.source, "status": "failed", "category": type(error).__name__}))
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
