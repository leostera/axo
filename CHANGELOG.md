# Changelog

What changed in each published version of Axo. Every publish raises the minor version; the build numbers are the Mac app's and axod's.

## Unreleased

- Windows: bring back the desktop app, with a tray companion and Settings, and include it in the per-user installer. The installer starts `axod` and the tray app at logon.
- Windows: run Pi Sessions with a bundled Pi, without a separate install. Codex remains optional. Choosing a Pi model, Claude Code and OpenCode Sessions, the `axo` CLI, code signing and automatic updates are not available on Windows yet.

## 0.134 (Mac app build 403, axod 146, phone build 110 unchanged)

- Retry Axo Cloud `429`/`503` responses with backoff in the bundled `pi-axo` extension, so long model turns and Cloud rate-limit bursts recover instead of ending the Session.
- Mac app: drop the in-app and Dock mascot while keeping the menu bar icon, and remove the retired Squishy/Rubber physics surfaces and vendored Bullet/LiquidFun code.
- Add signed/notarized macOS installer packages (`.pkg` and `.dmg`) alongside the existing ZIP and `/install` shell installer, with a per-user host uninstall helper and gated public publication.
- Add Linux host packages (`.deb`/`.rpm`), the verified one-line `/install/linux` installer, and optional `latest.json` installer entries gated by `linux.allow_unsigned_packages`.
- Add the per-user Windows host installer (`axo-setup-<version>-<sha12>-x86_64-pc-windows-gnu.exe`) with `latest.json` schema support gated on Authenticode verification; Windows `axo` CLI port remains follow-up work.
- Cloud/web: per-account model policies in the Axo Cloud gateway, faster stale-while-revalidate provider catalogs, installable PWA/offline shell, and self-scoped stoppable MCP agents/supervisions.
- Update Mac app (build 403) and `axod`/`axo` CLI (build 146), including bundled `AxoPi`. Linux/Windows host artifacts are rebuilt with the new `AxoPi`; iPhone/iPad (`phone` build 110) and Watch are unchanged.
- Updating restarts `axod`: turns in progress and terminal processes are lost, and Pi Sessions resume with interrupted turns informed they may continue.

## 0.133 (Mac app build 402, axod 145, phone build 110 unchanged)

- Add turnkey Axo Cloud model provider support across `pi-axo`, `axo` CLI, and `axod`: `axo-cloud` is registered dynamically against `/inference/v1` (with optional provider-pinned entries), tokens can be managed with `axo models token create|list|revoke`, and `axo provider use axo-cloud|default` / `axo provider status` configure Pi's `models.json`/`auth.json`/`settings.json` plus axod's `model.provider` setting.
- New Pi Sessions on hosts configured with `axo provider use axo-cloud` launch with `--provider axo-cloud --model axo-auto/automodel` without hand-edited Pi config; existing Sessions keep their recorded model.
- Update Mac app (build 402) and `axod`/`axo` CLI (build 145), including the bundled `AxoPi` extension. iPhone/iPad (`phone` build 110), Watch, Linux and Windows artifacts are unchanged and not republished.
- Updating restarts `axod`: turns in progress and terminal processes are lost, and Pi Sessions resume with interrupted turns informed they may continue.

## 0.132 (Mac app build 401, axod 144, phone build 110 unchanged)

- Strip data-less Cloud image reference blocks (`{ type: "image", asset }`) in `axo-agent` (`PiForkHistory::write_child`) when forking Axo Cloud sessions to local Mac, Linux, or Windows daemons so native Pi never sends malformed `data: undefined` image blocks to Anthropic, OpenAI, Google, or Bedrock, while preserving inline base64 images, canonical `axo-asset:sha256:...` text lines, and a text fallback for image-only turns.
- Pair local daemon runtimes (`axod` 144, `axo` 0.132.0) with the already-live Axo Cloud multimodal attachment & clamped asset tool rollout (`d8b03655`) and Web image/SavedFile rendering (`faa3f87d`).
- Update Mac app (build 401) and `axod`/CLI (build 144); headless Linux (`starbase_2`) and Windows (`starbase_3`) daemons also pick up the `axo-agent` fork fix when updated. iPhone/iPad (`phone` build 110) and Watch are unchanged and not republished.
- Updating restarts `axod`: turns in progress and terminal processes are lost, and Pi Sessions resume with interrupted turns informed they may continue.

## 0.131 (phone build 110; Mac app 400 and axod 143 unchanged)

- Phone 110: Preserve the visible message and scroll position when loading earlier transcript history on iPhone and iPad, without jumping to the oldest message or cascading page loads.
- Render structured `axoOrigin` alive event and agent badges on iPhone/iPad, matching Web categories with expandable metadata and payloads; retain historical transcript fallbacks and ordinary human bubbles.
- Match native and web icons, tighten the left sidebar, and group tool calls into semantic, collapsible blocks. Keep archived sessions in their projects and show working/idle elapsed durations.
- Make mcpfs the first-class Integrations page on iPhone/iPad and show local mount health in Mac setup and settings. Retire legacy Apps and per-server sign-in UI; keep Activity Log on the account activity endpoints.

- Ask Axo on iPhone and iPad uses the account's always-online Axo Cloud host, even with no physical hosts online. Follow the same assistant across clients without removing older Mac conversations from history.
- Connect OpenAI/ChatGPT, Anthropic/Claude, Grok/xAI or Gemini in native Settings → Providers, using device sign-in, browser-code sign-in or an API key as supported. Inspect redacted connection status, test/disconnect providers, and choose a default cloud model and thinking level.
- Discover cloud models dynamically; missing provider setup has an inline Settings shortcut and refreshes automatically on return.
- Show agent purpose and current progress in session rows, project lists and conversation headers. Keep active turns working through delayed Ready updates and stop superseded thinking animations from disturbing scroll-follow.
- Update the Mac app and mobile app with its bundled Watch dependencies. Keep axod/CLI 143, Linux and Windows artifacts unchanged. Native Integrations align with the deployed RFD0104 web/API cutover; signing, publication and device installation remain separately gated by fresh artifact-bound approval, identity, provisioning, locks and companion safety.

## 0.130 (Mac app build 399, axod 143, phone build 104 unchanged)

- Keep interactive RPC replies responsive while syncing large session catalogs: isolate replies from bounded bulk sync traffic, allow only one outstanding handshake, and discard unsent or partial messages when their request times out or is cancelled.
- Give catalog handshakes 60 seconds, retry with capped exponential backoff and jitter, and limit informational transcript heads to avoid oversized manifests. Ordinary RPC timeouts stay short.
- Include the previously prepared lazy companion-terminal PTY fix: allocate terminals only on first authorized use and reap unattached idle shells without foreground work, preventing restored sessions from exhausting macOS PTYs.
- Include the MCP safety guards already live at `1a649563`: protect live project coordinators from deletion, validate project filtering, and reject unknown or invalid tool arguments.
- Update Mac app and headless Linux runtimes. Mobile and Windows clients, web and API are unchanged and are not republished.

## 0.129 (unpublished preparation; included in 0.130)

- Lazily spawn companion terminal PTYs in `axo-server` on first authorized attach/input instead of eagerly allocating OS PTYs for every restored or created session, preventing macOS 511-PTY exhaustion (`kern.tty.ptmx_max`), and safely reap unattached idle shells with no foreground command or child processes back to dormant.
- Added MCP & WebSocket safety guards in `axo-api-worker`: reject archiving/erasing live project coordinators across MCP (`agents_delete`, `sessions_delete`) and HostDO RPC paths, add validated `projectId` filtering to fleet `agents_list` (and precondition to `agents_delete`), and strictly reject unknown tool arguments and invalid status/cursor values (already live on `axo.leostera.dev` at `1a649563`).
- Mac app (build 398), `axod`/`axo` CLI (build 142), and headless Linux (`starbase_2`) are updated; iPhone/iPad/Watch (`phone` build 104), `axo.leostera.dev` web/API/relay (already live at `1a649563`), and Windows (`starbase_3`) are unchanged and not republished.

## 0.128 (Mac app build 397, phone build 104, axod 141 unchanged)

- Added Erlang/OTP-style agent supervision across `axo-api-worker`, `mcp/managed-agents`, and mobile coordinator role prompts (`agents_supervise`, `agents_unsupervise`, `agents_supervisions`, and `supervisor` on `agents_create` with automatic `[Supervision: completed|blocked|failed]` follow-ups).
- Removed the macOS floating bubble and unified Ask Axo with Apple Speech and open-mic dictation.
- Fixed macOS self-upgrade to avoid clobbering `.Axo.app.previous`, redirect transient backup/staging bundle paths to canonical `Axo.app`, and clean up stale backups on startup.
- Fixed premature idle/Ready status during active turns in web and cloud relay, kept live thinking sessions auto-scrolling without spurious Jump buttons or layout-shrink detachments, right-aligned session activity indicators, and fixed sidebar shortcut stepping and Cmd/Ctrl+K search toggle.
- Mac app (build 397), iPhone/iPad (build 104), and `axo.leostera.dev` web/API/relay are updated; `axod`/CLI (build 141), Linux (`starbase_2`), and Windows (`starbase_3`) are unchanged and not restarted or republished.

## 0.127 (Mac app build 396, axod 141)

- Axo, project coordinators and project sessions receive their roles separately from your messages. Project guidance stays editable in Project settings and is treated as user context.
- In Chat info, inspect the next assignment and the last one confirmed by the host. The book action on a sent message shows its recorded assignment when available.
- Project settings now has independent harness, model and thinking defaults for new coordinators and project sessions. Existing sessions keep their settings. Claude Code manages its own model.
- Pi loads the assignment directly on each run. Codex, Claude Code and OpenCode receive startup instructions to read the current assignment each turn. Update the host before sending to a project or the account assistant.

## 0.126 (Mac app build 395, axod 140)

- Ask Axo opens the same assistant from the web sidebar, Mac bubble and Mac menu. Sign in with the same account on both devices. Choose the host and agent when you send the first message.
- The assistant uses Axo MCP on its host to check project status, send work to a project's current coordinator and follow up on results.
- Hold Right Option on Mac and release to send a voice message. Change the shortcut, disable it or choose transcript-only delivery in Settings → General → Ask Axo. Global shortcuts require Input Monitoring.
- Web dictation can attach a recording when you select **Upload recording with transcript**. Both clients play voice messages in the conversation. The current agent adapters receive text and a WAV file attachment.

## 0.125 (Mac app build 394, axod 139)

- Agents can pass `timeoutMs: 0` to `elicitation_create` to wait for an answer or cancellation. Omitting the timeout keeps the five-minute default.
- Axo Web shows answered questions and selected choices alongside the work that prompted them. Sealed inputs and URL prompts stay out of history.

## 0.124 (Mac app build 393, axod 138)

- In Axo Web, fork a Pi conversation at a committed message, backtrack, or edit and resend a text prompt. Follow forks inline and restore earlier versions without changing files on disk.
- The daemon verifies the requested transcript prefix, checks tool boundaries and leaves pending prompts behind. Cross-computer forks require a compatible destination.
- Manage computers, including pairing and renaming, in Settings → Machines. The sidebar identity opens that page directly.

## 0.123 (Mac app build 392, axod 137)

- Fixed Pi sessions wedging permanently in `starting` on daemon restart: `axo-agent` now preserves and logs `Record::ProtocolError.message`, retries transient `awaiting_authentication` timeouts up to 5 times with backoff, and emits `AgentEvent::LinkFailed` so `axod` terminates and cleanly restarts wedged unbound Pis instead of leaving zombie processes.
- Eliminated restart thundering-herd bridge auth timeouts by bounding concurrent Pi launches in `axod` (4 permits with wave stagger under contention), raising `BRIDGE_AUTH_TIMEOUT_MS` in `pi-axo` from 5s to 15s, and processing unauthenticated `authenticate` frames immediately without queueing behind `commandQueue`.
- Allowed `axo session recover` (`restart_unavailable`) to recover provably wedged `starting` Pis whose link task has exited, and allowed `wake()` (on prompt or wake) to restart unexpectedly exited `Unavailable` sessions.
- Mac app, `axod`/`axo` CLI, `AxoPi`, and headless Linux (`starbase_2`) are updated; `axo.leostera.dev` web/API/relay, Windows, iPhone/iPad, and Watch are unchanged and are not republished.

## 0.122 (Mac app build 391, axod 136)

