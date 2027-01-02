# axod CLI (`axod`)

`axod` is the daemon's command-line entrypoint. On Unix it uses `clap` and delegates server startup to `axo-server`; on Windows it starts the native named-pipe backend in `axo-server::windows`. It does not implement daemon behavior or JSON-RPC itself.

```sh
axod [--socket <absolute-path>] [--server-dir <absolute-path>] \
  [--host-credentials keychain|files] [--relay-url <origin>]
axod --version
```

On Windows:

```sh
axod.exe [--server-dir <absolute-path>] [--pipe <\\.\pipe\name>] \
  [--codex <path-to-codex.exe>] [--relay-url <origin>]
```

On Unix, without `--socket`, the server uses `~/Library/Application Support/Axo/run/axod.sock`. Linux installations pass `--socket` explicitly (the `axo` CLI defaults to `~/.axo/server/axod.sock` on Linux, but the daemon's own default does not change). Without `--server-dir`, it stores `axo.pid`, `stdout.log`, and `stderr.log` under `~/.axo/server/`. It uses `HOME` when absolute and falls back to the current account's home directory when LaunchAgent environments omit it. The directory is private to the user; logs include timestamps, levels, and stable lifecycle event names, append across launches, and rotate to one `.log.1` backup on startup when larger than 10 MiB. `--server-dir` is useful for isolated tests and local runs. `--host-credentials` chooses where relay host credentials live: the login Keychain (default on macOS) or `0600` files under `<server-dir>/host-credentials` (default elsewhere, and required in isolated tests so they never write to the Keychain). `--relay-url` overrides `AXO_RELAY_URL`; remote relays require TLS and plain HTTP/WS is accepted only for loopback.

The PID file is diagnostic metadata, not a process-control mechanism: launchd remains the source of truth for service lifetime on macOS, and a forced kill may leave a stale PID file until the next successful start replaces it. On macOS, `SMAppService` registers the bundled executable as a per-user LaunchAgent; launchd owns its process lifetime.

## Crates

| Crate | Owns |
| --- | --- |
| `axod` | This binary (`axod`, `axo-askpass`, and test fixture binaries). |
| [`axo-server`](../axo-server/README.md) | The daemon: Session actors, agent adapters, managed agents/sessions services, extensions, local methods, attach socket, relay adapter, and the Windows named-pipe backend. |
| [`axo-store`](../axo-store/README.md) | The SQLite catalog: schema and migrations, and every database-only read and write. |
| [`axo-protocol`](../axo-protocol/README.md) | Wire types: IDs, layouts, records, typed RPC params/results and events, timers, elicitations and base64 terminal bytes. |
| [`axo-pty`](../axo-pty/README.md) | PTYs, launching children, the permanent output pump, attach protocol v2, and process teardown. |
| [`axo-vt`](../axo-vt/README.md) | The headless libghostty-vt terminal behind every shell's replay and `axo.terminal.screen`. |
| [`axo-agent`](../axo-agent/README.md) | Launching and supervising Pi, Codex, OpenCode and Claude Code, transcript locks, process identities, ATXF transcripts and activity. |
| [`axo-ipc`](../axo-ipc/README.md) | Newline-delimited JSON-RPC over the Unix socket, extension registration and caller verification. |
| [`axo-relay`](../axo-relay/README.md) | The Axo Cloud host relay: linking, host socket, transcript sync, peers, assets and remote dispatch. |
| [`axo-apps`](../axo-apps/README.md) | The `axo.apps.*` extension forwarding account script calls over the relay. |
| [`axo-assets`](../axo-assets/README.md) | The `axo.assets.fetch` extension for account assets. |
| [`axo-questions`](../axo-questions/README.md) | Elicitations and human answers. |
| [`axo-computer`](../axo-computer/README.md) | Embedded Cua computer-use allowlist and gate for macOS, Linux and Windows. |
| [`axo-computer-use`](../axo-computer-use/README.md) | axod's `request_input`, remote computer calls and filled-value redaction around `axo-computer`. |
| [`axo-cli`](../axo-cli/README.md) | The `axo` CLI binary. |
| [`axo-client`](../axo-client/README.md) | Shared Rust transport, catalog and viewport helpers for local clients. |
| [`axo-signin`](../axo-signin/README.md) | Loopback sign-in for services that only redirect to `localhost` (RFD0016). |
| [`axo-managed-agents`](../axo-managed-agents/src/lib.rs) | Pure domain model for `dev.leostera.mcp/managed-agents` and `dev.leostera.mcp/sessions`. |
| [`axo-seal`](../axo-seal/src/lib.rs) | Host input-key sealing for private form values. |
| [`axo-sudo`](../axo-sudo/src/lib.rs) | Ambient sudo askpass handling and the Linux sudo-input helper. |
| [`axod-loadtest`](../axod-loadtest/README.md) | `axod-loadtest --profile heavy`: load against an isolated axod; pass bar control-plane p99 < 10 ms. |

## Runtime and attachment invariants

- A durable pane ID is not a process identity. Each launch gets a daemon-local runtime ID; attachment output/detachment, Pi bridge metadata/activity, and resume requests are checked against that runtime. Late callbacks from a replaced process cannot modify its replacement.
- Axod is the single, permanent reader of every PTY it owns. Each shell has an output pump from spawn until its PTY reaches end of file; it feeds every byte into the shell's headless libghostty-vt terminal (`crates/axo-vt`), publishes `terminal.output`, and fans bytes out to every attachment. Shells never stall on a full PTY buffer because nothing is attached, and any number of clients can attach to one shell.
- Attach protocol v2/v3: the client writes `<shellId>\n` (v2) or `3:<shellId>\n` (v3); Axod replies with `u64::MAX` plus a rejection code, or with the replay length (big-endian `u64`), one `SCM_RIGHTS` message carrying the PTY master, then the replay and live output as raw bytes. v3 sends the server-captured rows and columns before the replay so clients parse it at the real grid. The replay is a VT snapshot of the shell's screen at the PTY's current size (modes, contents, scrollback, cursor, keyboard state, and any escape sequence in progress), at most 8 MiB; older scrollback is shed to fit. The descriptor is for input, resizing and termios/foreground queries only. Closing the socket detaches; end of file means the shell exited or the client fell more than 8 MiB behind (clients consult the catalog to tell which).
- Accepted terminal sockets explicitly use bounded blocking I/O, including on macOS where accepted sockets can inherit the listener's nonblocking mode. A failed or timed-out write ends the attachment, so a partial write never corrupts a live stream. Stalled clients release their attachment lease; idle attachments observe shutdown, client close and runtime replacement.
- Child wait failures are reported once per runtime and isolated from other children. An uncertain child remains represented; Axod does not infer completion or signal a possibly reused PID after losing wait ownership.
- Every Session has a folder (`initial_pwd`, `folder` on the wire) and opens with its agent pane on the left and a terminal on the right (one layout, written with the Session). `axo.session.create` takes a `folder`, or `like` another open Session to start beside it, or neither for the home directory (RFD0038). Axod opens no Session by itself, and closing the last one leaves none; a Session whose agent cannot start fails to be created and never keeps Axod from starting.
- Every launched agent inherits the lifeline pipe and exits when axod does, so no agent process outlives axod. An agent a previous axod left running (one that held its transcript writer lock at boot) is matched against the stored process identity, SIGKILLed, and started again as axod's child on the same transcript; a holder axod did not launch is never signalled, and its pane is unavailable.
- Each open Session is one task owning its panes, its agent, the Pi bridge link (when Pi runs) and the prompts waiting for it. Every change goes through its mailbox; slow work (launching an agent, agent commands, import, `/resume`) runs beside it and reports back, tagged with the runtime it was for, so late results never touch a replacement.
- Closing a Session or stopping axod stops its panes: SIGHUP and SIGTERM, then SIGKILL when the grace runs out (terminals 500 ms, Pi `axo_agent::pi::STOP_GRACE`). Restarting Pi asks it to shut down over its bridge, kills it after a grace, and starts it again.
- Only the intended agent child inherits its transcript writer lock across exec. The parent keeps close-on-exec set throughout launch so unrelated child processes cannot accidentally retain that lock. No transcript content is rewritten by these lifecycle operations.
- Local event subscriptions: each is an `axo.session.events.stream` connection, which axod pushes batches down as they happen and which ends the subscription when it closes. Events go out on a `broadcast` channel, so one client never stalls another or the relay. Catalog subscribers (`includeTerminalOutput: false`) receive catalog events only (`session.snapshot`, `session.removed`, `session.focus`, `shell.activity`, `relay.status`, `peer.sessions.changed`, `elicitation.*`, `daemon.ready`, `subscription.lagged`), never `terminal.output` or `pi.event`. Falling behind reports `subscription.lagged` and ends the stream; batches are ordered; initial snapshots go only to the new subscriber.
- `axo.shell.busy` reports whether closing a shell would interrupt work: the PTY foreground process group (`tcgetpgrp`) differs from the shell, or the agent pane is mid-turn. The foreground process name is a presentation hint only.
- `axo.session.reopen` (⌘⇧T, **Reopen Closed Session**) undoes a close: it reopens the most recently closed Session (`termination_reason = 'explicit_close'`, so not one whose shell exited) with the panes that closed with it. A pane closed on its own is archived as `pane_closed` and stays closed. Terminals start fresh in the Session's directory and Pi resumes its history. A Session that can no longer be reopened is skipped for the one closed before it; when none is left the error is `-32005`.
- A Pi that never completed a message never wrote its transcript (Pi creates it with the first message). Recovering such a pane, on restart or reopen, starts a fresh Pi on the same path. A transcript that disappears after messages is still refused, never replaced.

On start, Axod restores agents in order: first those its previous run recorded as mid-turn when it stopped (each is then prompted that it was stopped and may continue; see `stop_notice`), then those active in the last hour, most recent first. Older Sessions' Pis stay dormant (`Availability::Dormant`, `"dormant": true` on the wire) until the Session is wanted: a prompt from anyone, a client sizing or typing into that pane, or the Mac showing the Session (which asks for the restart). Dormant Sessions report `ready`.

Answering is not the same as ready: Axod answers once Sessions are restored, while the agents it started are still booting. It is **ready** once each of those agents has connected its bridge or died, or after 15 seconds whatever is still starting (`session/readiness.rs`). It then publishes one `daemon.ready` event, and `axo.daemon.health` answers `ready: true` from then on. The Mac app shows the terminal window only once Axod is ready.

These guarantees do not make a daemon restart transparent: restarting Axod still replaces its PTYs/processes. Automatic Pi recovery remains idle-only and non-forcing, and restoration can leave a pane unavailable when the original transcript or safe writer ownership is unavailable.

## Agents as clients (RFD0015)

Each Pi gets `AXO_SOCKET` (this socket) and `AXOD` (this executable) in its environment, and pi-axo provides the local structured bridge for its Session. The local `axod mcp` stdio server was retired in favor of the account-wide MCP server at `https://axo.leostera.dev/mcp` (available to agents through mcpfs `servers/axo/` when mounted). Agents can also use the local `axo` CLI when installed.

Local RPCs that remain available to authenticated callers include:

- `axo.session.catalog`: open Sessions plus the 1000 most recently archived, each with `piSessionFile`, so agents search transcripts with `rg`/`jq`. Side-effect free, unlike `axo.session.list`, which consumes the Mac's `/resume` focus.
- `axo.session.prompt { sessionId, text, delivery?, fromSessionId? }`: sends the bridge's `send` command through the Pi's bridge link (`axo_agent::pi::link`), on the one connection pi-axo's bridge serves; a Pi still starting queues up to 8. Remote prompts use the same path with `steer`. A prompt from an agent is headed `[From Axo Session N "Name"]`. More than 30 prompts a minute per sender, or 10 to itself, is `-32003`; not delivered is `-32004`.
- `axo.terminal.write { sessionId, shellId, text }`: types into a pane outside `axo.terminal.input`'s sequence. `axo.terminal.screen { sessionId, shellId, lines? }`: the last lines (default 200) of the pane's headless terminal as plain text.

A prompt on the socket that names no sender is the person's only from the signed Axo.app; from any other program it reaches Pi headed `[From a local program]` and shares one rate limit. A caller acts as a Session (sends as it with `fromSessionId`, owns timers, asks the person as its agent) only if it runs in that Session: one of its panes, or a process under one, which axod reads from the caller's process ancestry. Anything else is refused with `-32099` (RFD0073).

## Cloudflare host relay

The host uses `https://axo.leostera.dev` by default (override with `--relay-url` or `AXO_RELAY_URL`; plain HTTP/WS only for loopback). Axod attempts to connect automatically when linked and retries with backoff; **Settings → Remote Access** reports the actual relay connection state and lets you request an immediate retry. The host name is read from existing local host metadata (or the system hostname on first setup). On macOS there is no API URL or editable host-name setup in the app.

The daemon derives its stable host ID from its private session database and rotates the host generation at each daemon-process start. Once linked to an account, it connects to `/api/v1/accounts/<account-id>/hosts/<host-id>/daemon` over TLS, registers terminal-free session metadata, sends periodic heartbeats, and streams activity/output events without retaining them in Cloudflare storage. Pairing codes are redeemed at `/api/v1/host-pairings/redeem`. Local PTYs remain owned by `axod`; closing the Axo.app UI detaches the terminal view but does not stop the LaunchAgent or its PTYs. Restarting the daemon itself does stop those processes, after which Axod restores session records by starting replacement shells. The host reports its platform kind (`macos`, `linux`, or `windows`).

A failed Pi recovery is isolated to its pane: Axod stays available, retains the open Session and transcript, and reports the pane as unavailable. An unexpected Pi process exit also leaves the Session and Pi pane open-but-unavailable; it does not archive the Session or its sibling panes. **Settings → Agent → Automatically restart unavailable Pi sessions** retries recovery for each affected pane. Automatic retries are safe-only: Axod starts a replacement when the transcript lock is free, or asks the exact authenticated Pi bridge to shut down only if Pi reports idle. Busy or unresponsive Pi processes are never force-stopped automatically; their panes remain unavailable and Axo keeps retrying while the option is enabled. The pane's **Restart Pi** action remains an explicit, pane-scoped recovery: it first authenticates to the Pi bridge and requests shutdown. If that bridge is unavailable, the explicit restart may identify the exclusive transcript-lock owner, but only when the lock is held by one process group owned by the current user and led by `pi`. Axod then sends SIGTERM and, if necessary, SIGKILL only to that verified group. Axod acquires the original transcript lock before starting any replacement; it never overwrites the conversation history.
