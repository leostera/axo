# CI and release automation

This mirrors the release discipline of
[leostera/spock](https://github.com/leostera/spock) adapted to Axo's toolchains
(Cargo, pnpm/Node, SwiftPM/XcodeGen) and artifact matrix.

## Workflows

| Workflow | Trigger | Purpose |
| --- | --- | --- |
| `ci.yml` | push to `main`, `workflow_dispatch` | Tests, builds every native artifact, freezes `SHA256SUMS.txt` + `manifest.json`. Never publishes. |
| `release.yml` | push of an annotated `v*` tag | Preflights exact frozen main + successful `ci.yml` + `release` environment tag policy, rebuilds every artifact from the tag, stages `release-tested`, then publishes a GitHub Release from a verified draft. |
| `verify-release.yml` | `workflow_run` after `Release` completes | Read-only independent verification of the producer run, original `release-tested` artifact, public GitHub Release assets, checksums, payload architectures and a macOS ARM64 smoke run. |

## Tag convention

Axo's canonical version is `MAJOR.MINOR` (`config.json`, `tools/release/release.sh`,
existing annotated tags such as `v0.131`). The tag is
`v<config.json version>` — e.g. `v0.133` — and must be annotated, point at the
exact `main` commit, and match a successful `ci.yml` push run on that commit.
Spock uses `vMAJOR.MINOR.0`; that pattern does not translate because Axo's
version is two-part and its Cargo workspace version is `<config version>.0`.

## Artifacts

Every target is built on its native GitHub-hosted runner by the canonical
scripts (`tools/apple/build_mac_app.sh`, `linux/build_runtime.sh`,
`linux/build_deb.py`, and `windows/build.ps1` locally) via `.github/scripts/package-target.*`;
the Windows CI packager builds the portable `axod.exe` host directly because the Windows `axo`
CLI port is pending:

| Target | Archives |
| --- | --- |
| `aarch64-apple-darwin` | `axo-aarch64-apple-darwin.app.zip` (ad-hoc signed, not notarized), `axo-aarch64-apple-darwin.pkg` + `axo-aarch64-apple-darwin.dmg` (unsigned installer, not signed/notarized), `axo-aarch64-apple-darwin.tar.gz` (unsigned `axod`/`axo`/`axo-askpass`/`AxoPi`) |
| `x86_64-apple-darwin` | `axo-x86_64-apple-darwin.tar.gz` |
| `x86_64-unknown-linux-gnu` | `axo-x86_64-unknown-linux-gnu.tar.gz`, `axo-x86_64-unknown-linux-gnu.deb` + `axo-x86_64-unknown-linux-gnu.rpm` (candidate, not release-eligible), `axo-install-linux.sh` |
| `aarch64-unknown-linux-gnu` | `axo-aarch64-unknown-linux-gnu.tar.gz` |
| `x86_64-pc-windows-msvc` | `axo-x86_64-pc-windows-msvc.zip` (unsigned `NotSigned`; ships portable `axod.exe` host runtime only — Windows `axo` CLI port pending), `axo-setup-x86_64-pc-windows-msvc.exe` (unsigned per-user Inno Setup installer, not Authenticode signed) |

`SHA256SUMS.txt` and the release manifest are frozen in `stage`; GitHub Release
assets are exactly the archives above plus `SHA256SUMS.txt`. The manifest stays
in Actions artifacts. macOS pkg/dmg are built unsigned/adhoc in CI via
`tools/apple/installer/build_macos_installer.sh`; signing, notarization and
stapling remain a human gate. Linux `.deb`/`.rpm` are built candidate-mode via
`linux/packaging/build_packages.py --format all --candidate`, and the one-line
`linux/packaging/install.sh` is uploaded as `axo-install-linux.sh`. The Windows
per-user installer is built via `windows/installer/build.ps1` using the runner's
preinstalled Inno Setup; Authenticode signing remains a human gate. The
`@leostera/atxf` workspace package is built before JS/typecheck/Worker steps and
tested with Bun in `gates-atxf`.

## Safety boundaries

- CI artifacts are **unsigned / ad-hoc, not notarized**; release notes say so.
- `release.yml` never writes the production CDN and never touches
  `cdn/latest.json`. The canonical notarized Mac release remains
  `tools/release/publish.sh` (release worker flow).
- Publication runs only in the `release` environment (custom tag policy `v*`),
  only from the pinned `release.yml` tag-push run, and only after `preflight`
  confirms clean frozen `main`, annotated tag, successful source CI and the
  environment policy. Assets go to a draft first and are published only when
  complete and verified.
- No PR trigger: this project integrates directly to `main`.

## Operator runbook

1. Land the change on `main`; wait for `CI` to pass on that commit.
2. Verify the version in `config.json` and `Cargo.toml` agrees, and the
   `CHANGELOG.md` section exists.
3. From the actual clean primary `main` clone (equal to `origin/main`), create
   and push an annotated tag: `git tag -a v<version> -m "Axo <version>"` then
   `git push origin v<version>`.
4. Watch `Release`: `source` → native `build` matrix → `stage` → `apply`
   (GitHub Release draft → verify → publish).
5. Watch `Verify release`; it must pass for the GitHub Release to count as
   verified. For the production Mac/CDN release, follow the canonical
   `tools/apple/README.md` flow (sign, notarize, `tools/release/publish.sh`).
