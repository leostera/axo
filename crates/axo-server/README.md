# axo-server

The daemon itself (RFD0041): a task per open Session, the services beside them, the local JSON-RPC methods on `axod.sock`, the attach socket, and the relay adapter. The account-wide MCP server is hosted by `packages/axo-api-worker` at `https://axo.leostera.dev/mcp`; the local `axod mcp` stdio server was retired. `axo.apps.*` is the `axo-apps` extension, `axo.assets.fetch` the `axo-assets` one, and `axo.managed.*`/`axo.sessions.*` are the managed-agent and session-log services. The `axod` binary only parses arguments and calls `serve_ipc` (Unix) or `axo_server::windows::serve` (Windows).

It has no SQL outside its tests (that is `axo-store`, reached through `tokio-rusqlite`), and launches processes through `axo-pty` and `axo-agent`. Everything runs on one tokio runtime; blocking work runs on its blocking pool.

## Layout

| Module | Owns |
| --- | --- |
| `lib.rs` | `serve_ipc`: the server directory, PID file, socket, signal handling, relay startup, and `open_core`. `rpc_handler` assembles axod's methods from its extensions (`daemon`, `relay`, `sessions`, `remote`, `axo_apps::Apps`, `axo_assets::Assets`, `axo_questions::QuestionsExtension` and `axo_computer_use::ComputerExtension`); a method two of them register stops axod at startup |
| `core` | `Core`: what every part shares (store, events, catalog, registry, settings, viewport, the lifeline) and the services that are no one Session's: questions, computer use, the input key, assets, git state, other hosts |
| `session` | One Session's task: its panes, its agent (Pi, Codex, OpenCode or Claude Code), prompts waiting for that agent, its record (`session/record`), and agent events (`session/controls`) |
| `sessions` | What spans Sessions: the registry, restoring at boot, create, import, `/resume`, reopen, prompts, readiness, stopping |
| `agents` | Managed-agent and durable session-log services (`axo.managed.*`, `axo.sessions.*`), MCP protocol dispatch and session/agent history |
| `branch` | Conversation branches and fork plans (`axo.session.fork*`) |
| `timers` | Runtime timers for Sessions |
| `webviews` | Session webview/HTML asset storage (`axo.session.webview.store`) |
| `ai` | Host-side AI boundary; this Axo ships no local inference, so every `ai.*` request is refused |
| `catalog` | The open Sessions as a `watch` channel, written by each Session's task |
| `store`, `events` | The SQLite connection's thread; events on `broadcast` |
| `handlers`, `remote`, `ops` | Local methods, the account's `axo.remote.*`, and what both do |
| `attachments`, `event_stream` | The attach socket; pushed events |
| `relay_host` | `RelayHost` for the relay, and archived transcripts in the cloud |
| `peers` | Other hosts' Sessions on this one |
| `permissions` | The macOS privacy permissions (TCC) that Sessions need |
| `windows` | The native Windows named-pipe backend and its agents, relay, computer-use and transcript modules |

The runtime and attachment invariants, and what each `session` module owns, are in [`crates/axod/README.md`](../axod/README.md).

## Build and test

```sh
cargo build -p axo-server
cargo test -p axo-server
```

The end-to-end RPC tests against a real `axod` are the `conformance_*` and `rpc` test targets in `crates/axod` (`cargo test -p axod --test conformance_daemon`, etc.).
