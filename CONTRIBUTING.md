# Contributing to Axo

Thanks for your interest in Axo. The project is under active development, so behavior and internal interfaces can change. For larger changes, open an issue or discussion first to align on scope before investing in an implementation.

## Before you start

- Axo's native app, daemon, and iOS client are developed on macOS with Xcode.
- Axo uses native per-ecosystem toolchains: Cargo (workspace at `Cargo.toml`) for Rust, pnpm (`pnpm-lock.yaml`) for JavaScript/TypeScript/Workers/specs, and SwiftPM (`apple/Package.swift`) + XcodeGen (`apple/project.yml`) / `xcodebuild` for Apple apps. Install Xcode and its command-line tools for Apple development, and run `pnpm install --frozen-lockfile --config.strict-dep-builds=false` at the root. The Windows preview client uses the .NET SDK; see below.
- `config.json` holds the version, build numbers, bundle ids and minimum OS versions. Settings for your own Mac (your phone, whether to install on it) go in `config.local.json`, which git ignores. Automatic phone installation requires both `phone.install: true` and `phone.install_bundle_id: "dev.leostera.axo"`; installation consent never carries over to a different app identifier.
- Never commit API keys, OAuth secrets, signing credentials, personal session data, agent transcripts, or production configuration. Use local development fixtures and environment files, which should remain untracked.

## Build and test

For the Windows preview, follow [`windows/README.md`](windows/README.md) and run
`./windows/build.ps1 -Test`. It builds the Windows Rust targets with Cargo, the WPF client with
the .NET SDK, and the isolated process/IPC integration tests.
Windows-specific behavior lives behind platform entry points in the existing Rust crates;
the Mac implementation remains in `crates/axo-server/src/unix.rs` and `crates/axod/src/unix.rs`.

From the repository root:

```sh
pnpm install --frozen-lockfile --config.strict-dep-builds=false
node tools/rust/prepare.mjs        # fetches/patches pinned Cua checkout once
cargo test --workspace --exclude axo-sudo
pnpm run test:js
pnpm run test:spock
pnpm run test:apple                # swift test --package-path apple
pnpm run test:tools
./tools/apple/build_mac_app.sh     # builds, signs, packages and verifies dist/Axo.app
```

`./tools/apple/build_mac_app.sh` (or `pnpm run build:mac`) generates `apple/Axo.xcodeproj` with
XcodeGen (`apple/project.yml`), builds release `axod`/`axo`, bundles `@axo/pi-axo`, signs the Mac
app with your Apple identity for the team in `config.json` (ad hoc if you have none), writes
`dist/Axo.app` and `dist/Axo.app.zip`, and runs `tools/apple/package_test.sh`.

Narrow test runs to the area you changed, for example `cargo test -p axo-server`,
`pnpm --dir packages/pi-axo test`, or `swift test --package-path apple --filter AxoMacTests`.

Protocol models and scenario traces run with `pnpm run test:spock`. See
[Checking Axo's protocols](specs/README.md) for focused gates, bounds and how to investigate a
counterexample.

The iPhone UI tests compare screenshots with reviewed baselines (see `apple/AxoMobile/Snapshots/README.md`):

```sh
xcodegen generate --spec apple/project.yml --project apple
xcodebuild -project apple/Axo.xcodeproj -scheme AxoMobile -destination 'platform=iOS Simulator,name=iPhone 17' test -only-testing:AxoMobileUITests/AxoMobileUITests/testVisual
```

### Adding a dependency

- **npm:** add it to the package's `package.json` and run `pnpm install` at the root (it updates `pnpm-lock.yaml`).
- **Rust:** add it to the root `Cargo.toml` `[workspace.dependencies]` and the crate's `Cargo.toml`, then run `cargo check` to update `Cargo.lock`.
- **Swift:** add the remote package to `apple/Package.swift` (and `apple/project.yml` if used by an Xcode app target), then run `swift package resolve` in `apple/`.

Publishing the Mac app for `curl -fsSL https://axo.leostera.dev/install | sh` is its own step, from a clean checkout: `./tools/release/publish.sh` (or `pnpm run publish:mac`).

## Making a change

1. Start with a focused issue or proposal for changes that affect user-visible behavior, architecture, API contracts, or data handling.
2. Keep changes scoped and add or update tests for behavior that can be tested automatically.
3. Update the relevant documentation when setup, user behavior, APIs, or development workflows change. Treat `docs/` architecture notes and proposals as design records; check their status before assuming they describe shipped behavior.
4. Run the relevant checks and report any checks you could not run, including why.
5. Review your diff before submitting. Remove generated artifacts, local configuration, logs, screenshots, and personal data unless a reviewed visual baseline is intentionally part of the change.

## Pull requests and bug reports

A useful pull request includes:

- A short explanation of the problem and the chosen approach.
- The user-visible impact and any limitations or migration considerations.
- The tests and checks run, with results.
- Screenshots or a short recording for visual changes, after checking that they contain no personal or sensitive information.

For bug reports, include the affected platform, steps to reproduce, expected and actual behavior, and relevant sanitized logs. Do not attach Axo session files, Pi transcripts, credentials, or unredacted terminal output.

## Security issues

Please do not report suspected security vulnerabilities in a public issue. Contact the project maintainers privately instead. Include only the information needed to investigate, and avoid sharing real credentials or user data.
