#!/bin/bash
# Build an unsigned installer from a fixture app and exercise it only in disposable temp roots.
set -euo pipefail
umask 022

REPO_ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
# shellcheck source=../../release/release.sh
source "$REPO_ROOT/tools/release/release.sh"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/axo-installer-test.XXXXXX")
if [ "${AXO_KEEP_TEST_DIR:-0}" = "1" ]; then
  echo "keeping test directory: $WORK"
else
  trap 'chmod -R u+w "$WORK" 2>/dev/null || true; rm -rf "$WORK"' EXIT
fi

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ok: %s\n' "$*"; }

read_config() {
  /usr/bin/python3 - "$REPO_ROOT/config.json" "$1" <<'PY'
import json, sys
value = json.load(open(sys.argv[1]))
for key in sys.argv[2].split('.'):
    value = value[key]
print(value)
PY
}

VERSION=$(read_config version)
BUILD=$(read_config builds.mac)
AXOD_BUILD=$(read_config builds.axod)
MACOS_MIN=$(read_config apple.macos_min)
COMMIT=$(git -C "$REPO_ROOT" rev-parse HEAD)

FIXTURE="$WORK/fixture/Axo.app"
mkdir -p \
  "$FIXTURE/Contents/MacOS" \
  "$FIXTURE/Contents/Helpers" \
  "$FIXTURE/Contents/Resources/AxoPi" \
  "$FIXTURE/Contents/Library/LaunchAgents"
cat > "$WORK/stub.c" <<'EOF'
#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--version") == 0) {
    printf("axo fixture (build %s)\n", FIXTURE_BUILD);
    return 0;
  }
  return 0;
}
EOF
ARCH=$(uname -m)
if [ "$ARCH" = "arm64" ]; then
  CLANG_ARCH=arm64
elif [ "$ARCH" = "x86_64" ]; then
  CLANG_ARCH=x86_64
else
  fail "unsupported test host architecture: $ARCH"
fi
/usr/bin/clang -arch "$CLANG_ARCH" -DFIXTURE_BUILD="\"$AXOD_BUILD\"" -o "$WORK/stub" "$WORK/stub.c"
/bin/cp "$WORK/stub" "$FIXTURE/Contents/MacOS/Axo"
/bin/cp "$WORK/stub" "$FIXTURE/Contents/Helpers/axod"
/bin/cp "$WORK/stub" "$FIXTURE/Contents/Helpers/axo"
/bin/cp "$WORK/stub" "$FIXTURE/Contents/Helpers/axo-askpass"
printf 'export default {}\n' > "$FIXTURE/Contents/Resources/AxoPi/index.js"
/bin/cp "$REPO_ROOT/apple/AxoMac/Resources/dev.leostera.axo.axod.plist" "$FIXTURE/Contents/Library/LaunchAgents/"
/bin/cp "$REPO_ROOT/apple/AxoMac/Resources/dev.leostera.axo.app.plist" "$FIXTURE/Contents/Library/LaunchAgents/"
cat > "$FIXTURE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.leostera.axo</string>
<key>CFBundleExecutable</key><string>Axo</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$BUILD</string>
<key>AXODBuildNumber</key><string>$AXOD_BUILD</string>
<key>AXOGitCommit</key><string>$COMMIT</string>
<key>LSMinimumSystemVersion</key><string>$MACOS_MIN</string>
</dict></plist>
EOF
for helper in axod axo axo-askpass; do
  /usr/bin/codesign --force --sign - "$FIXTURE/Contents/Helpers/$helper" >/dev/null 2>&1
done
/usr/bin/codesign --force --sign - "$FIXTURE" >/dev/null 2>&1
/usr/bin/codesign --verify --deep --strict "$FIXTURE"
ok "fixture app signed ad hoc"

OUT="$WORK/out"
/bin/bash "$REPO_ROOT/tools/apple/installer/build_macos_installer.sh" \
  --app "$FIXTURE" --output-dir "$OUT" --allow-dirty
TARGET=$(release_target "$ARCH") || fail "could not derive target"
PKG_NAME=$(release_filename "$VERSION" "$COMMIT" "$TARGET" pkg)
DMG_NAME=$(release_filename "$VERSION" "$COMMIT" "$TARGET" dmg)
PKG="$OUT/$PKG_NAME"
DMG="$OUT/$DMG_NAME"
[ -f "$PKG" ] || fail "missing $PKG"
[ -f "$DMG" ] || fail "missing $DMG"
ok "built $PKG_NAME and $DMG_NAME"

