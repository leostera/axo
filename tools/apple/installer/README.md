# macOS installer packages

`build_macos_installer.sh` turns a built, signed `Axo.app` into a standard macOS
product archive (`.pkg`) and a disk image (`.dmg`) that wraps it. Existing ZIP and
`/install` consumers are unchanged; this is an additional delivery format.

```sh
# Unsigned local build for testing (no certificates or notarization):
tools/apple/installer/build_macos_installer.sh --app dist/Axo.app

# Fast fixture test: expands the pkg, checks the Bom, and runs install/uninstall
# only in disposable temp roots. Never touches /Applications or launchd.
bash tools/apple/installer/test_installer.sh

# Verify an existing artifact without installing it:
tools/apple/installer/verify_macos_installer.sh \
  --pkg dist/installer/axo-<version>-<sha12>-<target>.pkg \
  --dmg dist/installer/axo-<version>-<sha12>-<target>.dmg \
  --expected-version <version> --expected-build <build> --expected-commit <sha>
```

Outputs are immutable, target-qualified names matching Axo's release convention
(RFD0048/RFD0075) via `release_filename` in `tools/release/release.sh`:

- `axo-<version>-<sha12>-<target>.pkg` — product archive
- `axo-<version>-<sha12>-<target>.dmg` — disk image containing `Axo.pkg`,
  `Uninstall Axo.command`, and `README.txt`

`<target>` is `aarch64-apple-darwin`, `x86_64-apple-darwin`, or
`universal-apple-darwin`, derived from `lipo -archs` of the app executable. The
builder refuses to overwrite an existing output and verifies staged artifacts
before copying them to the output directory. It requires the app's embedded
`AXOGitCommit` to match the checkout `HEAD` and a clean working tree; local
fixture tests pass `--allow-dirty` explicitly. All shipped native executables
must have matching architectures.

## What the package installs

The component payload installs the complete signed `Axo.app` in
`/Applications/Axo.app`, including:

- `Contents/MacOS/Axo` — app host
- `Contents/Helpers/axod`, `axo`, `axo-askpass` — daemon, CLI, askpass helper
- `Contents/Resources/AxoPi/` — Pi extension runtime
- `Contents/Resources/terminfo/` — bundled terminal database
- `Contents/Library/LaunchAgents/dev.leostera.axo.{app,axod}.plist` — the app's
  SMAppService definitions

`axo-askpass` and `AxoPi` deliberately stay beside `axod` inside the bundle:
`axod` resolves them relative to its own executable/resources. The pkg payload also
installs `/usr/local/share/axo/uninstall.sh`.

The `postinstall` script:

1. Verifies the app and its bundled `axo`/`axod` helpers exist.
2. Creates `/usr/local/bin/axo`, `/usr/local/bin/axod`, and
   `/usr/local/bin/axo-uninstall` symlinks to `/Applications/Axo.app/...` and
   `/usr/local/share/axo/uninstall.sh`. On a non-boot target volume (or sandbox
   root) those links are relative so they stay inside that volume. It never
   replaces an existing regular file, directory, dangling link, or different
   symlink; conflicts are reported and left alone, matching `axo cli install`
   semantics.
3. Does **not** write launchd plists or start a root daemon. Axo registers
   `dev.leostera.axo.app` and `dev.leostera.axo.axod` through `SMAppService` when
   it opens, preserving launchd's `axod` signing identity and Background Task
   Management approval. On an idle fresh install the postinstall opens Axo once as
   the console user so that normal registration happens; if Axo/axod is already
   running (an upgrade) it leaves it alone so active Sessions are not interrupted.
   Unattended installs can set `AXO_INSTALL_SKIP_LAUNCH=1` and open Axo once later.

`preinstall` refuses to replace an existing `/Applications/Axo.app` with a
different bundle identifier, and refuses to downgrade an installed Axo whose
`CFBundleVersion` is newer than the package. It does not force-quit a running app.

The distribution is local-system only (`/Applications`). Non-admin users who need
`~/Applications` continue to use the existing `/install` shell installer, which
also works with the existing immutable ZIP artifacts.

## Uninstall

```sh
sudo axo-uninstall
# or double-click "Uninstall Axo.command" from the DMG, or run:
sudo /usr/local/share/axo/uninstall.sh
```

Default uninstall stops/unregisters the user's `dev.leostera.axo.app` and
`dev.leostera.axo.axod` LaunchAgents, removes exact-label hand-made plists if
present, removes `/Applications/Axo.app` (and `~/Applications/Axo.app` only when
its bundle identifier is `dev.leostera.axo`), removes only symlinks that point at
Axo's installed paths, removes the installed uninstall helper only when it
carries Axo's helper marker, and forgets the `dev.leostera.axo.pkg` receipt when
run as root. Process termination is limited to the target user and only happens
after the app bundle is confirmed to be Axo. It is idempotent and never deletes
foreign files.

User data is preserved by default: `~/.axo` (Sessions, assets, server state),
`~/Library/Application Support/Axo`, preferences, and Keychain credentials.
`--purge` additionally removes `~/.axo`, the app support/cache/saved-state
directories, the `dev.leostera.axo` preferences, and known Axo Keychain items
when accessible. Under `sudo`, preference and Keychain cleanup runs as the
invoking user rather than root.

Trade-off: there is no supported per-app way to clear a Background Task
Management login-item record from a shell script; the script uses `launchctl
bootout` and removes the app bundle rather than running `sfltool resetbtm`, which
would reset unrelated apps' login items. If macOS still lists a stale Axo item,
remove it in System Settings > General > Login Items.

## Signing and notarization hooks

