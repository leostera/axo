#!/bin/bash
# Build the Axo macOS installer product archive (.pkg) and disk image (.dmg).
#
# Unsigned local builds are allowed for testing. Release signing uses the optional
# --installer-identity (Developer ID Installer) and --dmg-identity (Developer ID
# Application) flags; notarization is a separate, human-approved operator step.
set -euo pipefail
umask 022

REPO_ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
# shellcheck source=../../release/release.sh
source "$REPO_ROOT/tools/release/release.sh"

APP="$REPO_ROOT/dist/Axo.app"
OUT_DIR="$REPO_ROOT/dist/installer"
INSTALLER_IDENTITY=""
DMG_IDENTITY=""
ALLOW_DIRTY=0

usage() {
  cat <<'EOF'
Usage: tools/apple/installer/build_macos_installer.sh [options]

Options:
  --app PATH                 Built Axo.app (default: dist/Axo.app)
  --output-dir DIR           Output directory (default: dist/installer)
  --installer-identity NAME  Sign the product archive with this Developer ID Installer identity
  --dmg-identity NAME        Sign the DMG with this Developer ID Application identity
  --allow-dirty              Permit a local test build from a dirty checkout
  -h, --help                 Show this help

Outputs target-qualified immutable files:
  axo-<version>-<sha12>-<target>.pkg
  axo-<version>-<sha12>-<target>.dmg  (contains Axo.pkg, Uninstall Axo.command, README.txt)
EOF
}