- Added ambient kernel-verified `SUDO_ASKPASS` (`axo-askpass` helper + `~/.axo/server/shims/sudo` + macOS `zdotdir` bootstrap) across macOS and Linux sessions so unexpected `sudo` prompts inside running shells or agent commands pause cleanly, raise an HPKE-sealed password card on Mac, Web, and iPhone, and hand the zeroized password directly to verified `/usr/bin/sudo` without ever exposing secrets to the PTY, agent, or cloud relay.
- Direct invocation of `$SUDO_ASKPASS` without a verified root setuid `/usr/bin/sudo` parent and private pipe/socket stdout is rejected at the kernel boundary with zero output and no elicitation card; Ctrl-C or command exit immediately withdraws the pending card.
- Mac app, `axod`/`axo` CLI, `axo-askpass`, and headless Linux (`starbase_2`) are updated; `axo.leostera.dev` web/API/relay, Windows, iPhone/iPad, and Watch are unchanged and are not republished.

## 0.121 (Mac app build 390, axod 135)

- Fixed `axod` relay deadlock when resolving MCP elicitations: `axo.elicitation.resolve` now executes immediately instead of queueing behind serial `HostRequest::Call`, and `axo.remote.mcp` runs on bounded concurrent tasks (64 permits).
- Fixed Protocol 3 `HostClients.resolve()` in `axo-api-worker` to forward MCP form-mode `content`, and redesigned Web `FormCard` and `UrlCard` styling.
- Added native standard MCP `form` (`requestedSchema` flat primitives) and `url` (`https://`) elicitation support across `AxoProtocol`, `AxoClient`, Mac (`QuestionsPanel`, `BubbleConversation`), and iOS (`FormElicitationCard`, `UrlElicitationCard`, `PhoneWorkbench`).
- Migrated all build/test/release workflows to native Cargo, pnpm, SwiftPM, and XcodeGen toolchains (removing Bazel) and dropped Linux GTK4 / Windows WPF desktop UIs while keeping headless hosts.
- Mac app, `axod`/`axo` CLI, and `axo.leostera.dev` web/API/relay are updated; iPhone/iPad source updated (`phone` build 99); Windows, Linux, and Watch are not republished in this Mac cut.

## 0.120 (Mac app build 389, axod 134)

- Fixed `agents_create({ sessionId })` session composition so attaching live Pi compute to a freshly created log-only session persists its `pi_bridge_socket_path` immediately instead of requiring an `axod` restart.
- Mac app and `axod`/`axo` CLI are updated; `axo.leostera.dev` web/API/relay, Windows, Linux, iPhone/iPad and Watch are unchanged and are not republished.

## 0.119 (Mac app build 388, axod 133)

- Added standard MCP elicitation tool (`elicitation_create`) across `axod` and `https://axo.leostera.dev/mcp` (plus `/mcp/elicitations` profile), matching MCP `ElicitRequestParams` / `ElicitResult` (`form` + `url` modes) and strictly backed by human-only `core.questions` with `Asker::Agent` provenance.
- Evolved `dev.leostera.mcp/managed-agents` with session composition (`Agent.sessionId`, `Agent.emoji`, and `agents_create({ sessionId, emoji })` attaching live compute to existing log-only or archived sessions) plus lifecycle/configuration tools `agents_update`, `agents_wake`, `agents_models`, and `agents_configure` (51 tools live on `/mcp`).
- Retired the local `axod mcp` stdio server (`crates/axo-mcp`, `axo.mcp.open`, `axo.session.brief`, `AxoMcp` harness injection) and shrunk `packages/pi-axo` down to the thin Pi↔`axod` harness bridge (~10,000 net LOC removed).
- Mac app, `axod`/`axo` CLI, and `axo.leostera.dev` web/API/relay are updated; Windows, Linux, iPhone/iPad and Watch are unchanged and are not republished.

## 0.118 (Mac app build 387, axod 132)

- Implemented reusable MCP server protocols (`dev.leostera.mcp/timers`, `dev.leostera.mcp/terminals`, and `dev.leostera.mcp/computer-use`) end-to-end across local `axod mcp` and account-wide `https://axo.leostera.dev/mcp` (plus focused profile endpoints `/mcp/timers`, `/mcp/terminals`, and `/mcp/computer-use`).
- Added 20 typed tools across the fleet (`timers_{create_after,create_interval,list,get,cancel}`, `terminals_{list,create,write,read,resize,signal,close}`, and `computer_{capabilities,list_apps,list_windows,get_window_state,screenshot,act,run_steps,request_input}`) plus the `terminal://{terminalId}/screen` MCP resource template, preserving owner/scope isolation, zero-payload timer metadata, human-only computer-use confirmation gates (with no bypass fields), and receipt-only out-of-band credential input.
- Mac app, `axod`/`axo` CLI, and `axo.leostera.dev` web/API/relay are updated; Windows, Linux, iPhone/iPad and Watch are unchanged and are not republished.

## 0.117 (Mac app build 386, axod 131)

- Standard MCP Elicitations (`elicitation/create`, form and URL modes): added `form` (`requestedSchema` flat primitive JSON Schema, max 16 fields) and `url` (strict `https://`) modes across `axo-protocol`, `axo-questions`, `axo-mcp`, `axo-relay`, `axo-server`, `AxoProtocol`, `axo-api`, `axo-api-worker` (including third-party MCP client interactive SSE `onElicit`), and `axo-web-app` (`FormCard`, `UrlCard`), preserving human-only consent.
- Standard MCP Apps (`io.modelcontextprotocol/ui`) + MCP Resources & out-of-band File Uploads (`dev.leostera.mcp/file-uploads`): added JSON-RPC 2.0 `postMessage` host bridge in `axo-api` and dual-protocol `WidgetFrame` in `axo-web-app`, `io.modelcontextprotocol/ui` + `listResources`/`readResource` in `mcp-client`, and `resources/list`, `resources/templates/list` (`axo://assets/{sha256}`, `ui://axo/widget/{sha256}`), `resources/read`, and `files_upload_prepare` / `files_list` / `files_delete` on `https://axo.leostera.dev/mcp`.
- Added reusable MCP server protocol specifications, Zod v4 / JSON Schema 2020-12 bundles, and schema tests under `mcp/{timers,terminals,computer-use}/` (`dev.leostera.mcp/{timers,terminals,computer-use}`).
- Mac app, `axod`/`axo` CLI, Linux runtime (`starbase_2`), and `axo.leostera.dev` web/API/relay are updated; Windows, iPhone/iPad and Watch are unchanged and are not republished.

## 0.116 (Mac app build 385, axod 130)

- Durable session logs over MCP (`dev.leostera.mcp/sessions`): drafted the RFC 2119 specification, Zod v4 / JSON Schema 2020-12 bundle, and Spock formal model (`specs/sessions/mcp-sessions.spock`), and implemented all 14 `sessions_*` tools across `axod`, `axo-mcp`, and `https://axo.leostera.dev/mcp`.
- Host-level session log algebra backed by SQLite v11 (`session_metadata`, `session_idempotency`) and Pi JSONL transcripts: `sessions_list`, `sessions_get`, `sessions_create` (log-only, zero compute), `sessions_read`, `sessions_append` (CAS `expectedHead` + `requestId` idempotency), `sessions_delete` (`archive` | `erase`), `sessions_fork`, `sessions_merge` (`append` | `squash`), `sessions_rebase`, `sessions_redact`, `sessions_translate` (`canonical` | `pi-jsonl` | `markdown`), and `sessions_search`.
- Account-wide fleet `/mcp` adds K-way distributed keyset pagination for `sessions_list`, fleet fan-out for `sessions_search`, cross-host `sessions_merge` and `sessions_rebase`, plus `sessions_share` and `sessions_unshare` backed by `AccountShares` (`/s/<shareId>/<slug>`).
- Mac app, `axod`/`axo` CLI, Linux runtime (`starbase_2`), and `axo.leostera.dev` web/API/relay are updated; Windows, iPhone/iPad and Watch are unchanged and are not republished.

## 0.115 (Mac app build 384, axod 129)

- Account-owner visibility for `dev.leostera.mcp/managed-agents`: authenticated account-owner MCP tokens (default `agents:manage` OAuth scope and existing sessions) now see and manage all accessible sessions across every owned Mac (including UI-created sessions), while keeping human-only `input_required` consent strictly `Principal::Person` and preserving per-client isolation under `scope=agents:own`.
- Distributed K-way keyset pagination for fleet `agents_list` (`f1:` per-host frontier cursors, at most `limit` items fetched per Mac per page, exhausted hosts marked `"done"` and skipped) and O(N) partial-selection pagination in `axod`, scaling cleanly to 10,000+ active agents.
- Account-owner offline inbox queueing in KeystoneDB without write-on-read ownership fan-out, and aligned fleet `agents_list` `status` schema enum with `AgentStatus`.
- Mac app, `axod`/`axo` CLI, and `axo.leostera.dev` web/API/relay are updated; Windows, Linux, iPhone/iPad and Watch are unchanged and are not republished.

## 0.114 (Mac app build 383, axod 128)

- Account-wide fleet MCP endpoint (`POST https://axo.leostera.dev/mcp`) with full MCP OAuth 2.1 PKCE discovery/registration/consent (`/.well-known/oauth-*`, `/oauth/{register,authorize,token}`), `hosts_list` discovery, `file://<host>/<path>` workspace routing, and `<host>:<id>` composite IDs across all owned machines.
- KeystoneDB `0.4.0` durable offline agent inbox and `deliveredAt` read receipts (`sites/axo-keystone` private RPC Worker bound via `env.KEYSTONE`): queues `agents_prompt` atomically while a Mac is offline (32/agent cap, zero-drift colocated `qlen`, cancel-before-pickup without setting `deliveredAt`), drains FIFO on reconnect with `deliveredAt` read receipts, and wakes `agents_submission({ waitMs })` via zero-poll `subscribe()`.
- Web app memory and switching performance: O(1) tail-first session switching, bounded warm-session LRU, and elimination of background churn.
- Upgraded Spock CLI, `vitest-spock`, `spock_trace`, and `tear_spock` to `v0.17.0` and added formal verification for the durable offline inbox (`specs/agents/durable-inbox.spock`).
- Mac app, `axod`/`axo` CLI, and `axo.leostera.dev` web/API/relay are updated; Windows, Linux, iPhone/iPad and Watch are unchanged and are not republished.

## 0.113 (Mac app build 382, axod 127)

- Managed agents over MCP (`dev.leostera.mcp/managed-agents`, RFD0101): `axod` now serves the 8 `agents_*` tools with durable SQLite v10 submission/owner tracking, `"turn"` / `"followUp"` / `"steer"` / `"interrupt"` delivery, cancellation tombstones, archiving, multi-harness support (`pi`, `codex`, `opencode`, `claude-code`), MCP `2026-07-28` `server/discover`, and `io.modelcontextprotocol/tasks`. Replaces legacy `axp` and the old `session_{create,prompt,catalog}` MCP tools.
- Remote Streamable HTTP MCP endpoint + OAuth discovery on `axo.leostera.dev` (`POST /api/v1/account/hosts/:host/mcp`) forwarding opaque `axo.remote.mcp` frames through the relay with per-token `Principal::Remote` isolation.
- Spotlight ranking for Axo Sessions: adds title-level `axo <name>` / `<name>` / folder aliases, user-ownership flags, recency dates, status-based ranking hints, and `NSUserActivity` engagement donations so Axo matches rank above browser suggestions.
- Mac app, `axod`/`axo` CLI, and `axo.leostera.dev` web/API/relay are updated; Windows, Linux, iPhone/iPad and Watch are unchanged and are not republished.

## 0.112 (Mac app build 381, axod 126)

- Opening a Session that already has a terminal attached brings that terminal forward instead of opening another one, from the panel (⌥Space), the menu, Spotlight or a question's notification. Windows Axo opened come back exactly; for `axo attach` typed into a terminal app with several windows, that app comes forward. If no terminal is attached, a new Ghostty window opens as before.
- Mac only. Windows, Linux, iPhone/iPad, Watch and web are unchanged and are not republished.

## 0.111 (Mac app build 380, axod 125)

- `axo attach`, `axo resume`, the attach picker and opening a Session from the panel or Spotlight now attach immediately. Axo no longer asks you on a device before a terminal on the same Mac attaches to one of its open Sessions.
- The Sessions window is now a Spotlight-style panel, centered on the main screen. Press ⌥Space anywhere, click the Dock icon or use the menu to see recent Sessions with their status. Type to find one, or press Return when nothing matches to start a new Session named after what you typed. ⌘Return always starts a new one, and clicking elsewhere closes the panel.
- New Sessions started from Axo.app (the panel, the menu or Spotlight) always start in your home folder. `axo --name=<name>` names the Session bare `axo` creates.
- Unchanged: an agent inside one Session still cannot attach to another, attaching never answers your questions, and risky actions still ask you on an Axo device (RFD0100).
- Mac only. Windows, Linux, iPhone/iPad, Watch and web are unchanged and are not republished.