/bin/bash "$REPO_ROOT/tools/apple/installer/verify_macos_installer.sh" \
  --pkg "$PKG" --dmg "$DMG" \
  --expected-version "$VERSION" --expected-build "$BUILD" --expected-commit "$COMMIT"
ok "verifier accepted the unsigned artifacts"

EXPANDED="$WORK/expanded"
/usr/sbin/pkgutil --expand-full "$PKG" "$EXPANDED"
PAYLOAD=$(find "$EXPANDED" -path '*/Payload' -type d -print -quit)
SCRIPTS=$(find "$EXPANDED" -path '*/Scripts' -type d -print -quit)
BOM=$(find "$EXPANDED" -name Bom -type f -print -quit)
[ -n "$PAYLOAD" ] && [ -n "$SCRIPTS" ] && [ -n "$BOM" ] || fail "expanded pkg layout missing"
PAYLOAD_APP="$PAYLOAD/Applications/Axo.app"
[ -d "$PAYLOAD_APP" ] || fail "payload missing Axo.app"
[ -x "$PAYLOAD_APP/Contents/Helpers/axod" ] || fail "payload missing axod"
[ -x "$PAYLOAD_APP/Contents/Helpers/axo" ] || fail "payload missing axo"
[ -x "$PAYLOAD_APP/Contents/Helpers/axo-askpass" ] || fail "payload missing axo-askpass"
[ -f "$PAYLOAD_APP/Contents/Resources/AxoPi/index.js" ] || fail "payload missing AxoPi"
[ -f "$PAYLOAD/usr/local/share/axo/uninstall.sh" ] || fail "payload missing uninstall helper"
[ -x "$PAYLOAD/usr/local/share/axo/uninstall.sh" ] || fail "uninstall helper not executable"
[ -x "$SCRIPTS/preinstall" ] && [ -x "$SCRIPTS/postinstall" ] || fail "installer scripts not executable"
/usr/bin/lsbom -f "$BOM" > "$WORK/bom.txt"
/usr/bin/grep -q 'Applications/Axo.app/Contents/Helpers/axod' "$WORK/bom.txt" || fail "Bom missing axod"
/usr/bin/grep -q 'usr/local/share/axo/uninstall.sh' "$WORK/bom.txt" || fail "Bom missing uninstall helper"
ok "expanded payload, Bom, and scripts inspected"

# Fresh install in a disposable root, idempotent postinstall, clean uninstall preserving data.
ROOT1="$WORK/root1"
HOME1="$ROOT1/home"
mkdir -p "$ROOT1" "$HOME1/.axo/sessions" "$HOME1/Library/Preferences"
/bin/cp -R "$PAYLOAD/." "$ROOT1/"
printf 'session-sentinel\n' > "$HOME1/.axo/sessions/keep.jsonl"
printf 'prefs-sentinel\n' > "$HOME1/Library/Preferences/dev.leostera.axo.plist"
AXO_INSTALL_ROOT="$ROOT1" /bin/bash "$SCRIPTS/preinstall" "$PKG" "$ROOT1" "$ROOT1"
for _ in 1 2; do
  AXO_INSTALL_ROOT="$ROOT1" AXO_INSTALL_SKIP_LAUNCH=1 /bin/bash "$SCRIPTS/postinstall" "$PKG" "$ROOT1" "$ROOT1"
done
[ "$(/usr/bin/readlink "$ROOT1/usr/local/bin/axo")" = "../../../Applications/Axo.app/Contents/Helpers/axo" ] || fail "wrong axo link"
[ "$(/usr/bin/readlink "$ROOT1/usr/local/bin/axod")" = "../../../Applications/Axo.app/Contents/Helpers/axod" ] || fail "wrong axod link"
[ "$(/usr/bin/readlink "$ROOT1/usr/local/bin/axo-uninstall")" = "../share/axo/uninstall.sh" ] || fail "wrong uninstall link"
[ -x "$ROOT1/usr/local/bin/axo" ] || fail "axo link does not resolve inside the sandbox root"
[ -x "$ROOT1/usr/local/bin/axod" ] || fail "axod link does not resolve inside the sandbox root"
[ -d "$ROOT1/Applications/Axo.app" ] || fail "app missing after postinstall"
ok "postinstall is idempotent and creates safe links"

AXO_INSTALL_ROOT="$ROOT1" AXO_UNINSTALL_HOME="$HOME1" AXO_UNINSTALL_SKIP_LAUNCHCTL=1 \
  /bin/bash "$ROOT1/usr/local/share/axo/uninstall.sh"
