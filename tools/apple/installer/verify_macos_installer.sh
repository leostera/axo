#!/bin/bash
# Verify the payload, metadata, scripts, and (when required) signing of Axo installers.
set -euo pipefail
umask 022

PKG=""
DMG=""
EXPECTED_VERSION=""
EXPECTED_BUILD=""
EXPECTED_COMMIT=""
EXPECTED_TEAM=""
REQUIRE_PKG_SIGNED=0
REQUIRE_DMG_SIGNED=0
REQUIRE_STAPLED=0

die() { printf 'axo installer verify: %s\n' "$*" >&2; exit 1; }
note() { printf 'ok: %s\n' "$*"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pkg) [[ $# -ge 2 ]] || die "--pkg requires a path"; PKG=$2; shift 2 ;;
    --dmg) [[ $# -ge 2 ]] || die "--dmg requires a path"; DMG=$2; shift 2 ;;
    --expected-version) [[ $# -ge 2 ]] || die "--expected-version requires a value"; EXPECTED_VERSION=$2; shift 2 ;;
    --expected-build) [[ $# -ge 2 ]] || die "--expected-build requires a value"; EXPECTED_BUILD=$2; shift 2 ;;
    --expected-commit) [[ $# -ge 2 ]] || die "--expected-commit requires a value"; EXPECTED_COMMIT=$2; shift 2 ;;
    --expected-team) [[ $# -ge 2 ]] || die "--expected-team requires a value"; EXPECTED_TEAM=$2; shift 2 ;;
    --require-pkg-signed) REQUIRE_PKG_SIGNED=1; shift ;;
    --require-dmg-signed) REQUIRE_DMG_SIGNED=1; shift ;;
    --require-stapled) REQUIRE_STAPLED=1; shift ;;
    -h|--help)
      cat <<'EOF'
Usage: tools/apple/installer/verify_macos_installer.sh --pkg PATH [--dmg PATH] [options]
  --expected-version V   Require the embedded app version to match
  --expected-build N     Require the embedded app CFBundleVersion to match
  --expected-commit SHA  Require the embedded AXOGitCommit to match
  --expected-team TEAM   Require the app, pkg, and dmg signatures to carry this team
  --require-pkg-signed   Require a valid product archive signature
  --require-dmg-signed   Require a valid DMG code signature
  --require-stapled      Require valid notarization staples on pkg and dmg
EOF
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ -n "$PKG" || -n "$DMG" ]] || die "provide --pkg and/or --dmg"
if [[ -n "$PKG" ]]; then [[ -f "$PKG" ]] || die "missing pkg: $PKG"; fi
if [[ -n "$DMG" ]]; then [[ -f "$DMG" ]] || die "missing dmg: $DMG"; fi

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/axo-installer-verify.XXXXXX")
MOUNT="$STAGE/mount"
cleanup() {
  if [[ -d "$MOUNT" ]]; then
    /usr/bin/hdiutil detach -quiet "$MOUNT" >/dev/null 2>&1 || true
    rmdir "$MOUNT" 2>/dev/null || true
  fi
  chmod -R u+w "$STAGE" 2>/dev/null || true
  rm -rf "$STAGE"
}
trap cleanup EXIT

check_app() {
  local app=$1
  local plist="$app/Contents/Info.plist"
  [[ -f "$plist" ]] || die "payload app is missing Info.plist"
  local id version build axod_build commit
  id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")
  version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")
  build=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist")
  axod_build=$(/usr/libexec/PlistBuddy -c 'Print :AXODBuildNumber' "$plist")
  commit=$(/usr/libexec/PlistBuddy -c 'Print :AXOGitCommit' "$plist")
  [[ "$id" == "dev.leostera.axo" ]] || die "wrong bundle identifier: $id"
  [[ "$version" =~ ^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]] || die "invalid version: $version"
  [[ "$build" =~ ^[1-9][0-9]{0,8}$ ]] || die "invalid build: $build"
  [[ "$axod_build" =~ ^[1-9][0-9]{0,8}$ ]] || die "invalid axod build: $axod_build"
  [[ "$commit" =~ ^[a-f0-9]{7,40}$ ]] || die "invalid embedded commit: $commit"
  if [[ -n "$EXPECTED_VERSION" && "$version" != "$EXPECTED_VERSION" ]]; then
    die "app version $version != expected $EXPECTED_VERSION"
  fi
  if [[ -n "$EXPECTED_BUILD" && "$build" != "$EXPECTED_BUILD" ]]; then
    die "app build $build != expected $EXPECTED_BUILD"
  fi
  if [[ -n "$EXPECTED_COMMIT" && "$commit" != "$EXPECTED_COMMIT" && ! "$EXPECTED_COMMIT" =~ ^${commit} ]]; then
    die "app commit $commit != expected $EXPECTED_COMMIT"
  fi
  for rel in \
    Contents/MacOS/Axo \
    Contents/Helpers/axod \
    Contents/Helpers/axo \
    Contents/Helpers/axo-askpass \
    Contents/Resources/AxoPi/index.js \
    Contents/Library/LaunchAgents/dev.leostera.axo.axod.plist \
    Contents/Library/LaunchAgents/dev.leostera.axo.app.plist; do
    [[ -e "$app/$rel" ]] || die "payload app is missing $rel"
  done
  for helper in axo axod axo-askpass; do
    [[ -x "$app/Contents/Helpers/$helper" ]] || die "payload helper is not executable: $helper"
  done
  /usr/bin/codesign --verify --deep --strict "$app" || die "payload app signature is not valid"
  if [[ -n "$EXPECTED_TEAM" ]]; then
    team=$(/usr/bin/codesign -dv --verbose=4 "$app" 2>&1 | /usr/bin/awk -F= '/^TeamIdentifier=/ {print $2; exit}')
    [[ "$team" == "$EXPECTED_TEAM" ]] || die "app team '$team' != expected '$EXPECTED_TEAM'"
  fi
  note "app $version (build $build, axod $axod_build, commit ${commit:0:12})"
}

if [[ -n "$PKG" ]]; then
  EXPANDED="$STAGE/expanded"
  /usr/sbin/pkgutil --expand-full "$PKG" "$EXPANDED"
  APP=$(find "$EXPANDED" -path '*/Applications/Axo.app' -type d -print -quit)
  [[ -n "$APP" ]] || die "pkg payload has no Applications/Axo.app"
  check_app "$APP"
  POSTINSTALL=$(find "$EXPANDED" -path '*/Scripts/postinstall' -type f -print -quit)
  PREINSTALL=$(find "$EXPANDED" -path '*/Scripts/preinstall' -type f -print -quit)
  [[ -n "$POSTINSTALL" ]] || die "pkg has no postinstall script"
  [[ -x "$POSTINSTALL" ]] || die "pkg postinstall is not executable"
  [[ -n "$PREINSTALL" ]] || die "pkg has no preinstall script"
  [[ -x "$PREINSTALL" ]] || die "pkg preinstall is not executable"
  UNINSTALL=$(find "$EXPANDED" -path '*/usr/local/share/axo/uninstall.sh' -type f -print -quit)
  [[ -n "$UNINSTALL" ]] || die "pkg payload has no uninstall helper"
  [[ -x "$UNINSTALL" ]] || die "pkg uninstall helper is not executable"
  BOM=$(find "$EXPANDED" -name Bom -type f -print -quit)
  [[ -n "$BOM" ]] || die "pkg has no Bom"
  BOM_LIST="$STAGE/bom.txt"
  /usr/bin/lsbom -f "$BOM" > "$BOM_LIST"
  /usr/bin/grep -q 'Applications/Axo.app/Contents/Helpers/axod' "$BOM_LIST" ||
    die "Bom does not list Applications/Axo.app/Contents/Helpers/axod"
  /usr/bin/grep -q 'usr/local/share/axo/uninstall.sh' "$BOM_LIST" ||
    die "Bom does not list the uninstall helper"
  note "pkg payload, Bom, and installer scripts"
  if [[ "$REQUIRE_PKG_SIGNED" -eq 1 ]]; then
    signature=$(/usr/sbin/pkgutil --check-signature "$PKG" 2>&1) || die "pkg signature is not valid"
    if [[ -n "$EXPECTED_TEAM" && "$signature" != *"($EXPECTED_TEAM)"* ]]; then
      die "pkg signature does not carry team $EXPECTED_TEAM"
    fi
    note "pkg signature"
  fi
  if [[ "$REQUIRE_STAPLED" -eq 1 ]]; then
    /usr/bin/xcrun stapler validate "$PKG" >/dev/null || die "pkg notarization ticket is not valid"
    note "pkg staple"
  fi
fi

if [[ -n "$DMG" ]]; then
  /usr/bin/hdiutil verify "$DMG" >/dev/null || die "DMG checksum verification failed"
  mkdir -p "$MOUNT"
  /usr/bin/hdiutil attach -quiet -readonly -nobrowse -mountpoint "$MOUNT" "$DMG" >/dev/null
  [[ -f "$MOUNT/Axo.pkg" ]] || die "DMG does not contain Axo.pkg"
  [[ -f "$MOUNT/README.txt" ]] || die "DMG does not contain README.txt"
  [[ -x "$MOUNT/Uninstall Axo.command" ]] || die "DMG does not contain executable Uninstall Axo.command"
  if [[ -n "$PKG" ]]; then
    pkg_sha=$(/usr/bin/shasum -a 256 "$PKG" | /usr/bin/awk '{print $1}')
    dmg_pkg_sha=$(/usr/bin/shasum -a 256 "$MOUNT/Axo.pkg" | /usr/bin/awk '{print $1}')
    [[ "$pkg_sha" == "$dmg_pkg_sha" ]] || die "DMG Axo.pkg differs from the verified pkg"
  fi
  if [[ "$REQUIRE_DMG_SIGNED" -eq 1 ]]; then
    /usr/bin/codesign --verify --strict "$DMG" || die "DMG signature is not valid"
    if [[ -n "$EXPECTED_TEAM" ]]; then
      team=$(/usr/bin/codesign -dv --verbose=4 "$DMG" 2>&1 | /usr/bin/awk -F= '/^TeamIdentifier=/ {print $2; exit}')
      [[ "$team" == "$EXPECTED_TEAM" ]] || die "DMG team '$team' != expected '$EXPECTED_TEAM'"
    fi
    note "DMG signature"
  fi
  if [[ "$REQUIRE_STAPLED" -eq 1 ]]; then
    /usr/bin/xcrun stapler validate "$DMG" >/dev/null || die "DMG notarization ticket is not valid"
    note "DMG staple"
  fi
  /usr/bin/hdiutil detach -quiet "$MOUNT" >/dev/null
  rmdir "$MOUNT"
  note "DMG contents and read-only mount"
fi