## 0.110 (Mac app build 379, axod 124)

- Axo.app is now a menu bar companion. Work happens in your own terminal with `axo`, `axo attach` and `axo resume`; the app no longer draws terminals. It keeps approvals, setup and permissions, Settings, Remote Access pairing and updates, plus a Sessions window.
- Press ⌥Space anywhere to find an open Session by name, folder, ID or emoji, or start one in a folder you already work in. Return opens it in Ghostty. Spotlight finds the same Sessions and folders (names and folders only, never conversation content).
- Local models are gone: the llama.cpp, MLX and Core ML helpers and their resources are no longer shipped, and `ai.*` requests are refused. Computer use now asks you about every action its risk filter flags.
- The download drops from about 82 MB to about 21 MB, and the app from 246 MiB to 52 MiB on disk. Building it no longer compiles GhosttyKit.
- No longer in the Mac app: renaming, closing and reopening Sessions, other Macs' Sessions, choosing Codex or Claude Code for a new Session, cloning from GitHub, pins, sidebar grouping and automatic Pi restarts. Sessions, transcripts and downloaded model files are untouched.
- Mac only. Windows, Linux, iPhone/iPad, Watch and web are unchanged and are not republished.

## 0.109 (Mac app build 378, axod 123; Linux preview)

- `axo resume` returns to the latest open Session created in exactly the current folder, without creating another or silently reopening archived history. Same-second creations are ordered correctly, independently of last activity.
- `axo attach` without an ID offers a bounded fuzzy picker over open Sessions' names, titles, IDs and folders. Selection and resume retain scoped approval on an Axo device; cancellation restores the terminal and creates nothing.
- `axo session import <path>` copies a Pi JSONL transcript into a new Session in this folder and attaches. `--json` or redirected output imports without attaching. Relative paths, symlinks and spaces work; invalid headers or entries fail before a Session starts, and source files are preserved.
- `/axo-import` now hands an attached external terminal to its imported conversation. The original Session, agent and history survive. Only the exact importing terminal's process grant moves; unrelated GUI focus, child processes and agents cannot redirect it or gain human-answer authority.
- Checked event subscriptions authenticate both sockets before sending requests. Existing queue bounds, nonblocking I/O, signal handling, raw-mode restoration and no-replay behavior remain in place.
- Mac bundle/CLI and the full Linux GTK/Ghostty/CUDA runtime are affected; unchanged Windows, iPhone/iPad, Watch and web clients are not republished or restarted.

## 0.108 (Mac app build 377, axod 122; Linux preview)

- Type `axo` in an external terminal to create an Axo-managed Pi Session in that directory and attach immediately. No picker, native window, competing daemon or separate agent runtime. Existing CLI commands remain available.
- Ctrl-] then d, closing the terminal or terminating the CLI detaches without stopping the Session. Replay, live output, terminal resizing and suspend/resume use the daemon's existing PTY. `axo attach <session-id>` reconnects after scoped approval on an Axo device.
- Explicit terminal creation grants attachment only to that new Session's creating process. Ordinary background Session creation grants none; existing unsigned-outsider regressions remain intact. Attachment permission never grants human-answer authority or descendants. Signed Mac clients authenticate axod before sending requests; old daemon contracts fail before Session creation. Noninteractive/JSON and implicit nested starts fail without mutation.
- New Linux PTY masters are nonblocking before sharing, matching Mac ownership. Bounded forwarding and input-progress deadlines keep blocked programs from trapping the client; unread agent-intended keys are discarded with notice rather than replayed into the parent shell.
- Complete private media conformance fixtures and snapshot only complete fake-Pi JSONL records. Script-gate unit tests use explicit fake host guards, retaining production lock/preflight checks and adding a closed-guard regression.
- Mac bundle/CLI and the full Linux GTK/Ghostty/CUDA runtime are affected. Windows, iPhone/iPad, Watch and web are unchanged and are not republished or restarted for this update.

## Web: automatic links (2026-12-07)

- Plain HTTP/HTTPS URLs and `www.` addresses are clickable in live conversations and shared-session pages. Sentence punctuation stays outside the link; code and math remain literal, and explicit links do not contain nested links.
- Web only. Native app builds and the Mac download remain unchanged.

## 0.107 (Mac app build 375, axod 120; Linux preview)

- Closing or replacing a Mac terminal surface no longer waits for an unread input queue to drain. New macOS PTY masters are nonblocking before they are shared with Ghostty; child programs retain blocking standard streams and input errors stay visible.
- Mac and Linux peer listings preserve another host's workspace metadata without checking that foreign path on the local filesystem. Snapshot files and view locks run off the shared async workers, so a slow peer read does not strand health, brief and catalog requests.
- An older running Axo cannot register or restart a helper from a bundle replaced on disk. It stops waiting for its old helper build and offers to finish updating the app instead; Sessions and the newer daemon are left running.
- Daemon health rechecks now detect build changes. A healthy newer daemon takes precedence over stale launchd failure state, including before initial registration, so opening an older app does not silently replace it.
- The mismatch screen offers Update Axo rather than a daemon downgrade. Relaunches keep the installation destination across the swap and refuse a missing or wrong-build frontend.
- Add mismatch and replacement-race regressions to the mandatory release gates. An unavailable optional remote cache can be bypassed by running the same gates locally, without skipping tests.
- The Linux preview carries the shared peer-read fix while preserving its full GTK/Ghostty/CUDA runtime. iPhone/iPad, Watch, Windows and web behavior are unchanged; those deliverables are not republished or restarted.

## 0.106 (Linux and Windows previews, axod 118)

- Refresh the native Linux and Windows builds from the current shared core. These remain platform previews, not full Mac feature parity.
- Linux's full GTK runtime bundle keeps the matching desktop, Ghostty, daemon, CLI and helpers together, with complete file hashes, source/backend provenance and redistribution notices. CUDA stays explicit; headless and CPU test builds cannot silently replace an installed CUDA desktop runtime.
- Linux model downloads use the correct native file-size command while retaining exact-size/hash verification and resumed downloads. Native smoke tests preserve terminal ownership checks; serialized relay checks retain the real heartbeat with an explicit bounded suite budget.
- Windows file attachments can be up to 5 GiB. Copies stream through a bounded buffer into complete, content-hashed local snapshots, so queued messages retain their original files without loading them into RAM. Videos remain local file references for Codex, not inline images or public uploads.
- Repair Windows native test/build integration for the current relay cancellation contract and wait for queued attachment turns before starting the next fixture turn. The explicit headless lane retains native Rust, ConPTY, DPAPI, relay and fake-Codex checks; it reports that desktop/computer-use checks were not run, without changing the production security guards. Failed builds cannot retain a stale installable manifest.
- Mac, iPhone/iPad and production web behavior are unchanged; their existing releases are not republished or restarted for this update.

## 0.105 (Mac app build 373, axod 117; iPhone and iPad build 98; web)

- Files can be up to 5 GiB (was 100 MiB). Web, iPhone/iPad and the Mac upload anything over 100 MiB in 32 MiB parts that resume after a dropped connection, read from disk rather than memory, and the cloud verifies the whole file's SHA-256 before storing it.
- The 10 GiB per-account storage cap and the 256 MiB per-account share cap are gone. The 10,000-file, 1,000-share and 30-shares-an-hour limits remain.
- Shared videos up to 5 GiB each publish instantly: a share pins the account's stored video instead of copying it. Unpublishing still stops public reads at once; deleting the private file no longer breaks a live share. Images and widgets keep their 32 MiB copy budget; a share holds up to 32 media.
- Agents can attach files they make: Pi's new `attach` tool stores a file from the Session folder privately and records it in the conversation, so `/axo-share` can include it (still only after the person approves that share).
- Large prompt attachments reach the Mac without a fixed 5-minute deadline: downloads fail only when they stop making progress.

## iPhone and iPad build 97 (0.104)

- The + menu's Photos picker now offers videos as well as pictures. Picked videos upload unchanged (MOV or MP4) with a first-frame preview, and can be shared with `/axo-share` like videos attached from Files. Videos from Files get a preview too.
- Videos still upload with the generic file type that installed Macs accept; the filename marks them as video, and sharing verifies the bytes before publishing.

## 0.104 (Mac app build 372, axod 116; web)

- Shared conversations retain MP4, WebM and MOV video attachments, including video-only turns and account-script file results. The public viewer has native playback and seeking controls, no autoplay, and original-file downloads when a codec cannot play.
- Both sharing modes include videos unchanged; approval explicitly warns that frames, audio and embedded metadata are not redacted. Default text redaction includes video filenames.
- Videos are verified, immutable, share-owned copies. Every full, ranged and HEAD read checks live membership and revocation; videos, images and widgets share the existing 32-asset/32-MiB budget. Missing or unsupported selected videos fail visibly.
- Downloadable ATXF retains share-scoped video resources (assistant attachments use valid ATXF 0.1 links and resource metadata). Private asset wire types stay compatible with older clients; no mobile installation is needed for unchanged iPhone/iPad build 96.

## 0.103 (Mac app build 371, axod 115; web)

- Shared conversations retain recorded reasoning and image attachments, including image-only turns and tool-result pictures. Long recorded reasoning is preserved without truncation and unfolds as one readable block.
- Images are immutable, share-owned copies that work without sign-in. Both sharing modes include images unchanged; approval explicitly warns that image pixels and embedded metadata are not redacted. Default text redaction includes recorded reasoning and image filenames.
- Downloaded ATXF transcripts retain recorded reasoning and share-scoped image links. Shared images and widgets share the existing 32-asset/32-MiB budget, ownership, complete-copy, idempotency and revocation safeguards; missing media fail visibly instead of disappearing.
- Mobile views are unchanged; iPhone/iPad build 96 does not require another installation.

## 0.102 (Mac app build 370, axod 114; iPhone and iPad build 96; web)

- `widget` replaces the agent-facing `webview` tool. New widgets have public `/w/<hash>` links; historical private assets stay private. Standalone widgets fill the viewport with only a small floating **Built with Axo** badge.
- Widget guidance covers responsive phone/tablet/desktop layouts, light/dark contrast, keyboard/touch accessibility and reduced motion. Drawing code can read `window.axoWidget.environment` and receive live `axo:environment` updates.
- `/axo-share --no-redact` shares the ordinary conversation view without redaction-model calls and preserves immutable copies of its widgets. The existing redacted default explicitly omits widgets rather than claiming their code/data was scrubbed. Both modes require a person-approved public publication.
- Sharing progress, approval, cancellation, errors and the final Open/Copy link now appear in web and iOS conversations. Interrupted publication is reconciled read-only by operation ID, never blindly published twice.
- Shared widgets remain readable without sign-in or private-asset access; account ownership, byte quotas, complete-copy-before-publication, idempotency and revocation checks apply.

## 0.101 (Mac app build 369, axod 113; web)

- Fix `webview` uploads: the Pi extension now calls axod's API socket, not its own control bridge. Invalid or unrelated RPC replies are refused explicitly.
- Interactive page links remain on the page after Cloudflare encodes the asset identifier, instead of returning to the last conversation.
- Release gates now exercise the registered tool over separate sockets and click sandboxed pages inline and on their standalone route.

## 0.100 (Mac app build 368, axod 112; iPhone and iPad build 95)

- Adds sandboxed interactive pages to web and mobile chat. The Mac tool's socket wiring is corrected in 0.101.
- Once dictation is set up, the iPhone/iPad microphone starts before the speech model loads. Speak for up to ten minutes; reaching the limit keeps the words as a draft.

## 0.99 (Mac app build 367, axod 111)

- Fork a synced Pi session onto another Mac without a transcript-size cutoff. The destination copies history through the confirmed final entry; an incomplete copy is refused rather than shortened.
- Includes the more legible Mac Fork and Retry Fork buttons from build 365.

## 0.98 (web)

- Web chats and shared sessions typeset LaTeX equations inline (`$…$` or `\(…\)`) and in display blocks (`$$…$$` or `\[…\]`). Copying a reply keeps its original Markdown.

## 0.97 (web)

- Codemode uses a code icon instead of the generic tool icon in web chats and shared sessions.

## 0.96 (web)

- Markdown tables wrap to fit when possible. Wide tables scroll within the message with a visible scrollbar.

## 0.95 (web and mobile build 93)

- Web and iOS chats show when the agent compacts context, hits the context limit, or runs out of provider quota, without hiding earlier messages.

## 0.94 (web and mobile build 92)

- Desktop web dictation runs multilingual Parakeet v3 in the browser. iPhone and iPad use English Parakeet v2 on-device, including recordings received from Watch. Model downloads do not upload recordings.

## 0.93 (Mac app build 365, mobile build 91, axod 109)

