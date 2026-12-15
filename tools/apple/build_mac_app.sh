#!/bin/bash
# Native (non-Bazel) macOS Axo.app builder, bundler, signer, and verifier.
#
# Usage:
#   tools/apple/build_mac_app.sh [--skip-rust] [--skip-js] [--skip-test] [--configuration Release|Debug]
#
# Outputs:
#   dist/Axo.app
#   dist/Axo.app.zip
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$REPO_ROOT"

CONFIGURATION=Release
SKIP_RUST=0
SKIP_JS=0
SKIP_TEST=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-rust) SKIP_RUST=1; shift ;;
    --skip-js) SKIP_JS=1; shift ;;
    --skip-test) SKIP_TEST=1; shift ;;
    --configuration) CONFIGURATION=$2; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

read_config() {
  python3 -c 'import json, sys; d = json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."): d = d[k]
print(d)' "$REPO_ROOT/config.json" "$1"
}

VERSION=$(read_config version)
MAC_BUILD=$(read_config builds.mac)
AXOD_BUILD=$(read_config builds.axod)
MACOS_MIN=$(read_config apple.macos_min)
TEAM=$(read_config apple.team)
DIST_APP="$REPO_ROOT/$(read_config dist.mac_app)"
DIST_ZIP="${DIST_APP}.zip"
COMMIT=$(git rev-parse HEAD 2>/dev/null || echo "unknown")

echo "==> Building Axo $VERSION (mac build $MAC_BUILD, axod $AXOD_BUILD, commit ${COMMIT:0:12})"

if [[ "$SKIP_RUST" -eq 0 ]]; then
  echo "==> Preparing Rust dependencies & building release axod + axo..."
  node tools/rust/prepare.mjs
  MACOSX_DEPLOYMENT_TARGET="$MACOS_MIN" cargo build --release -p axod -p axo-cli
fi

if [[ "$SKIP_JS" -eq 0 ]]; then
  echo "==> Building @axo/pi-axo extension..."
  pnpm --filter @axo/pi-axo build
fi

echo "==> Generating apple/Axo.xcodeproj via xcodegen..."
xcodegen generate --spec apple/project.yml --project apple

DERIVED_DATA="$REPO_ROOT/apple/.xcodebuild"
echo "==> Building Axo.app via xcodebuild ($CONFIGURATION)..."
xcodebuild \
  -project apple/Axo.xcodeproj \
  -scheme Axo \
  -configuration "$CONFIGURATION" \
  -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath "$DERIVED_DATA" \
  ARCHS=arm64 \
  ONLY_ACTIVE_ARCH=YES \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  MARKETING_VERSION="$VERSION" \
  CURRENT_PROJECT_VERSION="$MAC_BUILD" \
  MACOSX_DEPLOYMENT_TARGET="$MACOS_MIN" \
  build

BUILT_APP="$DERIVED_DATA/Build/Products/$CONFIGURATION/Axo.app"
[[ -d "$BUILT_APP" ]] || { echo "Built app not found at $BUILT_APP" >&2; exit 1; }

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
STAGED_APP="$STAGE/Axo.app"
/usr/bin/ditto "$BUILT_APP" "$STAGED_APP"
chmod -R u+w "$STAGED_APP"

echo "==> Embedding Helpers, LaunchAgents, AxoPi, terminfo, and Info.plist metadata..."
mkdir -p \
  "$STAGED_APP/Contents/Helpers" \
  "$STAGED_APP/Contents/Library/LaunchAgents" \
  "$STAGED_APP/Contents/Resources/AxoPi" \
  "$STAGED_APP/Contents/Resources/terminfo"

cp "$REPO_ROOT/target/release/axod" "$STAGED_APP/Contents/Helpers/axod"
cp "$REPO_ROOT/target/release/axo" "$STAGED_APP/Contents/Helpers/axo"
cp "$REPO_ROOT/target/release/axo-askpass" "$STAGED_APP/Contents/Helpers/axo-askpass"
chmod 755 "$STAGED_APP/Contents/Helpers/axod" "$STAGED_APP/Contents/Helpers/axo" "$STAGED_APP/Contents/Helpers/axo-askpass"

cp "$REPO_ROOT/apple/AxoMac/Resources/dev.leostera.axo.axod.plist" "$STAGED_APP/Contents/Library/LaunchAgents/"
cp "$REPO_ROOT/apple/AxoMac/Resources/dev.leostera.axo.app.plist" "$STAGED_APP/Contents/Library/LaunchAgents/"

cp "$REPO_ROOT"/packages/pi-axo/dist/*.js "$STAGED_APP/Contents/Resources/AxoPi/"
cp -R "$REPO_ROOT/third_party/ghostty/terminfo/"* "$STAGED_APP/Contents/Resources/terminfo/"

PLIST="$STAGED_APP/Contents/Info.plist"
set_plist() {
  local key=$1 value=$2
  /usr/libexec/PlistBuddy -c "Set :$key $value" "$PLIST" 2>/dev/null \
    || /usr/libexec/PlistBuddy -c "Add :$key string $value" "$PLIST"
}
set_plist CFBundleIdentifier "$(read_config apple.bundle_ids.mac)"
set_plist CFBundleShortVersionString "$VERSION"
set_plist CFBundleVersion "$MAC_BUILD"
set_plist LSMinimumSystemVersion "$MACOS_MIN"
set_plist AXODBuildNumber "$AXOD_BUILD"
set_plist AXOGitCommit "$COMMIT"

# Resolve signing identity for this Mac's team (Developer ID Application or Apple Development), or ad hoc.
SIGN_IDENTITY="${AXO_SIGNING_IDENTITY:-}"
if [[ -z "$SIGN_IDENTITY" ]]; then
  SIGN_IDENTITY=$(security find-identity -v -p codesigning 2>/dev/null \
    | awk -v team="($TEAM)" 'index($0, "Developer ID Application:") && index($0, team) { print $2; exit }')
fi
if [[ -z "$SIGN_IDENTITY" ]]; then
  SIGN_IDENTITY=$(security find-identity -v -p codesigning 2>/dev/null \
    | awk -v team="($TEAM)" 'index($0, "Apple Development:") && index($0, team) { print $2; exit }')
fi

UNSIGNED_ZIP="$STAGE/Axo.unsigned.zip"
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$STAGED_APP" "$UNSIGNED_ZIP"

STATUS_FILE="$STAGE/sign-status.txt"
/bin/bash "$REPO_ROOT/tools/apple/sign_mac_app.sh" \
  "$UNSIGNED_ZIP" \
  "$DIST_APP" \
  "$STATUS_FILE" \
  "$SIGN_IDENTITY" \
  "$REPO_ROOT/tools/apple/strip_mac_app.sh" \
  "$REPO_ROOT/apple/AxoMac/AxoMac.entitlements.plist"

cat "$STATUS_FILE"

rm -f "$DIST_ZIP"
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$DIST_APP" "$DIST_ZIP"
echo "==> Wrote $DIST_APP and $DIST_ZIP"

if [[ "$SKIP_TEST" -eq 0 ]]; then
  EXPECTED_TEAM="-"
  if [[ -n "$SIGN_IDENTITY" ]]; then
    EXPECTED_TEAM="$TEAM"
  fi
  echo "==> Running package_test.sh..."
  /bin/bash "$REPO_ROOT/tools/apple/package_test.sh" \
    "$DIST_APP" "$MAC_BUILD" "$AXOD_BUILD" "$MACOS_MIN" "$EXPECTED_TEAM"
fi
