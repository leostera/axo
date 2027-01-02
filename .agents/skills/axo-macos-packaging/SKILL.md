---
name: axo-macos-packaging
description: Build, validate, publish and deliver Axo's Finder-launchable Mac app. Use after any Mac app, bundled helper, or Pi extension change that affects the shipped app, when updating dist/Axo.app, and when publishing.
---

# Axo macOS packaging

Resolve paths from the Axo root (`../../..`). **`./tools/apple/build_mac_app.sh` (or `pnpm run build:mac`) puts the signed app at `dist/Axo.app`** (`dist.mac_app` in `config.json`) and archives it at `dist/Axo.app.zip`; run it after every validated Mac app, helper or Pi-extension change. Follow the [native app](../axo-macos-native-apps/SKILL.md) skill for structure and tests.

## The package

- One signed `dist/Axo.app` built from the `Axo` scheme in `apple/project.yml` (the `AxoMacMain` entry over the `AxoMac` library). It embeds `Contents/Helpers/axod` and `axo`, the Pi extension at `Contents/Resources/AxoPi/`, the vendored xterm-ghostty terminfo and the per-user LaunchAgent plist `dev.leostera.axo.axod.plist`. Vanilla Pi is an external runtime dependency.
- Signed with the team's Apple Development or Developer ID identity (`apple.team` in `config.json`), hardened runtime and secure timestamp; notarized separately via `tools/apple/sign_macos.ts`. Without a signing identity `tools/apple/sign_mac_app.sh` signs ad hoc, though launchd needs a real signature for the helper. App and helper share a team.
- The bundled `axod` and `axo` are compiled with `cargo build --release` and stripped via `tools/apple/strip_mac_app.sh`. Unstripped release binaries remain in `target/release/` for reading panic addresses with `atos`.
- Minimum macOS is `apple.macos_min` in `config.json` (14.0) for both executables; `tools/apple/package_test.sh` (run automatically by `build_mac_app.sh`) checks it, the build numbers, the team and the signature against config.
- `DaemonController` registers the LaunchAgent through `SMAppService` and restarts axod when its build number differs from the app's.
- **Bump `builds.axod` in `config.json` in its own commit every time anything axod runs changes (`crates/axod`, `axo-server`, `axo-relay` or any crate they use) before building the app.** Otherwise Axo keeps the running axod and the change never reaches the Mac. Bump `builds.mac` when a build should be told apart from the last one (always before publishing).
- **Every publish raises the semantic version's minor** (`version` in `config.json`: 0.1 → 0.2 → 0.3), as well as `builds.mac`, in one commit before `./tools/release/publish.sh`, which refuses an app whose version or build is not above the published one. The version is major.minor only. Every build keeps its own build number; About shows the semantic version, the commit hash and the build number.

## Build and verify

```bash
cd <axo-root>
cargo test --workspace --exclude axo-sudo
pnpm --dir packages/pi-axo test
swift test --package-path apple
./tools/apple/build_mac_app.sh
```

- `build_mac_app.sh` prints how the app was signed, embeds `AXOGitCommit` (the commit at `HEAD`), runs `tools/apple/package_test.sh`, and writes `dist/Axo.app` and `dist/Axo.app.zip`.
- For a delivered build, report the build number, `AXOGitCommit`, signature status and which test lanes ran.

## Publishing

`./tools/release/publish.sh` (or `pnpm run publish:mac`) uploads the signed, notarized app from a clean checkout to the `axo-cdn` bucket (`publish` in `config.json`), served at `https://axo.leostera.dev/cdn/latest.json`; `curl -fsSL https://axo.leostera.dev/install | sh` installs it on another Mac (see `sites/axo.leostera.dev/README.md`). Never copy the bundle to another Mac through a browser or AirDrop: it gets quarantined and translocated, and then it cannot register axod.

### Always publish and deploy safe changes

**Once a change is committed and validated, publish it and deploy everything else it touched, without waiting to be asked**, whenever it is safe. Leo uses the published app, so a change that is only in `dist/Axo.app` or only pushed hasn't been delivered. Don't stop at "Want me to publish?".

A publish is safe when all of these hold:

- The full lanes pass: `cargo test --workspace --exclude axo-sudo`, `swift test --package-path apple`, `pnpm run test:js`, `pnpm run test:tools`.
- You are in the main clone on `main`, the tree is clean (stash another Session's untracked files for the publish, then check they come back unchanged), and `HEAD` equals `origin/main`, with your commits pushed.
- No other Session is mid-publish or mid-way through a change that would ship half-done: look at `git log`, uncommitted files and recent transcripts. If one is, wait for it and say so, rather than shipping its work in progress.
- Nothing irreversible ships unreviewed: no destructive data migration, no protocol change that clients already in use can't speak, nothing Leo said to hold back.

Then:

1. Bump `builds.axod` in its own commit first if axod changed, and add a `CHANGELOG.md` entry that covers everything shipping since the last publish, including other Sessions' changes. Then either run `node tools/release/cut.mjs --version <next> --plan` and run it (or `--confirm v<next>`) from the clean primary `main` clone — it raises `version`/`builds.mac`, updates Cargo.toml/Cargo.lock, commits/pushes, waits for main CI, and pushes the annotated `v<version>` tag — or do those edits and commits manually, wait for CI, and create/push that annotated tag at the release commit before publishing.
2. Run `./tools/apple/build_mac_app.sh`, sign & notarize with `bun tools/apple/sign_macos.ts --mode release ...`, then run `AXO_NOTARIZED_ARCHIVE=... ./tools/release/publish.sh` and confirm `https://axo.leostera.dev/cdn/latest.json`. `publish.sh` refuses a commit without the annotated `v<version>` tag. Add signed, notarized `.pkg`/`.dmg` installers only with `tools/release/publish_installers.sh`; never advertise unsigned installer artifacts.
3. Deploy whatever else changed, following its own procedure: the phone app ([phone deploy](../axo-phone-deploy/SKILL.md)), and Workers or sites under the Cloudflare Access rules.
4. In your reply, give the version, the builds and the commit. If axod's build changed, say that updating restarts axod: turns in progress and terminal processes are lost, and Pi Sessions resume, with interrupted ones told they may continue.

If it isn't safe, don't publish: say what blocks it, and publish once it clears. Leo saying to hold a change, or only to try something locally first, overrides this until he says otherwise.

## Runtime safety

- Packaging and publishing are disk and CDN delivery: running Axo and axod keep their mapped code until Leo relaunches or updates. Never close, restart or signal discovered Axo/Axod processes yourself; a restart needs the user's direction.
- Do not run axod as root, and never touch the user's Axod state (`axo_server::default_server_directory()`), Pi transcripts, clipboard or Application Support state while packaging or testing. Tests use isolated fixtures.
- Do not run visual UI tests while the user's Axo is open; the runner refuses, and its safeguard must not be bypassed.
- Isolated component or fixture success does not prove ServiceManagement handoff, Finder launch, physical IME or notification delivery.