- Answer pending web requests directly in their chat. The global inbox remains available.
- Make Fork and Retry Fork legible on Mac, iPhone and iPad with a shared contrast-tested AxoKit button.

## 0.92 (Mac app build 364, axod 108)

- Wake a dormant local Pi session without sending a prompt using `axo session ping --sid <session-id>` or the `session_ping` codemode tool. Pinging an already-running session is a no-op.

## 0.91 (Mac app build 363, axod 107)

- Edit host-local agent guidance in Settings → Agent → System Prompt or `~/.axo/agent/SYSTEM_PROMPT.md`. Both edit the same Markdown file; a blank file keeps Axo’s defaults.

## 0.90 (Mac app build 362, axod 106)

- Axo’s injected guidance now opens by explaining that a user may override it by explicitly accepting a confirmation or elicitation for that specific override.

### 0.89 candidate (Mac app build 361, iPhone build 89, axod 105)

- In an existing Pi chat, choosing another host asks whether to fork the conversation there. The fork copies history, not files, and opens idle; the original session stays on its host. If the source folder does not exist on the destination, choose a folder there instead.

## 0.88 (Mac app build 360, axod 104)

- Fork an open local Pi session into an independent conversation in the same folder with `session_fork({})` or `axo session fork --sid <session-id>`.

## 0.87 (Mac app build 359, axod 103)

- Tools and plugins define which operations request confirmation instead of the session prompt requiring it for every send.

## 0.86 (Mac app build 358, axod 102)

- Archived sessions now keep their transcript on the Mac after the relay acknowledges the upload.

## 0.85 (Mac app build 357, axod 101)

- Tapping anywhere on the iPhone or iPad message box starts typing; its buttons still do their own thing.
- Host, Agent and Model pills are as wide as their contents, truncating only very long names.

## 0.84 (Mac app build 356, axod 100)

- Keep the mobile composer controls fixed. On iPhone, a running chat shows its read-only host and agent above the conversation; iPad keeps them in the composer.
- Show the machine or OS icon beside each host in the new-chat picker.
- Style Markdown links with an underline on iPhone, iPad and web.

## 0.83 (Mac app build 355, axod 99)

- New-chat model catalogs come from the selected host and agent, even with no chats open. Pi, OpenCode and Codex support model selection; Claude Code’s advertised model aliases are browse-only in Axo. Existing chats still use their live catalogs. Browsing does not send a prompt.
- Model selections are scoped to host and agent. Web and mobile wait for the new Session to confirm the requested model before sending their first message; a failure leaves the draft intact.
- Use shorter visible composer pills without reducing their tap area.
- Keep Add on the left of the composer toolbar and group the other controls on the right, including on iPad. Existing Sessions show read-only Host and Agent badges; the Host badge includes the machine icon. Both remain selectable when starting a new Session.

## 0.82 (Mac app build 354, axod 98)

### Changed

- iPhone, iPad and web composers show Host, Agent, Model and Thinking as separate controls on one bottom toolbar. Host and Agent explicitly start a new Session rather than moving the current one; original drafts remain with their Session. Model and Thinking change independently without sending.
- Session metadata names the actual coding agent when known; older metadata remains unknown rather than being mislabeled Pi.
- The Mac Settings window is titled “Settings”. The permission guide uses Axo’s icon while still dragging the real installed axod executable, not a proxy app.
- Added a read-only permission-owner inspection tool. Permission checks continue reporting macOS’s real decision; this update does not reset grants or claim the Developer Tools denial is resolved.

## 0.81 (Mac app build 353, axod 97)

### Added

- Pi Sessions expose native `/reload`, `/compact`, `/name`, `/model` and `/thinking` controls in client slash menus. These invoke SDK actions rather than becoming model prompts; reload retains command-ID replay protection across bridge replacement. Agent-specific catalogs remain separate.

### Fixed

- Full phone/Watch companion builds retain the canonical sandbox push entitlement. The signed archive gate now requires APNs, preventing a Watch update from dropping existing iPhone/iPad notification capability.

### Changed

- Web and iPhone/iPad slash menus use compact command-left, description-right rows. The complete bounded command catalog is scrollable instead of stopping after eight web results; keyboard selection stays visible, with Home/End navigation and retained composer focus.
- Public Mac archives now require Developer ID Application signatures, Hardened Runtime, secure timestamps, a stapled app ticket and Gatekeeper acceptance. Local development fallback is no longer sufficient to publish.
- Reusable Apple release gates, signing and in-place installation helpers live under `tools/apple/`, with source-bound build evidence, private run state, explicit approval inputs and one-attempt fences.
- Organized Watch conversation rows, session selection and voice controls into focused views. Refreshed Watch grouping regressions and documented simulator builds and the explicitly approved account-based companion cutover, retaining legacy data and keys without claiming legacy credential migration.

## 0.80 (Mac app build 352, axod 96)

### Added

- Mac Zen mode hides the sidebar and its divider completely. Toggle it from View, the command palette, or ⌃⌘Z. Leaving Zen restores the previous expanded/collapsed sidebar preference.

### Fixed

- Native sidebar status markers no longer pulse or animate between row positions. Pinning and regrouping update rows instantly, and mobile indicators are keyed to their conversation.
- Host-local pinned Sessions start with axod even when old, wake if already asleep, and recover unavailable agents without restarting running work. Pinning does not send a prompt, reopen a closed Session, or make another device’s pins authoritative.
- An Active conversation stays in Active while being viewed on Mac, iPhone/iPad and web. Opening an Earlier conversation does not promote it; changing conversations or leaving the view releases retention. Grouping and focus tracking continue in Mac Zen mode.
- Unread conversations can remain in Earlier on Mac, iPhone/iPad and web. Reading one or marking all read no longer moves old conversations out of Active. Removed the obsolete keep-unread-active setting without resetting read markers or other preferences.
- OpenCode and Codex Sessions start again while a Pi Session is open. Their servers were stopped as soon as they started, and OpenCode reported that its server "did not say where it listens".
- Claude Code's replies appear in Axo's conversation again. Claude Code 2.1.327 writes its reply to disk only after it reports the turn finished, so Axo kept only the prompt.
- Codex and OpenCode can use Axo's tools from the moment they start. Their servers connect to Axo before they are ready, and those first calls were refused.
- Claude Code Sessions in a folder Claude does not trust yet wait for you to answer Claude's trust question in its terminal and show as needing you. Prompts sent meanwhile are held and sent once you trust the folder, instead of being typed into the question, whose default answer exits Claude.
- Mac ⌘W closes the focused Settings, Getting Ready or other auxiliary window instead of requesting a close of the globally selected terminal pane. Terminal panes keep their existing busy-close confirmation; modal questions cannot close panes behind them.

## 0.79 (Mac app build 351, axod 95)

### Fixed

- Interrupted Pi work continues after managed restarts using the installed Pi’s supported hidden-message API. The runtime notice stays out of human chat rows; Stop, queued human work and uncertain-action safeguards remain unchanged. No private Pi SDK patch is required.
- Session title-setting is callable through codemode, without a separate tool declaration. Naming guidance covers first requests, materially changed focus and hidden restart turns.
- Typed mobile drafts and recognized speech are checkpointed locally per account and restored for review after relaunch, never automatically sent. Final transcript handoff does not duplicate words; another microphone tap cannot overwrite an unconsumed transcript. Cancel still discards the recording, not typed text. Attachments and raw audio are not newly persisted.

## 0.78 (Mac app build 350, axod 94)

### Fixed

- New-chat agent discovery retries transient read failures automatically with capped backoff instead of asking the person to tap Retry.
- Concurrent checks share one request; cancelling a view’s waiter does not cancel the underlying discovery. Checks stop when leaving the draft, disconnecting, suspending or signing out.
- Fresh results are reused briefly for the same host generation and account credentials. Host/connection changes restart discovery automatically; unsupported hosts show an update hint instead of an endless retry button.

## 0.77 (Mac app build 349, axod 93)

### Fixed

- Removed terminal-only and untitled placeholder question cards from phone, tablet and web conversations. Real answerable questions and approval requests remain; hidden placeholders are never automatically answered or skipped.
- Pi’s logo has a proper intrinsic size in native agent menus instead of appearing as a tiny four-pixel mark.
- New-session drafts and ongoing dictation survive host and agent changes. A Send already being finalized becomes a reviewable draft if its destination changes, rather than sending to the newly selected host or agent.

## 0.76 (Mac app build 348, axod 92)

### Added

- Reply directly to a single non-secret text-input request from an iPhone or iPad notification. The native Reply → Send action requires unlocking and checks the complete current destination before sending encrypted input.
- Passwords, codes, forms and incomplete previews still open in Axo. Replies are never automatically retried after uncertainty, and answering elsewhere clears the notification.

## 0.75 (Mac app build 347, axod 91)

### Fixed

- Coding-agent pickers show each agent’s logo and only the supported, runnable agents discovered on the selected host. Loading, failed checks and empty results no longer masquerade as a complete list of choices.
- Agent availability is host-scoped, refreshed when changing hosts, and excludes private executable paths from relay responses.
- Linux and Windows hosts use their OS marks in native and web host controls; known Macs retain hardware-specific icons. Mac peer-host menus now receive operating-system and hardware metadata too.
- The authenticated account access and short-code host linking from 0.74 are unchanged.


## 0.74 (Mac app build 346, axod 90)

### Changed

- Signed-in account clients can answer requests immediately: no phone hub, device enrollment, QR bootstrap or per-computer client approval.
- Computers still work locally without login. Connect a host to the account and relay with the existing short linking code.
- Private-input forms stay encrypted for the host but no longer require manual fingerprint confirmation. The authenticated account service is the chosen authorization boundary.
- Removed device-management settings, enrollment onboarding, QR mailboxes, management grants and the daemon's device allowlist gate. Existing sign-ins, host credentials, keys and app data are retained.
- Notification Yes/No actions use the current authenticated account session without accessing a device signing key. Full-request checks, expiry, stale-host checks and cross-client retraction remain.
- Local signed-app/daemon authentication, agent-versus-person boundaries, immutable updates and Apple identity preservation remain unchanged.


## 0.73 (Mac app build 345, axod 89)

### Added

- Phone-led QR linking: Profile → Linked Axos → Link another Axo opens the camera. A private, expiring code binds the recipient's actual key; the phone asks Allow / Don’t allow and transfers verified input keys through an encrypted channel.
- The signed Mac app can connect through native Cloudflare sign-in without copying a host-pairing code, then show the QR used to bootstrap a pairing phone. Existing sign-in, approval keys and device identities are retained.
- Pairing phones have explicit, per-host management authority. Newly linked responders cannot silently manage more devices. Scoped unlinking and durable consumed-grant records prevent stale grants from undoing revocation.
- New Sessions can choose an installed coding agent, including the newly integrated Codex, Claude Code and OpenCode adapters.

### Fixed

- Answering a request retracts its notifications across connected clients. Native background retraction uses silent pushes with route-scoped cleanup and a reconnect fallback; iOS may delay background delivery.
- The web bell is disabled when there are no requests and closes when the last request settles. Desktop notification preferences live in regular Settings.
- Native notification cleanup retries after the fresh-alert grace interval rather than leaving a skipped alert indefinitely.

QR UI initially ships on signed Mac and native iPhone/iPad clients. Linking terminology and host types are platform-neutral; a trusted Linux/Windows bootstrap and browser candidate UI are separate platform work, not account-login trust fallbacks. This release does not replace Watch identities, enable production APNs or submit apps to a store.

## 0.72 (Mac app build 344, axod 88)

### Added

- Pi shows the agent’s own questions as a bold heading, full description and keyboard-selectable Yes/No list. Other-device answers dismiss the prompt. Protected computer-use and secret-input approvals remain on the trusted app/device path.
- Elicitations accept a separate, optional short title. Notifications and Pi use it as their heading; all request details remain in the message. Existing callers need not supply a title.
- Agent socket calls are bound to their owning Session. Local socket trust, device allow-listing, confirmed input keys, keyed secrets, revoked-credential handling and sign-in leases strengthen the person/agent boundary. New remote approval devices must be allowed in Mac Settings → Devices; no device is silently trusted.
- Update archives gain exact size/SHA-256 integrity checks before extraction. Older apps cannot silently downgrade a newer daemon.
- Development iPhone/iPad notifications open their originating conversation. Inline requests use a neutral, flat layout, always show their full message, and have right-aligned actions. Informational updates use the distinct, bounded `codemode.notify` tool. No Watch identity replacement, production APNs or App Store submission is included.

### Fixed

- Mobile approval-key restoration fails closed instead of replacing an unavailable or damaged existing identity with a new key. Preserve existing software identities; only simulators may create new software keys. Token replacement updates the Keychain item instead of deleting the old credential before a potentially failing write.