die() { printf 'axo installer build: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app)
      [[ $# -ge 2 ]] || die "--app requires a path"
      APP=$2
      shift 2
      ;;
    --output-dir)
      [[ $# -ge 2 ]] || die "--output-dir requires a path"
      OUT_DIR=$2
      shift 2
      ;;
    --installer-identity)
      [[ $# -ge 2 ]] || die "--installer-identity requires a name"
      INSTALLER_IDENTITY=$2
      shift 2
      ;;
    --dmg-identity)
      [[ $# -ge 2 ]] || die "--dmg-identity requires a name"
      DMG_IDENTITY=$2
      shift 2
      ;;
    --allow-dirty)
      ALLOW_DIRTY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

if [[ -n "$INSTALLER_IDENTITY" && -z "$DMG_IDENTITY" ]] || [[ -z "$INSTALLER_IDENTITY" && -n "$DMG_IDENTITY" ]]; then
  die "provide both --installer-identity and --dmg-identity for a signed build (or neither for an unsigned local build)"
fi
SIGNED=0
if [[ -n "$INSTALLER_IDENTITY" ]]; then SIGNED=1; fi
if [[ "$SIGNED" -eq 1 && "$ALLOW_DIRTY" -eq 1 ]]; then
  die "--allow-dirty is only for unsigned local test builds"
fi
TEAM=""
if [[ "$SIGNED" -eq 1 ]]; then
  TEAM=$(/usr/bin/python3 - "$REPO_ROOT/config.json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1])).get('apple', {}).get('team', ''))
PY
)
  [[ "$TEAM" =~ ^[A-Z0-9]{10}$ ]] || die "signing requires a valid apple.team in config.json"
fi

[[ "$(uname -s)" == "Darwin" ]] || die "building macOS installers requires macOS"
for tool in pkgbuild productbuild hdiutil ditto codesign lipo plutil shasum; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done

if [[ "$APP" != /* ]]; then
  APP="$PWD/$APP"
fi
APP="${APP%/}"
[[ -d "$APP" && "$(basename "$APP")" == "Axo.app" ]] || die "expected a built Axo.app at $APP"
if [[ "$OUT_DIR" != /* ]]; then
  OUT_DIR="$PWD/$OUT_DIR"
fi
OUT_DIR="${OUT_DIR%/}"

PLIST="$APP/Contents/Info.plist"
[[ -f "$PLIST" ]] || die "missing $PLIST"
read_plist() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST" 2>/dev/null || true
}

BUNDLE_ID=$(read_plist CFBundleIdentifier)
[[ "$BUNDLE_ID" == "dev.leostera.axo" ]] || die "app bundle identifier is '$BUNDLE_ID', expected dev.leostera.axo"
VERSION=$(read_plist CFBundleShortVersionString)
release_version "$VERSION" || die "invalid CFBundleShortVersionString: '$VERSION'"
BUILD=$(read_plist CFBundleVersion)
AXOD_BUILD=$(read_plist AXODBuildNumber)
[[ "$BUILD" =~ ^[1-9][0-9]{0,8}$ ]] || die "invalid CFBundleVersion: '$BUILD'"
[[ "$AXOD_BUILD" =~ ^[1-9][0-9]{0,8}$ ]] || die "invalid AXODBuildNumber: '$AXOD_BUILD'"
EMBEDDED_COMMIT=$(read_plist AXOGitCommit)
[[ "$EMBEDDED_COMMIT" =~ ^[a-f0-9]{7,40}$ ]] || die "invalid AXOGitCommit: '$EMBEDDED_COMMIT'"
COMMIT=$(git -C "$REPO_ROOT" rev-parse --verify "$EMBEDDED_COMMIT^{commit}" 2>/dev/null) || die "embedded commit $EMBEDDED_COMMIT is not in this repository"
HEAD_COMMIT=$(git -C "$REPO_ROOT" rev-parse HEAD)
[[ "$COMMIT" == "$HEAD_COMMIT" ]] || die "app commit ${COMMIT:0:12} differs from checkout HEAD ${HEAD_COMMIT:0:12}; rebuild Axo.app from this commit"
if [[ "$ALLOW_DIRTY" -eq 0 && -n "$(git -C "$REPO_ROOT" status --porcelain)" ]]; then
  die "checkout has uncommitted changes; commit them or pass --allow-dirty for local test builds"
fi
MACOS_MIN=$(read_plist LSMinimumSystemVersion)
if [[ -z "$MACOS_MIN" ]]; then MACOS_MIN=14.0; fi
[[ "$MACOS_MIN" =~ ^[0-9]+(\.[0-9]+)*$ ]] || die "invalid LSMinimumSystemVersion: '$MACOS_MIN'"

for rel in \
  Contents/MacOS/Axo \
  Contents/Helpers/axod \
  Contents/Helpers/axo \
  Contents/Helpers/axo-askpass \
  Contents/Resources/AxoPi/index.js \
  Contents/Library/LaunchAgents/dev.leostera.axo.axod.plist \
  Contents/Library/LaunchAgents/dev.leostera.axo.app.plist; do
  [[ -e "$APP/$rel" ]] || die "app is missing $rel"
done
codesign --verify --deep --strict "$APP" || die "app signature does not verify: $APP"

ARCHS=$(/usr/bin/lipo -archs "$APP/Contents/MacOS/Axo")
for rel in Contents/Helpers/axod Contents/Helpers/axo Contents/Helpers/axo-askpass; do
  helper_archs=$(/usr/bin/lipo -archs "$APP/$rel")
  [[ "$helper_archs" == "$ARCHS" ]] || die "architecture mismatch: $rel is '$helper_archs', app is '$ARCHS'"
done
TARGET=$(release_target "$ARCHS") || die "unsupported app architecture: $ARCHS"
if [[ "$SIGNED" -eq 1 ]]; then
  verify_distribution_target() {
    local path=$1 details
    /usr/bin/codesign --verify --strict "$path" || die "signature does not verify: $path"
    details=$(/usr/bin/codesign -dv --verbose=4 "$path" 2>&1) || die "cannot inspect signature: $path"
    /usr/bin/grep -q '^Authority=Developer ID Application: ' <<<"$details" || die "signed installer requires Developer ID Application signing: $path"
    /usr/bin/grep -q "^TeamIdentifier=$TEAM$" <<<"$details" || die "signature team differs from $TEAM: $path"
    /usr/bin/grep -Eq 'flags=.*runtime' <<<"$details" || die "signature lacks Hardened Runtime: $path"
    if ! /usr/bin/grep -q '^Timestamp=' <<<"$details" || /usr/bin/grep -q '^Timestamp=none' <<<"$details"; then
      die "signature lacks a secure timestamp: $path"
    fi
  }
  for path in "$APP" "$APP"/Contents/Helpers/* "$APP"/Contents/Frameworks/*.framework; do
    [[ -e "$path" ]] || continue
    verify_distribution_target "$path"
  done
  /usr/bin/xcrun stapler validate "$APP" >/dev/null || die "app notarization ticket is not valid"
  /usr/sbin/spctl --assess --type execute "$APP" >/dev/null || die "Gatekeeper rejects the app"
fi
case "$ARCHS" in
  arm64) HOST_ARCHS="arm64" ;;
  x86_64) HOST_ARCHS="x86_64" ;;
  'arm64 x86_64'|'x86_64 arm64') HOST_ARCHS="arm64,x86_64" ;;
  *) die "unsupported app architecture: $ARCHS" ;;
esac

PKG_ID="dev.leostera.axo.pkg"
PKG_NAME=$(release_filename "$VERSION" "$COMMIT" "$TARGET" pkg) || die "could not derive pkg filename"
DMG_NAME=$(release_filename "$VERSION" "$COMMIT" "$TARGET" dmg) || die "could not derive dmg filename"
FINAL_PKG="$OUT_DIR/$PKG_NAME"
FINAL_DMG="$OUT_DIR/$DMG_NAME"
mkdir -p "$OUT_DIR"
[[ ! -e "$FINAL_PKG" ]] || die "refusing to overwrite existing $FINAL_PKG"
[[ ! -e "$FINAL_DMG" ]] || die "refusing to overwrite existing $FINAL_DMG"

CREATED_PKG=0
CREATED_DMG=0
SUCCESS=0
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/axo-installer.XXXXXX")
cleanup() {
  if [ "$SUCCESS" -ne 1 ]; then
    if [ "$CREATED_PKG" -eq 1 ]; then rm -f "$FINAL_PKG" || true; fi
    if [ "$CREATED_DMG" -eq 1 ]; then rm -f "$FINAL_DMG" || true; fi
  fi
  chmod -R u+w "$STAGE" 2>/dev/null || true
  rm -rf "$STAGE"
}
trap cleanup EXIT

PAYLOAD="$STAGE/payload"
SCRIPTS="$STAGE/scripts"
RESOURCES="$STAGE/resources"
mkdir -p "$PAYLOAD/Applications" "$PAYLOAD/usr/local/share/axo" "$SCRIPTS" "$RESOURCES"
/usr/bin/ditto "$APP" "$PAYLOAD/Applications/Axo.app"
chmod -R u+w "$PAYLOAD/Applications/Axo.app"
/bin/cp "$REPO_ROOT/tools/apple/installer/uninstall.sh" "$PAYLOAD/usr/local/share/axo/uninstall.sh"
/bin/chmod 755 "$PAYLOAD/usr/local/share/axo/uninstall.sh"
/bin/cp "$REPO_ROOT/tools/apple/installer/scripts/preinstall" "$SCRIPTS/preinstall"
/bin/cp "$REPO_ROOT/tools/apple/installer/scripts/postinstall" "$SCRIPTS/postinstall"
/bin/chmod 755 "$SCRIPTS/preinstall" "$SCRIPTS/postinstall"
cat > "$SCRIPTS/version.env" <<EOF
AXO_PACKAGE_VERSION='$VERSION'
AXO_PACKAGE_BUILD='$BUILD'
AXO_AXOD_BUILD='$AXOD_BUILD'
AXO_PACKAGE_COMMIT='$COMMIT'
EOF
/bin/chmod 644 "$SCRIPTS/version.env"

COMPONENT="$STAGE/component.pkg"
/usr/bin/pkgbuild \
  --root "$PAYLOAD" \
  --scripts "$SCRIPTS" \
  --identifier "$PKG_ID" \
  --version "$VERSION" \
  --install-location / \
  --ownership recommended \
  "$COMPONENT"

cat > "$RESOURCES/welcome.html" <<EOF
<!doctype html>
<html><head><meta charset="utf-8"><title>Install Axo</title>
<style>body{font:13px -apple-system,BlinkMacSystemFont,sans-serif;line-height:1.45;margin:18px 22px;color:#1d1d1f}h1{font-size:18px}code{font-family:ui-monospace,Menlo,monospace}</style>
</head><body>
<h1>Install Axo ${VERSION}</h1>
<p>This package installs <strong>Axo.app</strong> in <code>/Applications</code> and links
<code>axo</code>, <code>axod</code>, and <code>axo-uninstall</code> into <code>/usr/local/bin</code>.</p>
<p>Axo registers <code>axod</code> and its login item with macOS the first time it opens. Existing
Sessions, pairings, preferences, and credentials are left untouched.</p>
</body></html>
EOF

cat > "$RESOURCES/readme.html" <<EOF
<!doctype html>
<html><head><meta charset="utf-8"><title>Axo ${VERSION}</title>
<style>body{font:13px -apple-system,BlinkMacSystemFont,sans-serif;line-height:1.45;margin:18px 22px;color:#1d1d1f}h1{font-size:18px}code{font-family:ui-monospace,Menlo,monospace}</style>
</head><body>
<h1>Axo ${VERSION} (build ${BUILD}, axod ${AXOD_BUILD})</h1>
<p>Installs Axo in <code>/Applications/Axo.app</code>, with the signed <code>axo</code> CLI,
<code>axod</code> daemon, <code>axo-askpass</code> helper, and AxoPi runtime inside the app bundle.
The package adds safe, non-overwriting links in <code>/usr/local/bin</code>.</p>
<p>If Axo is not already running, the installer opens it as the logged-in user so the app can
register its LaunchAgents through SMAppService. Unattended installs can set
<code>AXO_INSTALL_SKIP_LAUNCH=1</code> and open Axo once afterwards.</p>
<p><strong>Uninstall:</strong> run <code>sudo axo-uninstall</code> (or
<code>/usr/local/share/axo/uninstall.sh</code>). This removes the app, links, and LaunchAgent
jobs while preserving <code>~/.axo</code>, preferences, and credentials. Add
<code>--purge</code> to remove local data and preferences as well.</p>
</body></html>
EOF

cat > "$STAGE/Distribution.xml" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>Axo</title>
  <organization>dev.leostera</organization>
  <domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
  <options customize="never" require-scripts="true" hostArchitectures="${HOST_ARCHS}"/>
  <volume-check>
    <allowed-os-versions>
      <os-version min="${MACOS_MIN}"/>
    </allowed-os-versions>
  </volume-check>
  <welcome file="welcome.html"/>
  <readme file="readme.html"/>
  <choices-outline>
    <line choice="default">
      <line choice="${PKG_ID}"/>
    </line>
  </choices-outline>
  <choice id="default"/>
  <choice id="${PKG_ID}" visible="false">
    <pkg-ref id="${PKG_ID}"/>
  </choice>
  <pkg-ref id="${PKG_ID}" version="${VERSION}" onConclusion="none">component.pkg</pkg-ref>
</installer-gui-script>
EOF

PRODUCT_ARGS=(
  --distribution "$STAGE/Distribution.xml"
  --resources "$RESOURCES"
  --package-path "$STAGE"
  --identifier "$PKG_ID"
  --version "$VERSION"
)
if [[ -n "$INSTALLER_IDENTITY" ]]; then
  PRODUCT_ARGS+=(--sign "$INSTALLER_IDENTITY" --timestamp)
fi
STAGED_PRODUCT="$STAGE/Axo.pkg"
/usr/bin/productbuild "${PRODUCT_ARGS[@]}" "$STAGED_PRODUCT"

DMG_STAGE="$STAGE/dmg"
mkdir -p "$DMG_STAGE"
/bin/cp "$STAGED_PRODUCT" "$DMG_STAGE/Axo.pkg"
cat > "$DMG_STAGE/README.txt" <<EOF
Axo ${VERSION} (build ${BUILD}, axod ${AXOD_BUILD})

Double-click Axo.pkg to install Axo in /Applications and link axo, axod, and
axo-uninstall into /usr/local/bin.

Uninstall: run "sudo axo-uninstall" in Terminal, or double-click
"Uninstall Axo.command". User data in ~/.axo, preferences, and credentials are
preserved unless you pass --purge.
EOF
cat > "$DMG_STAGE/Uninstall Axo.command" <<'EOF'
#!/bin/bash
set -euo pipefail
script="/usr/local/share/axo/uninstall.sh"
if [ ! -x "$script" ]; then
  echo "Axo is not installed by the Axo package." >&2
  exit 1
fi
exec /usr/bin/sudo "$script" "$@"
EOF
/bin/chmod 755 "$DMG_STAGE/Uninstall Axo.command"

STAGED_DMG="$STAGE/Axo.dmg"
/usr/bin/hdiutil create -quiet -volname "Axo Installer" -srcfolder "$DMG_STAGE" -ov -format UDZO -fs HFS+ "$STAGED_DMG"
if [[ -n "$DMG_IDENTITY" ]]; then
  /usr/bin/codesign --force --timestamp --sign "$DMG_IDENTITY" "$STAGED_DMG"
fi
VERIFY_ARGS=(--pkg "$STAGED_PRODUCT" --dmg "$STAGED_DMG" --expected-version "$VERSION" --expected-build "$BUILD" --expected-commit "$COMMIT")
if [[ -n "$INSTALLER_IDENTITY" ]]; then VERIFY_ARGS+=(--require-pkg-signed); fi
if [[ -n "$DMG_IDENTITY" ]]; then VERIFY_ARGS+=(--require-dmg-signed); fi
if [[ "$SIGNED" -eq 1 ]]; then
  VERIFY_ARGS+=(--expected-team "$TEAM")
fi
/bin/bash "$REPO_ROOT/tools/apple/installer/verify_macos_installer.sh" "${VERIFY_ARGS[@]}"

CREATED_PKG=1
/bin/cp "$STAGED_PRODUCT" "$FINAL_PKG"
CREATED_DMG=1
/bin/cp "$STAGED_DMG" "$FINAL_DMG"
PKG_SHA=$(/usr/bin/shasum -a 256 "$FINAL_PKG" | /usr/bin/awk '{print $1}')
DMG_SHA=$(/usr/bin/shasum -a 256 "$FINAL_DMG" | /usr/bin/awk '{print $1}')
SUCCESS=1
printf 'Built Axo installer %s (build %s, axod %s, %s)\n' "$VERSION" "$BUILD" "$AXOD_BUILD" "$TARGET"
printf 'pkg: %s\nsha256: %s\n' "$FINAL_PKG" "$PKG_SHA"
printf 'dmg: %s\nsha256: %s\n' "$FINAL_DMG" "$DMG_SHA"
