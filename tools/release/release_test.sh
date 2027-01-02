#!/usr/bin/env bash
set -euo pipefail
source "$1"
release_newer 0.71 0.9
release_newer 1.0 0.99
if release_newer 0.71 0.71 || release_newer 0.9 0.71 || release_newer bad 0.71; then exit 1; fi
[[ "$(release_target arm64)" == aarch64-apple-darwin ]]
[[ "$(release_target x86_64)" == x86_64-apple-darwin ]]
[[ "$(release_target 'x86_64 arm64')" == universal-apple-darwin ]]
if release_target amd64; then exit 1; fi
commit=0123456789abcdef0123456789abcdef01234567
[[ "$(release_filename 0.71 "$commit" aarch64-apple-darwin)" == axo-0.71-0123456789ab-aarch64-apple-darwin.zip ]]
[[ "$(release_filename 0.71 "$commit" x86_64-unknown-linux-gnu tar.gz)" == axo-0.71-0123456789ab-x86_64-unknown-linux-gnu.tar.gz ]]
[[ "$(release_filename 0.71 "$commit" x86_64-pc-windows-gnu zip)" == axo-0.71-0123456789ab-x86_64-pc-windows-gnu.zip ]]
[[ "$(release_filename 0.71 "$commit" aarch64-apple-darwin pkg)" == axo-0.71-0123456789ab-aarch64-apple-darwin.pkg ]]
[[ "$(release_filename 0.71 "$commit" universal-apple-darwin dmg)" == axo-0.71-0123456789ab-universal-apple-darwin.dmg ]]
[[ "$(release_filename 0.71 "$commit" x86_64-pc-windows-gnu exe)" == axo-setup-0.71-0123456789ab-x86_64-pc-windows-gnu.exe ]]
[[ "$(release_linux_package_filename 0.71 94 x86_64-unknown-linux-gnu deb)" == axo_0.71.0-94_amd64.deb ]]
[[ "$(release_linux_package_filename 0.71 94 aarch64-unknown-linux-gnu rpm)" == axo-0.71.0-94.aarch64.rpm ]]
if release_filename 0.71 short aarch64-apple-darwin || release_filename 0.71 "$commit" ../escape || release_filename 0.71 "$commit" x86_64-unknown-linux-gnu exe; then exit 1; fi
file="${TEST_TMPDIR:-${TMPDIR:-/tmp}}/release-manifest-$$.json"
trap 'rm -f "$file" "$file.bad" "$file.data"' EXIT
digest=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
release_manifest "$file" 0.71 342 94 "$commit" aarch64-apple-darwin "$digest" 104857600
[[ "$(/usr/bin/plutil -extract integrity.aarch64-apple-darwin.sha256 raw -o - "$file")" == "$digest" ]]
[[ "$(/usr/bin/plutil -extract integrity.aarch64-apple-darwin.size raw -o - "$file")" == 104857600 ]]
# A JSON number, not a string.
[[ "$(/usr/bin/plutil -extract integrity.aarch64-apple-darwin json -o - "$file")" == *'"size":104857600'* ]]
upper=$(printf %s "$digest" | tr a-f A-F)
for bad in "short 1" "$digest 0" "$upper 1" "$digest x"; do
  if release_manifest "$file.bad" 0.71 342 94 "$commit" aarch64-apple-darwin $bad; then exit 1; fi
done
printf abc > "$file.data"
[[ "$(release_digest "$file.data")" == ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad ]]
[[ "$(release_size "$file.data")" == 3 ]]
[[ "$(/usr/bin/plutil -extract version raw -o - "$file")" == 0.71 ]]
[[ "$(/usr/bin/plutil -extract commit raw -o - "$file")" == "$commit" ]]
[[ "$(/usr/bin/plutil -extract artifacts.aarch64-apple-darwin raw -o - "$file")" == axo-0.71-0123456789ab-aarch64-apple-darwin.zip ]]
echo "release identity/manifest tests pass"