- Mobile attachments are separate, spaced previews without filename/size labels. Upload spinners sit over desaturated images, which regain color on success; exhausted uploads show a retry overlay, and tapping a preview reveals its remove cross. Transient failures get three bounded attempts, then require an explicit retry; original bytes stay in memory only until success/removal. Removal cancels work, late completions cannot resurrect files, and moving an uploading draft between hosts no longer strands it. Uploads never automatically send a message.
- Remove the mobile chat-list mode selector and folder layout. Pinned / Active / Earlier is now the only layout, regardless of any old saved mode; Earlier folding and selected-chat visibility are unchanged.
- The mobile composer rests as a smaller, inset single-row island and smoothly expands into the existing two-row editor on focus. One persistent text view preserves focus and composition; drafts, attachments and open menus stay expanded, with no changes to voice or delivery semantics.
- Keep the selected chat visible and highlighted when Earlier or its folder is collapsed, or a row limit would hide it. Show the conversation name in the header.
- Remove fake screen corner masks, black borders and private display-corner lookup. Request controls belong to the active pane’s header instead of floating across displaced layers; compact header controls no longer use oversized material discs.
- Use Macs only for a nonempty collection of positively identified Apple hardware; mixed or unknown collections say Hosts, with generic/server icons instead of a guessed MacBook.

### Added

- Canonical sandbox push is working on the owned iPhone and iPad, with native permission/token callbacks, durable dispatch, rotation/revocation fencing and conversation-linked notification taps. Production push and Watch app replacement remain out of scope.
- Completed the development iPhone/iPad identity transfer while preserving sign-in, preferences and the existing iPhone approval key. Original source apps and both Watch installations remain untouched; bounded transfer journals, exact-role checks and signing preflight prevent silent credential replacement.
- Apple distribution preflight checks signing scope, exact-key restoration and sandbox push entitlement. No certificate replacement, production APNs or app submission is performed.
- Conversations pinned on their host Mac are exempt from axod's idle timeout and idle-count limit. Pins on other clients do not count; there is no synchronization. Unpinning restores ordinary sleep eligibility on the next scan.
- iPad keeps conversations beside a collapsible sidebar: chats by default, swipe right inside the sidebar for connected hosts on their left, and swipe back or tap Back to chats without navigating the conversation or losing its draft. Wide transcripts and composers share a centered readable column; Command-N, Command-K and Command-backslash cover creation, search and sidebar visibility.
- iPad Apps uses the web-style adaptive card grid with search, connection-status and category filters. Sidebar safe areas match the pane background, and footer controls sit closer to the container edges without reducing their hit targets.
- On iPad, Apps opens in the main detail pane, including when reached from Settings; selecting a conversation restores its draft. Chat info opens as a nonmodal trailing pane, keeping the composer interactive. Browsing Apps retires pending Send admission without changing the selected conversation or sending later on return.
- Mobile Settings becomes a grouped-card directory with account identity, live connected-app status, and dedicated Appearance/Chats pages. iPad uses a contained form sheet; existing preferences and app connections are preserved, and sign-out requires confirmation. Reference screenshots inform the design, not unsupported product capabilities.
- Choose a model and its supported thinking level in a new mobile draft, using a read-only catalog reported by the selected host. Confirm availability and configuration before its first prompt; failures preserve the same chat and draft for explicit retry. No existing Pi is reconfigured or restarted. Empty hosts without a reported catalog show an actionable limitation rather than guessed models.
- AxoMobile is one universal iPhone/iPad app, replacing the AxoPhone source modules and build targets. Regular-width windows show chats beside the conversation; compact windows retain the phone's layered navigation. iPad supports all orientations, with shared drafts, voice and approval behavior. Owned iPhone/iPad development installation and preservation have been validated; Watch identity migration and store distribution remain separate rollout steps.

## 0.71 (Mac app build 342, iPhone build 54, axod 86)

### Added

- Ship the iPhone improvements as an in-place update of the existing phone/watch/widget identities, preserving the current container, token service and trusted-device key. The new canonical phone identity and AxoMobile/iPad migration remain separate rollout work.

- Stage the canonical Apple identity: `dev.leostera.axo` for Mac/iPhone, `.watch` for watchOS and `.watch.complications` for its widget. Update phone Keychain configuration and development-profile names. Profile detection now checks team and explicit app identity; automatic installation requires an exact bundle-ID consent pin. This does not install apps, migrate an existing phone container/trusted key, enable APNs, or configure distribution signing; those remain gated rollout steps.
- A global Requests bell/inbox on web and iPhone, plus a local-request bell on Mac. Connected person clients see requests independently of the selected Session; answering removes them across connected clients. Desktop notifications use existing permission (web has explicit enable), private generic previews and inbox-only clicks. This does not add APNs/Web Push or account-wide native Mac sign-in.
- Mac Settings → General → Updates has an opt-in “Automatically install updates” toggle. Enabled copies check every minute while running and awake, verify and install published releases, then restart without per-release confirmation. Updates can interrupt terminals/Pi processes. Disabling revokes pending installs; committed replacements finish handover. Failed attempts back off for 15 minutes; skip/remind and manual review remain available. Off by default.
- Pre-set a Session’s name at creation: `session_create({name, folder?, like?})` or `axo session create --name`. Local/remote APIs and native clients accept the optional name, persisted atomically before Pi starts. Explicit names remain visible over automatic Pi titles and survive restart; omitting the name preserves existing behavior.

### Fixed

- Web reconnect no longer locks local navigation and drafting. Cached routes are consumed once instead of forcing you back to the startup chat; you can browse saved chats, edit drafts, dictate and choose a Mac while connecting. Send needs fresh live metadata, not a completed history refresh, and queues behind unseen work while the preview is stale. Reconnecting never automatically submits drafts; stale cached Stop/interaction controls stay blocked.
- Web Jump to latest/new message now instantly reveals the entire held backlog, fetches unseen records, and snaps to the actual bottom without smooth scrolling. Later catch-up and live updates remain unanimated for that visit; the jump control is available during animated replay even while following the bottom. Superseded opens cannot replace the newer snapshot.
- Recording → Yes → Send no longer interrupts the question or the approved run. Web/iPhone wait for in-flight same-Session answers; failed answers keep the words in the draft. Shared daemon admission queues ordinary Send behind runs that asked the person, including sends from another device. Dedicated Stop remains available; a stale/unconfirmed Stop does not silently release protection.
- Web queued messages stay at the bottom as agent output arrives, rather than becoming fixed in the middle of the transcript. Receipted messages return to normal conversation order, and new-output indicators still work above a waiting queue.
- iOS Session history no longer gets stranded loading after chat switches or cancelled opens. Stale responses cannot replace a newer request, and live records/progress arriving during the first page are retained rather than acknowledged and discarded.
- iOS Session search accepts fuzzy title/folder matches, ranked by match quality then recent activity; an empty search shows recent chats.
- Streaming replies leave the reader in control while touching, dragging or coasting through conversation history.
- Active iOS dictation prevents auto-lock and restores the previous setting when recording stops. Lock/background/audio interruptions and finalization failures retain recognized words in the original chat’s draft, never automatically sending them. This preserves recognized text through suspension, not raw audio or drafts after process termination.

### Tests

- Add held-answer dictation, three-client inbox/notification, expiry/replay, stalled-legacy fanout, subscription ownership, native notification-race and fresh-simulator inbox regressions. Web/Worker typecheck gates now run the no-emit compiler check by default.
- Add request-ownership, cancellation, buffered-live/reset, fuzzy-ranking, scrolling and dictation regressions. A fresh, owned iOS simulator checks fuzzy search/navigation and a stable historical row during streaming; physical-device audio/lock behavior still needs verification.

## 0.70 (Mac app build 341, axod 85)

### Changed

- Name the Session timer listing/cancellation tools `listTimers({})` and `cancelTimer({timerId})`, matching `sendAfter` and `sendInterval`. Both remain scoped to the calling Session; cancellation stops future sends, not messages already admitted or queued.

### Improved

- Add SDK-gated, message-free recovery after managed Pi restarts and graceful axod restarts. Idle/stopped agents stay stopped, new prompts win, and reconnects do not repeat recovery. **Requires a Pi build exposing `resumeTurn`; current unmodified Pi cannot use this feature.** The SDK source patch is in the repository, not automatically installed. The old fabricated restart prompt is removed; unsupported hosts refuse recovery rather than inventing a message.
- Strip local/debug native symbols from the Swift app and embedded frameworks, and maximally strip standalone helper executables before signing. Required dynamic exports remain intact; unstripped build outputs remain available separately. MLX’s full Metal kernel library remains byte-for-byte unchanged.

## 0.69 (Mac app build 340, axod 84)

### Added

- Runtime-only Session message tools: self returns the calling Session ID; sendAfter and sendInterval schedule attributed agent messages, with timer listing/cancellation, shared prompt limits, bounded capacity and no missed-tick bursts. Timers are lost on axod restart and cancelled when sender or target closes. Requires axod 84; admitted messages cannot be retracted.
- Copy Session ID in the expanded and collapsed Session context menus, alongside Copy Session Info. Copies just the right-clicked Session’s UUID, for local and remote Sessions.

### Fixed

- Temporarily unknown permission results no longer erase acknowledgements of existing limitations. Only a confirmed recovered check can become a newly revoked issue later.
- Transient terminal-attachment timeouts and busy/disconnected transports retry with a finite backoff instead of leaving a live Pi’s pane permanently unattached. A Retry Terminal action reopens only the transport, never restarts Pi or replays input; retired panes cannot adopt late attachments. Handshake timeouts are described as timeouts rather than raw “resource temporarily unavailable” errors.
- Sleeping Pi Sessions show a quiet gray sidebar dot and a sleeping accessibility label, rather than sharing a live ready agent’s green marker. Attention and unavailable states retain priority.

### Tests

- Added 15 Session-timer tests covering protocol parsing, ownership, capacity, attributed delivery, shared rate limits, recurring cancellation, restart loss and retained ownership after uncertain receipts. All 82 Bazel test targets pass.
- Added 12 setup regressions covering actual control/viewport bounds at small and full-height sizes, hidden installed-command buttons, connection failure/recovery and coalescing, daemon restoration, account-link decoding, notification callback/deadline arbitration and acknowledgement recovery.
- Layout assertions use an opt-in fixture observer and hidden native windows; no OS privacy grants, visible-window automation or live app restarts are needed.

## 0.68 (Mac app build 339, axod 83)

### Improved

- Setup prefers a taller window for the complete permission checklist and a compact window for other steps. Smaller displays retain scrolling with a visible hint, intact rounded viewport corners and a named summary that jumps to unchecked items.
- Connections automatically checks the local daemon and account status. Account pairing is optional and opens the existing Remote Access settings; there is no manual connection-test button or pairing prerequisite for local Sessions.
- Settings defaults to a wider, taller resizable window. Command-install buttons disappear when the command is installed.

### Fixed

- The native update window keeps its intended width and height across checking, current, failure and available-update states, rather than adopting SwiftUI’s unconstrained ideal size.

## 0.67 (Mac app build 338, axod 83)

### Fixed

- Setup stays within a bounded native window instead of expanding to SwiftUI’s unconstrained content height. Navigation remains visible; the permission list scrolls inside the window.
- Foreground startup and upgrade handovers can present setup before Axo becomes active. Background/login launches remain quiet until activation.
- Requesting an Automation permission no longer replaces unrelated permission rows with transient prompt-time results. Only the requested row waits for macOS; one fresh check follows completion, and earlier in-flight replies are discarded.
- Added real-window layout, foreground-startup and in-flight permission-request regressions. This release changes only the Mac app; axod remains build 83.

## 0.66 (Mac app build 337, axod 83)

### Added

- Guided Axo setup: Welcome → Setup → Try Axo → Ready, with Axo’s own artwork, native appearance and quieter success colors. Existing users can open a focused repair checklist from the Axo menu or Settings → Setup & Permissions. Optional access never blocks terminal-only use.
- Live background-service, Accessibility/input-control, screen recording, Developer Tools, protected-file, Finder/System Events Automation, notification and CLI checks. A floating file-backed guide opens beside System Settings for dragging the actual axod helper into the correct list. Unknown or quiet delivery is never shown as fully allowed; no privacy resets, captures or implicit daemon restarts.
- One explicit setup flow replaces independent startup permission/CLI offers. Notifications inspect existing authorization rather than producing another first-use prompt. OS requests are explicit; only signed Axo.app may ask the daemon for the fixed Automation grants. `axo daemon permissions` is read-only.
- Check for Updates opens a primary-display-centered review window with versions, pinned release notes, Skip This Version, Remind Me Later and Install Update. It never installs implicitly; daemon-changing upgrades keep their terminal-restart warning and confirmation. Upgrading to axod 83 restarts terminals through that existing confirmation path.

