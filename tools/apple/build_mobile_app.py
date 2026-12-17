#!/usr/bin/env python3
"""Build the signed development IPA and its source-bound install evidence, without installing."""
import argparse
import hashlib
import json
import os
import plistlib
import subprocess
import sys
from pathlib import Path

from common import Release, exclusive_json, git, private_directory, require, source_sha


def check_versions(phone, release):
    watch = phone / "Watch/AxoWatchApp.app"
    widget = watch / "PlugIns/AxoWatchComplicationExtension.appex"
    for bundle in (phone, watch, widget):
        info = plistlib.loads((bundle / "Info.plist").read_bytes())
        require((info["CFBundleShortVersionString"], info["CFBundleVersion"]) ==
                (release.version, str(release.mobile_build)), f"Incorrect version in {bundle.name}")
    require(plistlib.loads((phone / "Info.plist").read_bytes())["AXOGitCommit"] == release.source,
            "Mobile artifact source differs")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=source_sha, required=True)
    parser.add_argument("--run-dir", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    repo = Path(__file__).resolve().parents[2]
    output = private_directory(args.run_dir)
    derived = output / "DerivedData"
    artifact = output / "Axo.ipa"
    evidence = output / "build-evidence.json"
    require(not evidence.exists() and not artifact.exists(), "Keep prior evidence and use a fresh build directory")

    def unchanged():
        require(git(repo, "rev-parse", "HEAD") == args.source and not git(repo, "status", "--porcelain"),
                "Build the exact clean release commit")

    def run(*command):
        subprocess.run(command, cwd=repo, check=True)

    unchanged()
    release = Release.read(repo, args.source)
    run("xcodegen", "generate", "--spec", "apple/project.yml", "--project", "apple")
    run("xcodebuild", "-project", "apple/Axo.xcodeproj", "-scheme", "AxoMobile",
        "-derivedDataPath", derived, "-skipPackageUpdates", "-destination", "generic/platform=iOS",
        "-configuration", "Release", f"MARKETING_VERSION={release.version}",
        f"CURRENT_PROJECT_VERSION={release.mobile_build}", f"AXO_GIT_COMMIT={release.source}", "build")
    phone = derived / "Build/Products/Release-iphoneos/AxoMobileDevice.app"
    check_versions(phone, release)
    payload = output / "Payload"
    payload.mkdir()
    run("ditto", "--norsrc", "--noextattr", phone, payload / phone.name)
    run("ditto", "-c", "-k", "--norsrc", "--noextattr", "--keepParent", payload, artifact)
    run(sys.executable, "tools/apple/distribution_preflight.py", "config.json",
        "--channel", "development", "--require-apns", artifact)
    unchanged()
    mobile = {"path": str(artifact), "sha256": hashlib.sha256(artifact.read_bytes()).hexdigest()}
    exclusive_json(evidence, {"source": release.source, "version": release.version,
                              "mobileBuild": release.mobile_build, "artifacts": {"mobile": mobile}})
    print(f"Verified Axo {release.version} ({release.mobile_build}) at {artifact}")


if __name__ == "__main__":
    main()
