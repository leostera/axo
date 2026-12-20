#!/bin/bash
# Checks the signed Mac app is what config.json describes and can run axod (RFD0021):
# build numbers, both executables' minimum macOS, axod's reported build, the LaunchAgent plist,
# and, when this Mac can sign, the team in config.json for both app and helper.
#
#   package_test.sh <Axo.app> <mac build> <axod build> <macOS minimum> <team, or - for ad hoc>
set -euo pipefail

# The bundle itself, not the runfiles' symlink to it: codesign checks its symlinks.
if [[ -z "${TEST_TMPDIR:-}" ]]; then
  TEST_TMPDIR=$(mktemp -d)
  trap 'rm -rf "$TEST_TMPDIR"' EXIT
fi
app=$(cd -P "$1" && pwd)
build=$2
axod_build=$3
macos_min=$4
team=$5
native=${6:-}
plist="$app/Contents/Info.plist"
failures=0

check() {
  if [[ "$2" != "$3" ]]; then
    echo "FAIL: $1: got '$2', expected '$3'" >&2
    failures=$((failures + 1))
  else
    echo "ok: $1 = $2"
  fi
}

check CFBundleVersion "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist")" "$build"
check AXODBuildNumber "$(/usr/libexec/PlistBuddy -c 'Print :AXODBuildNumber' "$plist")" "$axod_build"
check LSMinimumSystemVersion "$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$plist")" "$macos_min"
for executable in "$app/Contents/MacOS/Axo" "$app/Contents/Helpers/axod" "$app/Contents/Helpers/axo" "$app/Contents/Helpers/axo-askpass"; do
  check "minos of ${executable##*/}" "$(xcrun vtool -show-build "$executable" | awk '/minos/ { print $2; exit }')" "$macos_min"
done
for helper in axod-infer axod-infer-mlx axod-infer-coreml; do
  if [[ -e "$app/Contents/Helpers/$helper" ]]; then
    echo "FAIL: inference helper $helper is still bundled" >&2
    failures=$((failures + 1))
  fi
done
if [[ -e "$app/Contents/Resources/MLX" ]]; then
  echo "FAIL: MLX resources are still bundled" >&2
  failures=$((failures + 1))
fi
check "axod --version" "$("$app/Contents/Helpers/axod" --version | sed -n 's/.*(build \([0-9]*\)).*/\1/p')" "$axod_build"
check "CLI signing identifier" "$(codesign -dv "$app/Contents/Helpers/axo" 2>&1 | awk -F= '/^Identifier=/ { print $2 }')" dev.leostera.axo.cli
check "askpass signing identifier" "$(codesign -dv "$app/Contents/Helpers/axo-askpass" 2>&1 | awk -F= '/^Identifier=/ { print $2 }')" dev.leostera.axo.askpass
"$app/Contents/Helpers/axo" --help >/dev/null
"$app/Contents/Helpers/axo" capabilities --json | /usr/bin/plutil -convert xml1 -o /dev/null -
for agent in dev.leostera.axo.axod dev.leostera.axo.app; do
  if plutil -lint "$app/Contents/Library/LaunchAgents/$agent.plist" >/dev/null; then
    echo "ok: LaunchAgent $agent plist lints"
  else
    echo "FAIL: LaunchAgent $agent plist is missing or does not lint" >&2
    failures=$((failures + 1))
  fi
done
check "Axo's agent's program" "$(/usr/libexec/PlistBuddy -c 'Print :BundleProgram' "$app/Contents/Library/LaunchAgents/dev.leostera.axo.app.plist")" Contents/MacOS/Axo
if [[ -f "$app/Contents/Resources/AxoPi/index.js" ]]; then
  echo "ok: Pi extension bundled"
else
  echo "FAIL: no Pi extension in Resources/AxoPi" >&2
  failures=$((failures + 1))
fi
if ! codesign --verify --deep --strict "$app"; then
  echo "FAIL: signature does not verify" >&2
  failures=$((failures + 1))
fi
codesign -d --entitlements - --xml "$app" > "$TEST_TMPDIR/app-entitlements.plist" 2>/dev/null
check "app microphone entitlement" "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.device.audio-input' "$TEST_TMPDIR/app-entitlements.plist")" true
/usr/libexec/PlistBuddy -c 'Print :NSMicrophoneUsageDescription' "$plist" >/dev/null
/usr/libexec/PlistBuddy -c 'Print :NSSpeechRecognitionUsageDescription' "$plist" >/dev/null

# The identifier the registered LaunchAgent was approved with; see sign_mac_app.sh.
check "axod's signing identifier" "$(codesign -dv "$app/Contents/Helpers/axod" 2>&1 | sed -n 's/^Identifier=//p')" axod
if [[ "$team" != - ]]; then
  check "app's team" "$(codesign -dv --verbose=4 "$app" 2>&1 | awk -F= '/^TeamIdentifier=/ { print $2 }')" "$team"
  check "CLI team" "$(codesign -dv --verbose=4 "$app/Contents/Helpers/axo" 2>&1 | awk -F= '/^TeamIdentifier=/ { print $2 }')" "$team"
  check "askpass team" "$(codesign -dv --verbose=4 "$app/Contents/Helpers/axo-askpass" 2>&1 | awk -F= '/^TeamIdentifier=/ { print $2 }')" "$team"
  check "axod's team" "$(codesign -dv --verbose=4 "$app/Contents/Helpers/axod" 2>&1 | awk -F= '/^TeamIdentifier=/ { print $2 }')" "$team"
fi
# Audit every shipped native file, not just today’s known helper names. Resources are not
# native symbol tables; dynamic exports/Swift reflection data are intentionally retained.
for directory in MacOS Helpers Frameworks; do
  while IFS= read -r -d '' binary; do
    case "$(/usr/bin/file -b "$binary")" in
      *Mach-O*)
        # LLVM nm otherwise synthesizes ObjC/method names from dyld metadata, even when
        # they are absent from LC_SYMTAB. Audit the real nlist, not reconstructed names.
        symbols=$(xcrun nm --no-dyldinfo -a "$binary")
        # codesign re-inserts this N_OPT marker after stripping; it is not debug info.
        if printf '%s\n' "$symbols" | awk '
          $2 == "-" && $5 == "OPT" && $6 == "radr://5614542" { next }
          $2 ~ /^[a-z]$/ || $2 == "-" { bad = 1 }
          END { exit bad }
        '; then
          echo "ok: no local/debug symbol entries in ${binary#"$app/"}"
        else
          echo "FAIL: local/debug symbols remain in $binary" >&2
          failures=$((failures + 1))
        fi ;;
    esac
  done < <(find "$app/Contents/$directory" -type f -print0)
done
exit "$failures"