## 0.65 (Mac app build 336, axod 82)

### Added

- The installer sets up `/usr/local/bin/axo` automatically after installing the verified app, requesting macOS administrator approval only if needed. `AXO_INSTALL_CLI=0` opts out; cancellation/failure leaves the app installed and does not immediately ask again.
- Direct app downloads offer command-line setup once on first launch. **Axo → Install “axo” Command…** and **Settings → General → Command Line** show actual installation status and provide the fallback action. The shared `cli install --system` backend never runs the bundled CLI as root, overwrites an existing file/link/directory, or edits shell profiles. Stable links follow app upgrades automatically.
- This release changes the Mac app, CLI and installer only; axod remains build 82.

## 0.64 (Mac app build 335, axod 82)

### Added

- A signed `axo` CLI in `Axo.app/Contents/Helpers/axo`, implemented in `crates/axo-cli`. `cli install` safely links it into a chosen bin directory without overwriting another executable or editing shell profiles.
- A declarative typed command catalog generates parsing, help and JSON capability discovery for supported Session, shell, terminal, layout, settings, peer/host, apps/codemode, question and relay operations. Every advertised local method has a projection or an explicit exclusion; private human-approval and input methods remain protected.
- `axo session list`, `create`, `prompt --sid … --message …`, bounded JSON/file inputs, `--json`, NDJSON event watches, explicit deadlines, Ctrl-C/closed-pipe cleanup and guarded registered-daemon restart. Read-only listings do not consume app focus; uncertain writes are never retried automatically.
- `axo relay link <code>`, `status`, and `unlink`. Linking means automatic connection/reconnection, not a separate public connect/disconnect state. Unlink forgets the durable account and pending redemption before closing relay admission and deleting unused credentials, survives restarts, and completes admitted mutation cleanup even when its CLI receipt is lost. Existing dispatched actions may have run; local unlink is not cloud account/data deletion or remote credential revocation.
- This is the first CLI slice, not the entire RFD0051 inventory: direct native AI/computer CLI, local agent stop/model parity, message-free continuation, interactive terminal attachment, completions and app-upgrade CLI remain follow-up work. Upgrading to axod 82 restarts terminals through the existing confirmation path.

## 0.63 (Mac app build 334, axod 81)

### Added

- Platform-aware web host icons: a penguin for hosts reporting Linux, Windows panes for Windows, and the existing MacBook/Studio/mini/iMac/Pro shapes for identified Macs. Platform metadata is preserved through live listings and browser cache restoration.

### Fixed

- Unknown hardware uses a neutral computer, never an assumed MacBook. Registration metadata, not editable machine names, chooses the platform; hosts incorrectly reporting macOS need corrected host metadata for a Linux icon, but no longer look like laptops when their model is unknown.
- The account lists “Computers” rather than calling Linux and Windows hosts Macs. This release changes the web UI only; axod remains build 81.

## 0.62 (Mac app build 333, axod 81)

### Added

- A quiet native macOS banner when the startup/hourly update check finds a newer Axo, once per build across relaunches. “Upgrade Axo” uses the existing verified updater; tapping the banner first shows an offer instead of restarting the app. Notifications respect macOS permission and Focus settings; the menu remains available if permission is denied. Requires this Mac app for future release notices.

### Fixed

- Past messages appear immediately without animation when loading a conversation, replacing cached history, catching up after reconnect or fetching older pages. History is explicitly marked at the loading boundary rather than guessed from the number of replies received.
- Only incoming content animates. Opening an in-progress reply shows its existing words whole; later growth starts from that baseline without fading the old prefix again. Entry animations expire, so scrolling back to a past tool does not replay its entrance.
- Keyboard session navigation holds the visible sidebar order while marking unread sessions read, rather than moving each visited session from Active to Earlier underneath the next keypress. Other user actions release the hold and normal grouping resumes.
- This release changes the Mac app/web UI only; axod remains build 81.

## 0.61 (Mac app build 332, axod 81)

### Added

- User messages render Markdown too, including pending/queued messages: emphasis, links, lists and fenced code use the same safe renderer as replies.
- ⌘[ and ⌘] (Ctrl on other keyboards) move through sessions in the exact displayed sidebar order, respecting pins, groups, held rows and collapsed/limited Earlier sections without wrapping or triggering browser history.

### Fixed

- The ready-to-send arrow contrasts with its circle in light and dark themes instead of inheriting the same white color in dark mode.
- Model and thinking level are independent selections in a compact popup. Thinking uses left/right-keyboard-accessible segments; models open a bounded, searchable provider/name/ID catalog instead of pushing thinking below hundreds of rows. Search Enter never submits the message draft, failed choices stay visible, and the popup fits narrow viewports.
- This release changes the web UI only; axod remains build 81.

## 0.60 (Mac app build 331, axod 81)

### Added

- `apps_run` accepts optional `limits: { timeoutMs, maxToolCalls, maxConcurrentCalls, maxOutputBytes }`. Each run can lower the existing five-minute, 100-call, four-concurrent and 1 MiB ceilings; malformed or excessive budgets are rejected before execution.
- One run deadline bounds queued calls and nested operations. Ending, timing out or violating a budget closes admission and cancels supported in-flight work. Returning with unawaited calls is an uncertain error, not a background-job mechanism.
- Updated target Macs accept account/session-scoped cancellation. Bash kills/reaps its owned command group; native AI retains admission through model retirement/reaping. Cancelling one script never cancels another script or unloads the independent safety judge.

### Fixed

- Output limits count actual UTF-8 JSON bytes including console logs. The account enforces console budgets; caught violations cannot resume tool dispatch, and results are never silently truncated.
- Provider and MCP requests retain the run cancellation signal alongside their own timeouts. MCP cancellation stops only the affected HTTP request, not other scripts sharing its session.
- Already-dispatched writes/actions may have run; cancellation does not promise rollback or make uncertain operations safe to retry. Target cancellation requires Axo 0.60; older Macs retain their capped operation timeout. CPU/memory quotas and durable background jobs are not included.

## 0.59 (Mac app build 330, axod 80)

### Added

- The web restores recent conversations, the chat list, last selection and text drafts from a bounded, account-scoped local cache while reconnecting. Cached conversations remain read-only until fresh server history arrives. Sign-out clears the cache and stops writers in other open tabs.
- A visible Mac upgrade progress window shows the version, build and commit of the exact release being downloaded and verified. The menu action is simply “Upgrade Axo”.

### Fixed

- The web message field receives initial focus when it becomes ready, without taking focus from search or another control during reconnect.
- Invalid deep links never silently open an unrelated cached conversation; live listings remove disappeared Macs and conversations.
- This release changes the Mac app/web UI only; axod build remains 80. Configurable codemode limits and session handoff are not included.

## 0.58 (Mac app build 329, axod 80)

### Added

- `latest.json` is the single release pointer, mapping target triplets to immutable `axo-<version>-<commit>-<triplet>.zip` archives. Targets come from the built executable, not the publishing machine; archives are uploaded before the pointer advances.
- The Mac updater and installer pin a selected archive instead of following a mutable download URL. The updater verifies the downloaded bundle against the captured release identity before swapping it in. Missing targets fail explicitly, with universal Mac fallback when available.
- Existing `Axo.app.json` and `Axo.app[.zip]` URLs remain compatibility views derived from the new manifest, with bootstrap support until the first new-format publication.

### Fixed

- Interrupted publication cannot advance latest to a missing archive or overwrite a conflicting immutable artifact. Tests cover target selection, compatibility routes, manifest validation and publishing failure order.
- This release changes the Mac app/publishing path only; axod build remains 80.

## 0.57 (Mac app build 328, axod 80)

### Added

- Native Core ML prediction on macOS through an owned Objective-C++/C ABI and thread-confined Rust worker. Compatible source `.mlmodel` and `.mlpackage` bundles resolve, verify, install and load automatically; `backend: "coreml"` disambiguates mixed repositories. No Python, conversion, arbitrary repository code or downloaded compiled binaries.
- `codemode.ai.run({model,task:"predict",input:{features,outputs?}})` binds explicit named scalar, float32/int32 tensor or verified image features and returns typed native outputs with immutable provenance. `ai.load` with task `predict` describes feature names, types and shapes; selected outputs are complete, never silently truncated.
- Actual Core ML compute-device capabilities, bounded built-in graph/flat ML Program verification, private compiled-asset ownership, signed helper packaging, and Core ML process/service tests. The seven-model codemode integration exercises account image attachments and switches between GGUF, MLX and Core ML.

### Fixed

- Native workers share containment transport and kill/reap cleanup without changing the independent safety judge.
- Vite build mode no longer rewrites Bazel-owned read-only Worker declarations; dev mode retains automatic type generation.

### Limits

- Core ML/predict needs Axo 0.57 / inference API 4 on the target Mac. It does not provide chat generation, mutable state, custom classes/layers/operators or linked models. Raw prediction supports 32 features and 4096 aggregate elements per direction; model/operator/feature compatibility is checked before execution.
- MLX retains its 0.56 scope: dense Qwen2/Qwen3 text generation on Apple Silicon, 4096-token context and no KV cache.

## 0.56 (Mac app build 327, axod 79)

### Added

- Native MLX inference on Apple Silicon, embedded through an owned C ABI and Rust worker. Compatible dense Qwen2/Qwen3 safetensors bundles run through the same `codemode.ai` tools as GGUF, with automatic backend selection and an optional `backend` override. There is no Python, runtime installer or repository-code execution.
- Backend-aware HF inspection, immutable multi-file installation and per-backend capabilities. Supported MLX affine quantization runs natively; unsupported architectures, quantization, tokenizers and task heads fail explicitly. Ordinary Git resources are integrity checked and their SHA-256s recorded.
- Signed, bundled MLX worker and Metal resources, gated in Rust and Bazel so unsupported platforms do not fetch/build Apple-only dependencies.
- Native ownership/error tests, real-model deadline/restart/residency tests, and codemode integration exercising two MLX architectures alongside existing GGUF models and automatic backend switching.

### Limits

- The first MLX adapter supports text generation only, with a 4096-token context and no KV cache. Vision, embeddings, Clef-Omni's custom decision head and Core ML remain separate work. GGUF generation, embeddings and native classification remain available as before.
- Native MLX/backend selection needs Axo 0.56 on the target Mac. Inspect `ai.capabilities` and `ai.info` before choosing a model.

## 0.55 (Mac app build 326, axod 78)

### Added

- `codemode.ai.capabilities({ host })` describes the chosen Mac's actual inference backend, recognized architectures, task adapters, modalities and resource limits. The architecture inventory is generated from the pinned llama.cpp source, not a list of model names.
- `codemode.ai.info({ model, host })` inspects arbitrary Hugging Face references without downloading weights. It resolves compatible GGUF artifacts to immutable revisions and checksums, or explains ambiguous files and unsupported formats/backends, including MLX.
- `codemode.ai.run({ model, task, input, host })` installs, loads and runs generation, native typed classification or text embeddings. Images can be account attachments; the target Mac fetches and verifies their bytes. Explicit quantizations, split model shards and vision projectors are supported.
- The real-model integration test exercises Gemma and Qwen generation, EmbeddingGemma embeddings and Clef image classification through codemode and the authenticated relay, rather than bypassing the API.

### Fixed

- Local inference no longer restricts every request to Gemma. Model names are generic `hf:owner/repo[:quant][@revision]` references; actual runtime compatibility determines whether they load. MLX/custom-code models get a backend/adapter explanation instead of a Gemma validation error, and repository Python is never executed automatically.
- Tool schemas no longer advertise defaulted host/output-limit arguments as required. The earlier `prompt` spelling remains accepted for generation.
- This inference API needs Axo 0.55 on the target Mac; older hosts receive an update instruction.

## 0.54 (Mac app build 325, axod 77)

### Added

- Agents can run local Gemma through `codemode.ai.run({ model: "hf:ggml-org/gemma-3-270m-it-GGUF", prompt })`. The first call downloads the pinned 292 MB model onto the chosen Mac, checks its SHA-256, loads it and generates text. No Hugging Face account is needed for this public model.
- `codemode.ai.list/install/load/unload` discovers support, prefetches, prewarms and releases the model. Calls default to the agent's Mac, or take a paired Mac's name as `host`. The script-managed model is separate from the computer-use safety judge and sleeps after ten idle minutes.
- AI call logs record the model, target and outcome, not prompts or generated text. Inputs and outputs still cross Axo's cloud script and relay. This first version supports Gemma 3 270M IT Q8_0 text generation only, not arbitrary Hugging Face models, images or embeddings.

