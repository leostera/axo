# Axo

Axo is an agentic workspace for working with coding agents across your Mac, iPhone, and web browser. A Mac host runs agent and terminal sessions; Axo's native Mac app and companion clients let you work with those sessions from different surfaces.

> **Status:** Axo is under active development. Features, setup, and interfaces may change between releases.

Headless Linux and Windows hosts run the same Rust `axod` daemon and `axo` CLI. See
[`linux/README.md`](linux/README.md) and [`windows/README.md`](windows/README.md) for setup and builds.
Host downloads for macOS, Linux, and Windows are listed at [`/download`](https://axo.leostera.dev/download)
and as JSON at [`/api/downloads`](https://axo.leostera.dev/api/downloads), backed by the same
`latest.json` release pointer and per-artifact SHA-256/size integrity.

## What is in this repository?

- **Mac app and host** — `apple/AxoMac/` contains the native macOS app; `crates/` contains the Rust daemon and supporting crates. The host manages agent sessions, each in its own folder, and terminal panes.
- **Linux and Windows hosts (headless)** — `linux/` and `windows/` package and test the headless Rust `axod` daemon and `axo` CLI.
- **iPhone app** — `apple/AxoMobile/` contains the native iOS client and its UI tests.
- **Web client and service** — `packages/axo-web-app/`, `packages/axo-api-worker/`, and `sites/axo.leostera.dev/` contain the web app and its Cloudflare Worker deployment.
- **Shared protocols and Pi integration** — `packages/axo-api/`, `packages/pi-axo/`, and `schemas/` contain shared API types, the first-party Pi extension, and versioned schemas.

The Mac host owns local agent processes and terminal sessions. Remote clients communicate through the Axo service; they do not directly access the host's local files or terminal sockets.

## Setup and permissions

Axo guides you through Welcome → Setup → Connections → Ready. Setup checks this Mac’s actual permissions and explains what each enables; **Axo → Setup & Permissions…** and **Settings → Setup & Permissions** reopen the same checks. A small draggable-helper guide helps you add `axod` to the right System Settings list. Optional permissions can be skipped, unknown states are not marked allowed, and restarts always require confirmation. Connections automatically shows the local daemon and account-link status without running commands or changing Sessions. Linking an account is optional.

**Check for Updates…** opens a review window on the primary display with version details and release notes before you choose to install.

## Named Sessions (unreleased)

Agents can create a named Session in one call: `session_create({name:"axo: tests",like:"self"})`.
The optional name is saved before Pi starts and wins over automatic titles. Omit it to keep normal
Session numbering and automatic naming. Names use 1–80 UTF-16 units, with no surrounding whitespace
or control characters. Local/remote RPCs and native client APIs also accept `name`.

## Session timers

Inside an Axo Session, the MCP tools provide:

- `self({})` → `{sessionId}`, the calling Session's ID.
- `sendAfter({text, delayMs, sessionId?, delivery?})` → a timer record.
- `sendInterval({text, intervalMs, sessionId?, delivery?})` → a recurring timer record.
- `listTimers({})` lists your active timers; `cancelTimer({timerId})` cancels future firings.

The default target is self and delivery is `followUp`; `steer` and `turn` are also supported. Timers belong to the current daemon runtime: restarting axod loses them, closing sender/target cancels them, and waking after a delay does not replay missed interval ticks. Cancelling cannot retract a claimed or queued message. Scheduling returns admission, not a delivery guarantee. Existing agent prompt limits apply; an uncertain send stops recurrence rather than retrying it. Requires axod 84.

## Waiting for a decision

In Axo 0.125, pass `timeoutMs: 0` to the MCP tool `elicitation_create` to wait for a person without a deadline. The CLI equivalent inside an Axo session is `axo question ask --sid self --message "Run the full suite?" --wait-ms 0`. Omitting the option keeps the five-minute default. Computer-use approvals keep their own time limits.

You can close the web tab and answer later. Keep the calling process and daemon running. Closing the session, withdrawing the call or losing its connection can cancel the question. An external MCP client can also set its own deadline.

Axo Web records new confirmations and form answers alongside the session messages, including selected choice labels. The signed-in account can reopen them after a reload. Sealed inputs and URL prompts are excluded. Use sealed input for secrets.

## Command line

Axo.app ships the `axo` CLI. The installer sets up `/usr/local/bin/axo`; a downloaded app offers setup once on first launch. macOS asks for administrator approval only if needed. You can also use **Axo → Install “axo” Command…** or **Settings → General → Command Line**. Existing commands and shell profiles are never replaced. Once installed, app upgrades update the command too.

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
./tools/apple/build_mac_app.sh     # build, sign & verify dist/Axo.app + dist/Axo.app.zip
```

Experimental Linux daemon builds use `./linux/build_runtime.sh` and `./linux/check.sh`; see [`linux/README.md`](linux/README.md). On Windows, use `./windows/build.ps1 -Test -Run`.

## Project notes

The repository includes implementation notes, architecture records, and design proposals under [`docs/`](docs/). Those documents may describe work in progress; the README and contributor guide are the starting points for users and contributors.

## Contributing

Bug reports, questions, and focused contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a change. Do not include credentials, private session data, transcripts, or other personal data in issues or pull requests.