[ ! -e "$ROOT1/Applications/Axo.app" ] || fail "app was not removed"
[ ! -L "$ROOT1/usr/local/bin/axo" ] || fail "axo link was not removed"
[ ! -L "$ROOT1/usr/local/bin/axod" ] || fail "axod link was not removed"
[ ! -L "$ROOT1/usr/local/bin/axo-uninstall" ] || fail "uninstall link was not removed"
[ ! -e "$ROOT1/usr/local/share/axo/uninstall.sh" ] || fail "uninstall helper was not removed"
[ -f "$HOME1/.axo/sessions/keep.jsonl" ] || fail "uninstall deleted session data"
[ -f "$HOME1/Library/Preferences/dev.leostera.axo.plist" ] || fail "uninstall deleted preferences"
ok "uninstall removes app and links while preserving user data"

AXO_INSTALL_ROOT="$ROOT1" AXO_UNINSTALL_HOME="$HOME1" AXO_UNINSTALL_SKIP_LAUNCHCTL=1 \
  /bin/bash "$REPO_ROOT/tools/apple/installer/uninstall.sh"
AXO_INSTALL_ROOT="$ROOT1" AXO_UNINSTALL_HOME="$HOME1" AXO_UNINSTALL_SKIP_LAUNCHCTL=1 \
  /bin/bash "$REPO_ROOT/tools/apple/installer/uninstall.sh" --purge
[ ! -e "$HOME1/.axo" ] || fail "--purge left ~/.axo"
[ ! -e "$HOME1/Library/Preferences/dev.leostera.axo.plist" ] || fail "--purge left preferences"
ok "uninstall is idempotent and --purge removes local data"

# Existing conflicting commands are preserved by both install and uninstall.
ROOT2="$WORK/root2"
HOME2="$ROOT2/home"
mkdir -p "$ROOT2/usr/local/bin" "$HOME2"
/bin/cp -R "$PAYLOAD/." "$ROOT2/"
printf 'foreign-command\n' > "$ROOT2/usr/local/bin/axo"
/bin/ln -s /opt/foreign/axod "$ROOT2/usr/local/bin/axod"
AXO_INSTALL_ROOT="$ROOT2" AXO_INSTALL_SKIP_LAUNCH=1 /bin/bash "$SCRIPTS/postinstall" "$PKG" "$ROOT2" "$ROOT2" >/dev/null
[ "$(cat "$ROOT2/usr/local/bin/axo")" = "foreign-command" ] || fail "postinstall replaced a foreign axo file"
[ "$(/usr/bin/readlink "$ROOT2/usr/local/bin/axod")" = "/opt/foreign/axod" ] || fail "postinstall replaced a foreign axod link"
AXO_INSTALL_ROOT="$ROOT2" AXO_UNINSTALL_HOME="$HOME2" AXO_UNINSTALL_SKIP_LAUNCHCTL=1 \
  /bin/bash "$ROOT2/usr/local/share/axo/uninstall.sh" >/dev/null
[ "$(cat "$ROOT2/usr/local/bin/axo")" = "foreign-command" ] || fail "uninstall removed a foreign axo file"
[ "$(/usr/bin/readlink "$ROOT2/usr/local/bin/axod")" = "/opt/foreign/axod" ] || fail "uninstall removed a foreign axod link"
[ ! -e "$ROOT2/Applications/Axo.app" ] || fail "uninstall left the app when links conflicted"
ok "foreign commands are never replaced or removed"

# A different bundle at /Applications/Axo.app is refused by preinstall and preserved by uninstall.
ROOT3="$WORK/root3"
HOME3="$ROOT3/home"
mkdir -p "$ROOT3/Applications/Axo.app/Contents" "$HOME3"
cat > "$ROOT3/Applications/Axo.app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.example.other</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>
EOF
if AXO_INSTALL_ROOT="$ROOT3" /bin/bash "$SCRIPTS/preinstall" "$PKG" "$ROOT3" "$ROOT3" >/dev/null 2>&1; then
  fail "preinstall accepted a different app at /Applications/Axo.app"
fi
AXO_INSTALL_ROOT="$ROOT3" AXO_UNINSTALL_HOME="$HOME3" AXO_UNINSTALL_SKIP_LAUNCHCTL=1 \
  /bin/bash "$REPO_ROOT/tools/apple/installer/uninstall.sh" >/dev/null
[ -d "$ROOT3/Applications/Axo.app" ] || fail "uninstall removed a foreign app"
ok "foreign app at /Applications/Axo.app is refused and preserved"