### Fixed

- Local model startup no longer forks alongside macOS filesystem-notification initialization, which could kill the child before the runtime began. A server that has created its socket but is not ready for HTTP yet is checked again even if it writes no more logs.
- Building the local runtime no longer depends on a host compiler cache that can fail on generated Metal assembly.

## 0.53 (Mac app build 324, axod 76)

### Added

- Files an agent's script saves are kept in your account's assets, the same place as files you attach to prompts. Gmail saves an attachment (`save_attachment`) or a whole email as `.eml` (`save_message`), and Drive copies a file in (`save_file`), without the bytes passing through the script. Each comes back with a link that opens it in a browser signed in to Axo.
- A file a script returns lands on the Mac that ran it, under `~/.axo/assets`, and the agent is told where, so it reads the whole file with its own tools.
- Scripts reach the account's assets through `codemode.assets`: list them, read one in ranges (as text or base64), and save what they made.

### Fixed

- Gmail and Drive attachments larger than about 700 KB were cut off before an agent could read them.
- MCP servers signed out since November 6 (Linear, Stripe, Cloudflare and the rest) can sign in again; before, their Sign in button led back to the Apps page.
- An old or already used sign-in link starts a fresh sign-in instead of saying it has expired.

## 0.52 (Mac app build 323, axod 75)

### Added

- Idle Pis go to sleep (RFD0045). A Pi that isn't working or asking you anything is stopped after 30 minutes, and at most 20 idle Pis stay awake, longest idle first. The Session stays where it is, and its Pi starts again when you show it, prompt it or type into it. Working Pis are never stopped. Both limits are under Settings → Sessions → Limits.

### Changed

- The selected Session's Pi starts only while you're in Axo, and again when you come back to it.
- A prompt sent while Pi restarts waits for the new Pi instead of going to the one that is exiting.

## 0.51 (Mac app build 322, axod 74)

### Added

- Each Mac tells your account what model it is, so the web and the iPhone show a Mac Studio, Mac mini, iMac or Mac Pro by its own icon instead of a laptop.

## 0.50 (Mac app build 321, axod 73)

### Added

- An agent knows what it can do through Axo from its first turn. Its system prompt lists its Sessions and terminals, asking you a question, computer use with `request_input` for logins and codes, and your account's Macs, apps and signed-in accounts by name, so it no longer has to explore Axo's tools before using them.

### Fixed

- A lock left poisoned by a panic no longer stops questions, the relay status, remote panes, computer use's gate and redactions, or reading Sessions' git state.
- The Mac sends at most 400 messages a second to the cloud, under the rate at which the cloud closes the connection, and a connection that dropped right after registering comes back within a second.
- A transcript is not deleted when its Session starts reopening while the transcript is being evicted.
- A transcript upload refuses a reply that compares the wrong number of chains.
- After a remote shell exits, Axo kills only its process group, never a process that has since taken its pid.
- A question with a very long timeout no longer expires at once.

## 0.49 (Mac app build 320, axod 72)

### Changed

- Waiting for answers, other Macs, sign-ins, files and the local model no longer holds a thread in axod. The relay and extension methods run asynchronously on the daemon's runtime (RFD0042), keeping the cloud connection responsive while a call waits.

### Fixed

- A question is withdrawn even when its agent exits by dropping the waiting call. Cancelled cloud requests are forgotten immediately, and sign-in and relay tasks are cancelled rather than left behind during shutdown.
- Stopping axod or its model guard kills and reaps the model even if it ignores SIGTERM; it cannot outlive the guard.

## 0.48 (Mac app build 319, axod 71)

### Changed

- The local model that checks computer use runs as part of axod and stops with it. One left running by an earlier axod is replaced the next time it is needed, so it no longer lingers in the background for days.
- `axod terminal-attach` is gone; the app's terminals never used it.

## 0.47 (Mac app build 318, axod 70)

### Fixed

- The Mac no longer drops offline for the phone and the web after a while. A terminal that looked like it had output, with none there, could hold up part of axod until it printed again, the connection to the cloud included, while Axo on the Mac still said it was connected.

## 0.46 (Mac app build 317, axod 69)

### Changed

- Every Pi ends with axod, even when axod crashes, and starts again on its conversation when axod does. A Pi that somehow outlived an earlier axod is stopped and replaced when axod starts.
- axod is rebuilt around one task per Session (RFD0041). It runs on about a dozen threads however many Sessions are open, and nothing in it waits on a lock another Session holds.

### Fixed

- A Pi or shell that was paused (SIGSTOP) is no longer taken for one that exited, which left its pane unavailable and the process running after axod stopped.

## 0.45 (Mac app build 316, axod 68)

### Fixed

- A Pi left running from before axod restarted is stopped and started again, even in the middle of a turn. It used to be asked to stop only if idle, so a busy one could keep working with nothing in Axo watching it.

## 0.44 (Mac app build 315, axod 67)

### Changed

- axod runs on a fraction of the threads it did. Each program running in a Session had a thread of its own waiting for it to exit, most of axod's threads on a busy Mac; one signal now tells all of them.

## 0.43 (Mac app build 314, axod 66)

### Changed

- Workspaces are gone. Each Session has its own folder: New Session in Folder… (⌘N) starts one wherever you choose, the palette lists the folders you are working in, and New Session (⌘T) starts one beside the Session you are in. Cloning a GitHub repository opens a Session in the clone.
- Closing a Session no longer asks first or opens another in its place; Reopen Closed Session (⌘⇧T) brings it back. With none open, the sidebar offers a new one.
- On the phone and the web, chats show the name of their folder, and the phone's grouped menu groups them by it.

## 0.42 (Mac app build 313, axod 65)

### Changed

- axod runs on about half as many threads. Each terminal's output used to have a thread of its own; all of them now share two.
- Closing a Pi pane or restarting it again calls off a takeover still waiting for the old Pi at once, instead of within a tenth of a second. A restart also goes ahead the moment the old Pi exits.
- Signing in to an app on this Mac, and starting the local model, no longer check every few milliseconds whether they are done; they wake when something happens.

## 0.41 (Mac app build 312, axod 64)

### Changed

- The Mac app hears of changes to your Sessions the moment axod makes them, instead of asking again and again. An idle Axo costs nothing while nothing happens.
- A pane whose program exits closes at once, and stopping a shell no longer waits on a timer to see it gone.

## 0.40 (Mac app build 311, axod 63)

### Changed

- What an agent writes reaches the web and the phone at once. The Mac sent a Session's new lines up to half a second late, and woke twice a second to look for them; it now hears of each line as it is written, and does nothing while nothing happens.
- A Mac renews its place in the cloud once a minute instead of every ten seconds. A laptop that wakes on another network is let back in at once, even while its old connection is still held.

### Fixed

- A command from another Mac or the phone that runs past its time limit is stopped whole. Under load, the shell could outlive the stop and run the command's next step.


## 0.39 (Mac app build 310, axod 62)

### Fixed

- When you unpair a Mac, your other Macs let go of it cleanly. Before, one that was still opening that Mac's Sessions could ask the cloud for it, drop its connection and follow through the account for ten minutes; a command waiting on it now fails as offline at once.
- On the web and the phone, a message for a Mac they haven't connected to yet says it wasn't sent, instead of being taken for an older Mac and sent again another way.

## 0.38 (Mac app build 309, axod 61)

### Changed

- A Mac follows your other Macs' Sessions straight from each Mac's cloud host, instead of through the account. A reconnect costs one hello per Mac, and a Session whose copy is already current opens without reading anything. If the cloud can't serve that yet, the Mac follows through the account as before, and tries again ten minutes later.

## 0.37 (Mac app build 308, axod 60)

### Changed

