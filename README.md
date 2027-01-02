# Axo

Axo is an agentic workspace for working with coding agents across your Mac, iPhone, iPad, Watch, and web browser. A host—macOS, headless Linux, or headless Windows—runs agent and terminal sessions; Axo's native apps and companion clients let you work with those sessions from different surfaces.

> **Status:** Axo is under active development. Features, setup, and interfaces may change between releases.

## Install

On macOS, run:

```sh
curl -fsSL https://axo.leostera.dev/install | sh
```

Host downloads for macOS, Linux, and Windows are listed at [`/download`](https://axo.leostera.dev/download)
and as JSON at [`/api/downloads`](https://axo.leostera.dev/api/downloads), backed by the same
`latest.json` release pointer and per-artifact SHA-256/size integrity. See
[`linux/README.md`](linux/README.md) and [`windows/README.md`](windows/README.md) for host setup and builds.
The Windows download ships the portable `axod.exe` host runtime; the Windows `axo` CLI port is pending.

## What is in this repository?

- **Mac app and host** — `apple/AxoMac/` contains the native macOS app; `crates/` contains the Rust daemon and supporting crates. The host manages agent sessions, each in its own folder, and terminal panes.
- **Linux and Windows hosts (headless)** — `linux/` and `windows/` package and test the headless Rust `axod` daemon; Linux archives also ship the `axo` CLI, `axo-askpass`, and `AxoPi/`.
- **iPhone, iPad, and Watch** — `apple/AxoMobile/` contains the universal iOS client and its UI tests; `apple/AxoWatch/` contains the Watch companion.
- **Web client and service** — `packages/axo-web-app/`, `packages/axo-api-worker/`, and `sites/axo.leostera.dev/` contain the web app and its Cloudflare Worker deployment.
- **Shared protocols and Pi integration** — `packages/axo-api/`, `packages/pi-axo/`, and `schemas/` contain shared API types, the first-party Pi extension, and versioned schemas.
- **MCP and mcpfs** — `mcp/` defines the MCP extension specs (managed agents, sessions, timers, terminals, computer use, projects); Axo's account MCP at `https://axo.leostera.dev/mcp` provides those capabilities plus elicitations, files, and MCP App widgets, and is mounted as `servers/axo/` in mcpfs.

The host owns local agent processes and terminal sessions. Remote clients communicate through the Axo service; they do not directly access the host's local files or terminal sockets.

## Setup and permissions

Axo guides you through Welcome → Setup → Connections → Ready. Setup checks this Mac’s actual permissions and explains what each enables; **Axo → Setup & Permissions…** and **Settings → Setup & Permissions** reopen the same checks. A small draggable-helper guide helps you add `axod` to the right System Settings list. Optional permissions can be skipped, unknown states are not marked allowed, and restarts always require confirmation. Connections automatically shows the local daemon and account-link status without running commands or changing Sessions. Linking an account is optional.

**Check for Updates…** opens a review window on the primary display with version details and release notes before you choose to install.

## Named Sessions

Create a named Session in one call with `axo session create --folder . --name "axo: tests"` (or pass `name` to the local/remote create API; account MCP `sessions_create` and `agents_create` also accept a name). The optional name is saved before Pi starts and wins over automatic titles. Omit it to keep normal Session numbering and automatic naming. Names use 1–80 UTF-16 units, with no surrounding whitespace or control characters.

## Session timers

Axo's account MCP (`https://axo.leostera.dev/mcp`, also available to local sessions through mcpfs `servers/axo/` when mounted) provides:

- `timers_create_after({text, delayMs, target?, delivery?, idempotencyKey?})` → a timer record.
- `timers_create_interval({text, intervalMs, target?, delivery?, maxFirings?, idempotencyKey?})` → a recurring timer record.
- `timers_list({...})` lists owned timers (metadata only); `timers_get({timerId})` reads one; `timers_cancel({timerId})` cancels future firings.

The default target is self for callers acting as a Session, and delivery defaults to `followUp`; `steer` and `prompt` are also supported. Timers belong to the current daemon runtime: restarting axod loses them, closing sender/target cancels them, and waking after a delay does not replay missed interval ticks. Cancelling cannot retract a claimed or queued message. Scheduling returns admission, not a delivery guarantee. Existing agent prompt limits apply; an uncertain send stops recurrence rather than retrying it.

## Waiting for a decision

Pass `timeoutMs: 0` to the MCP tool `elicitation_create` to wait for a person without a deadline. The CLI equivalent inside an Axo session is `axo question ask --sid self --message "Run the full suite?" --wait-ms 0`. Omitting the option keeps the five-minute default. Computer-use approvals keep their own time limits.

You can close the web tab and answer later. Keep the calling process and daemon running. Closing the session, withdrawing the call or losing its connection can cancel the question. An external MCP client can also set its own deadline.

Axo Web records new confirmations and form answers alongside the session messages, including selected choice labels. The signed-in account can reopen them after a reload. Sealed inputs and URL prompts are excluded. Use sealed input for secrets.

## Command line

Axo.app ships the `axo` CLI. The Mac shell installer sets up `/usr/local/bin/axo` (set `AXO_INSTALL_CLI=0` to opt out); a downloaded app offers setup once on first launch. macOS asks for administrator approval only if needed. You can also use **Axo → Install “axo” Command…** or **Settings → General → Command Line**. Existing commands and shell profiles are never replaced. Once installed, app upgrades update the command too.

```sh
axo session list
axo session create --folder . --name "axo: tests"
axo session prompt --sid <session-id> --message "Run the tests"
axo relay status
```

Use `--json` for scripts, `axo capabilities` for the generated command catalog, and `--help` on any group. See [`crates/axo-cli`](crates/axo-cli/README.md) for setup, deadlines, supported operations and safety boundaries.

## Development

Axo is developed on macOS using native toolchains: Cargo for Rust (`axod` and `axo`), pnpm/Node/Vite/CF for TypeScript and Cloudflare Workers, and SwiftPM + XcodeGen/xcodebuild for the Apple apps.

```sh
node tools/rust/prepare.mjs        # fetch & patch pinned third_party/cua
cargo test --workspace --exclude axo-sudo
pnpm install --frozen-lockfile --config.strict-dep-builds=false
pnpm run test:js                   # TypeScript packages + MCP specs/conformance
pnpm run test:spock                # Spock formal specs + Vitest trace conformance
pnpm run test:apple                # SwiftPM unit & daemon interop tests
pnpm run test:tools                # Apple/release tooling checks
./tools/apple/build_mac_app.sh     # build, sign & verify dist/Axo.app + dist/Axo.app.zip
```

Headless Linux host builds use `./linux/build_runtime.sh` and `./linux/check.sh`; on Windows, use `./windows/build.ps1 -Test`. See [`linux/README.md`](linux/README.md) and [`windows/README.md`](windows/README.md).

## Documentation

- [`docs/axo-cloud-provider.md`](docs/axo-cloud-provider.md) — Axo Cloud's OpenAI-compatible model gateway, model tokens, host setup, and per-account model policies.
- [`crates/axo-cli/README.md`](crates/axo-cli/README.md) — CLI setup, generated operations, and automation contracts.
- [`mcp/README.md`](mcp/README.md) — MCP extension specifications and SDK adapters.
- [`packages/pi-axo/README.md`](packages/pi-axo/README.md) — Pi integration, local widgets, and MCP App details.
- [`docs/rfds/`](docs/rfds/) — historical design records and proposals. They are kept as history and may describe older behavior.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — development setup, tests, and how changes are integrated.
- [`.github/RELEASE.md`](.github/RELEASE.md) — CI, tag, and GitHub release automation.

Architecture lives in the crate and package READMEs under [`crates/`](crates/) and [`packages/`](packages/).

## Contributing

Bug reports, questions, and focused contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before proposing a change. Do not include credentials, private session data, transcripts, or other personal data in issues.