Local unsigned builds are allowed. For public release, the app must already have
Developer ID Application signing, Hardened Runtime, secure timestamps, a stapled
app ticket and Gatekeeper acceptance per [../README.md](../README.md) and
RFD0087. Then:

```sh
# 1. Build and sign the product archive and installer DMG.
tools/apple/installer/build_macos_installer.sh \
  --app dist/Axo.app \
  --installer-identity "Developer ID Installer: <name> (RGH6S9S55G)" \
  --dmg-identity "Developer ID Application: <name> (RGH6S9S55G)"

# 2. Human-approved Apple upload (requires notary credentials outside Git):
xcrun notarytool submit <pkg> --keychain-profile "$NOTARY_PROFILE" --wait --output-format json > pkg-submission.json
xcrun notarytool submit <dmg> --keychain-profile "$NOTARY_PROFILE" --wait --output-format json > dmg-submission.json
# Require status "Accepted" and retain both submission IDs before continuing.
xcrun stapler staple <pkg>
xcrun stapler staple <dmg>
xcrun stapler validate <pkg>
xcrun stapler validate <dmg>

# 3. Verify signed, stapled artifacts and the configured team.
tools/apple/installer/verify_macos_installer.sh \
  --pkg <pkg> --dmg <dmg> \
  --expected-version <version> --expected-build <build> --expected-commit <sha> \
  --expected-team RGH6S9S55G \
  --require-pkg-signed --require-dmg-signed --require-stapled
```

`build_macos_installer.sh` never creates, exports or reads certificates or
notary credentials. `--installer-identity` passes the identity name to
`productbuild --sign --timestamp`; `--dmg-identity` passes it to `codesign
--force --timestamp --sign`. Signed builds require both flags, a valid
`apple.team` in `config.json`, and an app plus helpers/frameworks already signed
with Developer ID Application for that team, Hardened Runtime, secure timestamps,
a valid stapled ticket and Gatekeeper acceptance. The builder verifies the app,
package and DMG signatures against that team before writing final outputs.
Notarization of the installer pkg/dmg is deliberately not automatic: Apple
submission and device installation remain separate human approval gates. Do not
put `.p8` files, keychains or private keys in Git. The installer DMG is separate
from the app DMG retained as signing-SDK evidence; the existing ZIP publisher
(`tools/release/publish.sh`) is unchanged.

## Release wiring notes

- `tools/release/release.sh`'s `release_filename` accepts `pkg` and `dmg`
  formats, so publication code derives the immutable target-qualified filenames.
- `latest.json` keeps the existing `artifacts`/`integrity` ZIP map unchanged and
  gains an optional `installers` object keyed by target:
  `{ "<target>": { "pkg": { filename, sha256, size }, "dmg": {...}, "exe": {...} } }`.
  macOS targets carry `pkg`/`dmg`; `x86_64-pc-windows-gnu`/`msvc` carry the
  Authenticode-signed `axo-setup-...exe`. Old clients ignore it; the Worker
  `/api/downloads`, `/cdn/SHA256SUMS.txt`, and `/download` page advertise these
  entries only when present.
- Publish with `tools/release/publish_installers.sh --commit <sha> --target
  <apple-target> --pkg <pkg> --dmg <dmg>` after the ZIP release created
  `latest.json`. It runs `verify_macos_installer.sh` with
  `--require-pkg-signed --require-dmg-signed --require-stapled` and the
  configured team, so unsigned local test artifacts are never published. It
  uploads immutable `releases/<filename>` objects first and merges `installers`
  into `latest.json` last; existing ZIP and `/install` consumers stay unchanged.
- Build only from a clean committed tree for release. The builder records the
  app's embedded `AXOGitCommit` in the pkg filename and verifies it resolves in
  the repository; it does not replace the release gates, signing run or
  publication approval.

## Comparison with Clankmail and Axo improvements

Clankmail's `tools/mac-app.sh`, `tools/mac-dmg.py`, `tools/release-mac.ts`, and
`tools/mac-install-trial.*` establish the shared pattern: sign/notarize/staple
the app, build a verified read-only disk image, refuse to overwrite published
bytes, and verify the mounted payload before publication. This installer reuses
that pattern (read-only `hdiutil` verification, immutable target-qualified names,
signing/notarization hooks, disposable install trial) where it fits Axo.

Clankmail gaps addressed for Axo:

- Clankmail's DMG is drag-to-Applications only: it has no `.pkg`/postinstall, no
  standard CLI symlink, no `axod`/LaunchAgent registration path, and no uninstall
  helper. Axo's `.pkg` adds a conflict-safe postinstall, app-owned SMAppService
  registration, and an idempotent uninstall script.
- Clankmail's DMG uses `dmgbuild`/`uv` and Finder background artwork. Axo has no
  pinned `uv`/`dmgbuild` dependency or DMG artwork, so this builder uses native
  `hdiutil` and puts `Axo.pkg`, `Uninstall Axo.command`, and `README.txt` on a
  simple read-only image. A future visual drag layout can be layered on without
  changing the pkg contract.
- Clankmail leaves uninstall to moving the app to Trash. Axo explicitly removes
  its CLI links, agent jobs, and helper while preserving user data by default.

## Validation boundaries

`test_installer.sh` builds a fixture app, signs it ad hoc, builds the pkg/dmg,
runs `pkgutil --expand-full` and `lsbom`, checks the read-only DMG mount, and
exercises preinstall/postinstall/uninstall idempotency, conflict preservation,
foreign-app refusal, data preservation, and `--purge` only in temp roots. It does
not install into `/Applications`, touch the live Axo app/daemon/pairings, use
signing certificates, submit to Apple, or approve device installation. A real
installed Mac must still verify `/Applications/Axo.app` metadata, launchd
registration, daemon readiness, and uninstall on the approved device.