- **Send interrupts.** A message sent from the web or the phone while the agent works stops its reply and is answered next, ahead of anything waiting. Hold Send for the gentler ways: Steer (read at the agent's next step) or Follow up (after its reply). On the web, ⌘↵ steers and ⌥↵ follows up. Every message is still written to the Session's log before it is accepted.
- Holding Send works on the phone and on a phone's browser, and the phone's Send is a plain solid circle again.

### Fixed

- A message sent while the agent works stays where it was sent, instead of sinking below every new reply until the agent took it. A `/axo-share` sent from a client no longer leaves a bubble waiting at the end.

## 0.36 (Mac app build 307, axod 59)

### Changed

- Inside axod, what the web and the phone ask of a Mac is answered by the same methods as local requests; the relay only carries it. Nothing changes on the wire.

## 0.35 (Mac app build 306, axod 58)

### Fixed

- Reopening a Session right after closing it no longer leaves its agent marked as unrecoverable: Axo waits for the old agent to finish exiting.

## 0.34 (Mac app build 305, axod 57)

### Fixed

- A large paste into a terminal whose program isn't reading no longer freezes Axo: only that terminal waits, more input to it gives up after 5 seconds, and closing it ends the wait.

## 0.33 (Mac app build 304, axod 56)

### Changed

- Inside axod, what it knows about its agents has its own lock, so health checks and agent controls no longer wait behind Session work.

## 0.32 (Mac app build 303, axod 55)

### Changed

- Apps are called apps everywhere: adding a server answers with the app, and agents read "no app named …" instead of "connection".

## 0.31 (Mac app build 302, axod 54)

### Fixed

- Computer use on a locked Mac says "this Mac is locked" instead of acting on the lock screen. Agents see a locked Mac in `codemode.hosts.list()`; `bash.run` still works there.
- A message sent from the phone or the web while the chat's Pi is starting stops waiting as soon as you leave, and is answered the moment Pi is up instead of up to 50ms later.
- A shell or Pi no longer keeps a copy of axod's sockets, which could stop the next axod from starting after a restart.

### Changed

- `axod attach` follows a terminal resize the moment it happens instead of checking every 25ms.

## 0.30 (Mac app build 301, axod 53)

### Changed

- Prompts, stops and model switches reach Pi about 200ms sooner: axod sends them the moment they arrive instead of on its next check of Pi's connection.
- axod sleeps when nothing is happening. It no longer wakes several times a second for each Session, open terminal and running command, so an idle Mac does less work.

## 0.29 (Mac app build 300, axod 52)

### Changed

- Your phone and the web reach this Mac faster: axod answers the moment a request arrives instead of checking every 20ms, and stays idle when nothing happens.

## 0.28 (Mac app build 299, axod 51)

### Fixed

- The x on "Thinking…" in the web app and on the phone stops the reply in more cases. It didn't in a long run, whose latest messages are all tool output, or right after sending, before the conversation had caught up. A stop now names everything the client saw of the run.
- Tapping the x while Pi is in fact idle clears a "Thinking…" that was stuck, instead of doing nothing.
- On the web, "Restarting…" no longer disappears at once on an idle chat.

## 0.27 (Mac app build 298, axod 50)

### Added

- **Session controls on the web and the phone** (RFD0033). The message box names the model and thinking level the chat's Pi runs ("Opus 4.1 · High"), and picking another switches it. Typing `/` lists the commands this Pi runs: prompt templates, skills and extension commands. Holding Send (or ⌘↵ on the web) steers a working agent at its next step instead of waiting for its reply. Chat info has Restart Pi.

### Changed

- A message sent while Pi works is written to the Session's log before it is accepted, so a reload, a closed tab, or Pi exiting or restarting can't lose it. It shows as Queued or Steering until Pi takes it, on every device.
- Restart works on a running Pi too: it stops the reply and starts Pi again on the same conversation.

## 0.26 (Mac app build 297, axod 49)

### Changed

- Agents' Axo tools answer from inside axod: each tool call is one call in axod instead of a new connection, and every Session shares one computer-use safety check. After an update, an agent's next Axo tool call reconnects by itself.

## 0.25 (Mac app build 296, axod 48)

### Changed

- Inside axod: it is now put together from extensions (apps, assets, questions, computer use), each in a crate of its own. Nothing should look different; tell me if something does.

## 0.24 (Mac app build 295, axod 47)

### Changed

- An agent runs a script on the account's apps with `apps_run` (it was `apps_execute`).

## 0.23 (Mac app build 294, axod 46)

### Changed

- **Connections are now Apps.** An agent's tools are `apps_list`, `apps_search`, `apps_run` (from 0.24; `apps_execute` in 0.23), `apps_add`, `apps_remove` and `apps_log`, and scripts, Settings and the phone all say Apps. Sign-ins you set up with a provider keep working.

## 0.22 (Mac app build 293, axod 45)

### Added

- **Pin chats to the top** on the phone and the web. Chats list as on the Mac: Pinned, Active and Earlier, set up in Settings › Chats.
- **Shared conversations have their own page**, with link previews, the Session's emoji and model, and a download as an ATXF transcript.

### Changed

- The message box on the phone and the web is one card: the words on top, a bar under them.
- **An agent's question goes away when the agent stops waiting for it**: when it cancels the call, or its Pi quits. It used to wait five minutes on every device.
- An agent can wait for several answers at once: `axod mcp` runs tool calls side by side.

### Fixed

- On the phone, new messages append without moving the conversation, and the conversation stays in its column.
- On the web, selecting a message's text no longer swipes to another pane.
- Home Sessions reopen when your home folder is reached through a symlink.
- `axod mcp` no longer lingers after its Pi has quit.

## 0.21 (Mac app build 292, axod 44)

### Fixed

- **The questions panel shows.** It opened with no size, so "1 Question…" seemed to do nothing.
- **`/axo-share` and other Axo commands work when sent from the phone, the web or the Mac app's composer.** They used to reach the agent as plain text.

## 0.20 (Mac app build 291, axod 44)

### Fixed

- **"1 Question…" in the menu opens the questions panel.** It closed again the moment it opened.

### Changed

- The menu bar Axo turns deep pink, not orange, while a question waits.

## 0.19 (Mac app build 290, axod 44)

### Changed

- **Questions on the Mac come from the menu bar.** When an agent or computer use asks you something, the menu bar Axo turns deep pink. Click it and choose "1 Question…": a panel opens right under Axo with every waiting question, one after the other, and the Session each comes from. Answer each in place, sign-in forms included; Return answers the first one, and the panel closes by itself once nothing is left. This replaces the notifications and the cards over the terminal.

## 0.18 (Mac app build 289, axod 44)

### Changed

- **No more allowing each phone and browser at the Mac.** Any device signed in to your account answers your Macs' questions straight away. Answers are still signed by the device, so none can be replayed onto another question or changed on the way (phone build 20).
- **Questions on the Mac are native notifications** with Yes and No, instead of cards over the terminal. Clicking one opens it in its Session. Sign-in forms still show in the window, since a notification can't take a password.

### Fixed

- The pointer over a card in the window is an arrow, not the terminal's text cursor.

## 0.17 (Mac app build 288, axod 43)

### Changed

- **The terminal window waits until axod is truly ready.** axod used to count as up as soon as it answered, while the agents it was restarting were still booting. Now it says it's ready only once those agents have come up (or failed, or after 15 seconds), and Axo keeps showing the loading card until then, so the Sessions you see take messages right away.

## 0.16 (Mac app build 287, axod 42)

### New

- **Only your own phones and browsers can answer for your Macs.** Each phone and browser now signs every answer with a key that never leaves it, and a Mac takes answers only from devices you allowed on it. The first time a new phone or browser answers, the Mac shows "Allow … to answer for this Mac?" with a short code; allow it if your device shows the same code, then answer again. Not even Axo's servers can answer for you, replay an old answer, or turn a No into a Yes (phone build 19).

## 0.15 (Mac app build 286, axod 41)

### New

- **Agents can sign in for you without ever seeing your password.** When an agent reaches a sign-in page on one of your Macs, it asks you instead of asking in the chat: your phone, the browser and the Mac show "Axo asks you to sign in", with the site's real address read from the browser, and the fields it needs. Your password manager fills them in. What you type is encrypted on your device for that Mac alone, so neither the agent nor Axo's servers can read it; the Mac fills it into the page and presses Sign in, and the agent only hears that it was done. Later reads of the page show it as •••• (filled by you) (phone build 18).
- **Screenshots of a whole screen** are now simply `screenshot`.

## 0.14 (Mac app build 285, axod 40)

### New

- **Drive any of your Macs from anywhere.** An agent on one Mac, including one you're chatting with from your phone, can now see and operate the apps on your other Macs, the way it already can on its own: `codemode.hosts.list()` shows your Macs and whether each can be driven, and `codemode.computer.run({ host, tool, args })` reads a window or clicks, types and scrolls there. Screenshots are saved to your account's files and the agent sees them.
- **Risky actions on another Mac ask you first, in the chat that asked.** When something looks like it may send, pay or delete, you get "Axo asks before acting on your Mac" in that conversation on your phone and in the browser, saying which Mac asked; nothing happens unless you tap Yes.

### Changed

- **Running a command on another Mac is now `codemode.bash.run({ host, command })`**, instead of a separate name per Mac. Every call to another Mac is in your account's call log, shown as Terminal or Computer use (phone build 17).

## 0.13 (Mac app build 284, axod 39)

### Changed

- **Agents you haven't used in the last hour don't start with axod.** After an update or restart, axod starts the agents an update interrupted, then those active in the last hour, most recent first. Older Sessions keep their agent asleep, so dozens of idle Pis don't all start at once. An asleep agent starts as soon as you open its Session ("Starting Pi…" for a moment), send it a message from anywhere, or another Session's agent prompts it. Its Session shows as ready meanwhile.

## 0.12 (Mac app build 283, axod 38)

### New

- **Agents an update interrupts pick up where they were.** When axod stops (to update Axo, say), the Sessions whose agent was mid-turn get their Pi back first, and each is told "(the session was stopped to update Axo from 0.11 to 0.12, you may continue)", so it carries on instead of sitting idle. Other Sessions come back most recently active first. This starts with the stop after this update: the axod being replaced doesn't know to leave the note.

## 0.11 (Mac app build 282, axod 37)

### New

- **Answer on your Mac too.** When an agent or Axo's computer use asks you something, the Mac shows a card over that Session's panes and a notification with Yes and No (Yes needs your Mac unlocked); clicking the notification opens the Session. Answering anywhere (Mac, phone or browser) clears it everywhere.

### Changed

- **You can tell who's asking.** A question from Axo's computer-use check is titled "Axo asks before acting on your Mac"; a question the agent wrote is titled "The agent asks you". Only Axo itself can ask as Axo: a script on the Mac can't, and only the Axo app can answer on the Mac (phone build 16).

## 0.10 (Mac app build 281, axod 36)

### Changed

- **Computer use asks you before anything risky, and the agent can't approve for you** (RFD0029). When an agent's click, typing or script looks like it may send, pay, delete or be hard to undo, you get a card on your phone, in the browser and on every device you have open, listing what it will do and in which window. It runs only if you tap Yes; a No or no answer within 5 minutes means it doesn't happen, and the agent is told. Before, the agent could pass `confirm: true` to go ahead by itself; now `confirm: true` means "ask the person first", for actions the check would let through.

## 0.9 (Mac app build 280, axod 35)

### Changed

- **An agent waits the full 5 minutes for your answer.** In 0.8, Pi gave up on Axo's tools after 60 seconds, so an answer to `elicitation_request` given later never reached the agent; the same limit cut off `connections_execute` scripts, which may run for 5 minutes. Both now get 5½ minutes.
- **The agent's question looks like the chat's other cards:** a blue card with the question and small Yes and No buttons, on the web and on the phone (phone build 15).

## 0.8 (Mac app build 279, axod 34)

### New

- **Agents can ask you yes or no, and only you can answer** (RFD0029). An agent calls `elicitation_request` with its question and waits up to 5 minutes. The question shows as a card in that chat on the web and on the phone, and the chat is marked as needing you in the list. Tap Yes or No on any device: the agent gets your answer, and the card goes away everywhere. Nobody answering in time counts as no answer (`cancel`).
- **The agent can't answer for you.** Nothing on the Mac answers a question: answers come only from your signed-in browser or phone, through your account. Another of your Macs can't answer either.

## 0.7 (Mac app build 278, axod 33)

### New

- **The sidebar groups Sessions by what needs you, not by the minute.** Pinned Sessions come first, in the order you pinned them. Then **Active**, A to Z: Sessions working or asking you, active in the last few minutes, or with activity you haven't seen (marked with a dot and a bolder name). Then **Earlier**, latest activity first. Busy Sessions no longer jump around: a row moves only when its Session joins or leaves a group, and groups are worked out every 30 seconds, so Sessions leave Active a few at a time. A Session is seen once you've had it selected with Axo in front; this is kept on each Mac.
- **Settings → Sessions** sets how long a Session stays Active, whether unseen Sessions stay Active, how often Sessions move between groups, each group's order, how unseen activity is marked, and whether group titles show.

### Changed

- Attachments show in Pi's terminal as one short line each (🖼 and the name, or 📎 with the name and size); the agent still reads them whole.

## 0.6 (Mac app build 276, axod 33)

### New

- **Attach photos and files to a message, from the web or the phone** (RFD0030). Tap the paperclip (or paste, or drop files on the box on the web), and each file uploads to your account at once; the message goes when they're all up, with words or without. Your Mac fetches every file, checks it against its SHA-256, and only then gives the agent the message, with all of its files or none.
- **The agent sees your photos.** PNG, JPEG, GIF and WebP up to 5 MB reach the model as images; anything else (PDFs, archives, larger images) is saved on the Mac in `~/.axo/assets/` and the agent is told where. The phone sends HEIC photos as JPEG, which models read.
- **Files live in your account,** up to 100 MB each and 10 GB in all, and are served through Workers Cache. Only your account can read them; a Mac reads them with its own credential.
- **Switch the sidebar between Macs with ⌃⇧⌘[ and ⌃⇧⌘].** They step through This Mac, each of your other Macs, then All Macs (Terminal → Previous Mac / Next Mac).
- **The command palette (⇧⌘P) searches every Session on every Mac,** whatever the sidebar shows. Another Mac's Sessions start their second line with its name, so typing a Mac's name finds them. Choosing a Session the sidebar isn't listing switches the sidebar to its Mac.

## 0.5 (Mac app build 275, axod 32)

### New

- **Copy Session Info.** Right-click a Session in the sidebar to copy its name, ID, Workspace, directory and transcript, with how an agent reaches it (`session_prompt` with its ID). Paste it into another Session to have that one talk to it. For another Mac's Session it names the Mac instead of the transcript.

### Fixed

- Previous and Next Session (⇧⌘[ and ⇧⌘]) step through the rows as they're shown, holding the list still while other Sessions move up.

## 0.4 (Mac app build 274, axod 32)

### New

- **Agents can use your Mac's apps** (RFD0028). Sessions get two tools, `computer` and `computer_tools`, that read a window's controls and text, click, type, scroll and press keys in other apps. They work in the background: the app being driven doesn't come to the front, and your pointer and keyboard stay yours. axod needs Accessibility and Screen Recording, granted in System Settings → Privacy & Security.
- **Risky actions are refused until the agent asks you.** Before a click, keystroke or typed text that looks like deleting, sending, paying, publishing or submitting (Return in a field counts), the agent gets a refusal telling it to ask you, and must call again with `confirm: true` once you've said yes. Reading windows is never stopped.
- **A local model double-checks those actions.** On a Mac with 16 GB of memory or more, the first computer-use call downloads Clef, a small model that judges whether a flagged action is really destructive, so harmless ones like "Remove filter" go through. The files are about 7.4 GB, are checked against their SHA-256, need 10 GB free, and go in `~/Library/Application Support/Axo/models/`. Until they're there, and on smaller Macs, the word list alone decides, which refuses more.
- **axod-infer** runs that model beside axod, in `Axo.app/Contents/Helpers`: one copy shared by every Session, using about 7 GB of memory while loaded and unloading after 10 idle minutes. A crash in it can't take axod down.

### Changed

- axod ships optimized and stripped: it is a quarter of the size and faster.
- Axo.app is 86 MB, up from 46 MB in 0.3: axod-infer carries the model runtime. The model itself is downloaded only when computer use is first used.
- The menu bar's upgrade item names the version, as in "Upgrade to Axo v0.4".

### Fixed

- After an update or a restart, only the loading screen shows until axod is fully running, instead of panes saying "Lost connection to axod".

## 0.3 (Mac app build 270, axod 29)

### New

- **Pin Sessions to the top of the sidebar.** Hover a Session and click its pin, or use Pin Session in its menu; click again to unpin. Pinned Sessions stay at the top, keep their recent-activity order among themselves and always show their pin, and Previous/Next Session (⇧⌘[ and ⇧⌘]) follow them. Pins belong to this Mac only.
- **Archived Sessions live in the cloud** (RFD0027). Once the cloud holds an archived Session's whole transcript, this Mac deletes its copy, freeing the space old conversations take in `~/.axo/sessions/`. Reopening the Session (⇧⌘T, or Pi's `/resume`) fetches the transcript back and checks it before Pi starts. Nothing Pi wrote is lost.
- **Other Macs' archived Sessions aren't kept here.** Opening one fetches its transcript, and this Mac's copy goes when its pane closes.

### Changed

- Reopening an archived Session whose transcript is in the cloud needs the cloud: if it can't be reached within 60 seconds the reopen fails and nothing changes. Try again once you're online.