# An installed newer Axo build is never silently downgraded by preinstall.
ROOT4="$WORK/root4"
HOME4="$ROOT4/home"
mkdir -p "$ROOT4" "$HOME4"
/bin/cp -R "$PAYLOAD/." "$ROOT4/"
/usr/libexec/PlistBuddy -c 'Set :CFBundleVersion 9999' "$ROOT4/Applications/Axo.app/Contents/Info.plist"
if AXO_INSTALL_ROOT="$ROOT4" /bin/bash "$SCRIPTS/preinstall" "$PKG" "$ROOT4" "$ROOT4" >/dev/null 2>&1; then
  fail "preinstall allowed a downgrade from a newer build"
fi
[ -d "$ROOT4/Applications/Axo.app" ] || fail "downgrade refusal removed the existing app"
ok "preinstall refuses a newer installed build"

# An existing app without an Info.plist is not assumed to be ours.
ROOT6="$WORK/root6"
HOME6="$ROOT6/home"
mkdir -p "$ROOT6/Applications/Axo.app" "$HOME6"
if AXO_INSTALL_ROOT="$ROOT6" /bin/bash "$SCRIPTS/preinstall" "$PKG" "$ROOT6" "$ROOT6" >/dev/null 2>&1; then
  fail "preinstall accepted an existing app with no Info.plist"
fi
ok "preinstall fails closed on an unidentified existing app"

# Installing to a non-boot target volume keeps links relative to that volume.
ROOT5="$WORK/root5"
HOME5="$ROOT5/home"
mkdir -p "$ROOT5" "$HOME5"
/bin/cp -R "$PAYLOAD/." "$ROOT5/"
/bin/bash "$SCRIPTS/preinstall" "$PKG" / "$ROOT5"
AXO_INSTALL_SKIP_LAUNCH=1 /bin/bash "$SCRIPTS/postinstall" "$PKG" / "$ROOT5" >/dev/null
[ "$(/usr/bin/readlink "$ROOT5/usr/local/bin/axo")" = "../../../Applications/Axo.app/Contents/Helpers/axo" ] || fail "non-boot volume link was not relative"
[ -x "$ROOT5/usr/local/bin/axo" ] || fail "non-boot volume axo link does not resolve"
[ "$(/usr/bin/readlink "$ROOT5/usr/local/bin/axo-uninstall")" = "../share/axo/uninstall.sh" ] || fail "non-boot uninstall link was not relative"
AXO_INSTALL_ROOT="$ROOT5" AXO_UNINSTALL_HOME="$HOME5" AXO_UNINSTALL_SKIP_LAUNCHCTL=1 \
  /bin/bash "$ROOT5/usr/local/share/axo/uninstall.sh" >/dev/null
[ ! -L "$ROOT5/usr/local/bin/axo" ] || fail "non-boot volume axo link was not removed"
[ ! -e "$ROOT5/Applications/Axo.app" ] || fail "non-boot volume app was not removed"
ok "non-boot target volume links stay inside the volume"

# DMG mounts read-only with the exact pkg and uninstall command.
MOUNT="$WORK/mount"
mkdir -p "$MOUNT"
/usr/bin/hdiutil attach -quiet -readonly -nobrowse -mountpoint "$MOUNT" "$DMG" >/dev/null
trap 'if [ -d "$MOUNT" ]; then /usr/bin/hdiutil detach -quiet "$MOUNT" >/dev/null 2>&1 || true; rmdir "$MOUNT" 2>/dev/null || true; fi; if [ "${AXO_KEEP_TEST_DIR:-0}" != "1" ]; then chmod -R u+w "$WORK" 2>/dev/null || true; rm -rf "$WORK"; fi' EXIT
[ -f "$MOUNT/Axo.pkg" ] || fail "DMG missing Axo.pkg"
[ "$(/usr/bin/shasum -a 256 "$PKG" | /usr/bin/awk '{print $1}')" = "$(/usr/bin/shasum -a 256 "$MOUNT/Axo.pkg" | /usr/bin/awk '{print $1}')" ] || fail "DMG pkg differs"
[ -x "$MOUNT/Uninstall Axo.command" ] || fail "DMG missing executable uninstall command"
[ -f "$MOUNT/README.txt" ] || fail "DMG missing README.txt"
/usr/bin/hdiutil detach -quiet "$MOUNT" >/dev/null
rmdir "$MOUNT"
ok "DMG read-only mount contains the verified pkg and uninstall command"

printf 'installer tests pass\n'
