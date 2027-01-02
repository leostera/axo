# @axo/pi-axo

A first-party Pi extension for an Axod-owned interactive Pi process. Axod creates the PTY, chooses the exact Pi session-file path, and owns cloud/API relay. This extension provides a local structured event/control channel; it never connects to the API or writes Pi's JSONL session file.

## Axo Cloud model provider

When loaded outside remote-view mode, the extension registers an `axo-cloud` provider (`Axo Cloud`) pointing at the aggregate OpenAI-compatible gateway `https://axo.leostera.dev/inference/v1` (override with `AXO_CLOUD_BASE_URL` or `<agent-dir>/models.json`). It resolves the model token from Pi's stored `axo-cloud` credential (`~/.pi/agent/auth.json`) or `AXO_CLOUD_MODEL_TOKEN`, and discovers models dynamically from `GET /inference/v1/models` (ids `provider/model` plus `axo-auto/automodel`, cached for 5 minutes, restored offline, refreshed with `/axo-models-refresh` or Pi's model refresh). New Cloud providers/models therefore appear without upgrading the extension.

Optional provider-pinned entries (`axo-cloud-<slug>` → `https://axo.leostera.dev/inference/providers/<slug>/v1`, bare model ids) are registered when `AXO_CLOUD_PINNED_PROVIDERS` lists slugs (for example `anthropic,cloudflare-ai-gateway`). The aggregate provider is recommended.

Mint a model token and enable the host with the `axo` CLI (see [`docs/axo-cloud-provider.md`](../../docs/axo-cloud-provider.md)):

```sh
axo models token create --name my-host
axo provider use axo-cloud
pi --provider axo-cloud --model axo-auto/automodel -p "Reply with OK"
```

Remote-view Pi processes never register the Axo Cloud provider.

## Load from Axod

Axod passes these environment variables when launching Pi and explicitly loads this extension:

- `AXO_PI_BRIDGE_SOCKET`: absolute path to a per-session Unix-domain socket.
- `AXO_SESSION_ID`: Axo Session UUID.
- `AXO_PANE_ID`: required Pi pane UUID.
- `AXO_PI_SESSION_FILE`: exact absolute Pi session-file path for this Axo Session.

Axod persists the chosen socket path in the session record and passes that same absolute path as `AXO_PI_BRIDGE_SOCKET` on launch and recovery; neither side independently picks a port or re-derives the address. It uses `~/.axo/server/pi-sessions/<session-uuid>.sock`, falling back to `/tmp/axo-pi-<session-uuid>.sock` when the scoped path would exceed 100 UTF-8 bytes. The 100-byte limit is shared with Axod and intentionally leaves room below macOS's Unix-domain socket limit. Axod creates the socket's parent directory and session-file parent directory with mode `0700`. The extension creates the socket with mode `0600`; it does not remove a pre-existing socket path. Axod owns stale-socket cleanup and uses a distinct path for each Pi session. Pi may leave a new session file absent until meaningful interaction; Axod must not pre-create or write it.

```sh
npm ci --prefix /path/to/packages/pi-axo
npm --prefix /path/to/packages/pi-axo run build
pi \
  --session "$AXO_PI_SESSION_FILE" \
  --extension /path/to/packages/pi-axo/dist/index.js
```

The extension starts listening during extension initialization, then binds only after Pi reports `session_start`. It verifies that Pi opened the exact session-file path Axod supplied. Once bound, it reports the Axo Session/Pane IDs, Pi session ID, actual file path, working directory, and process ID. Axod must independently validate this binding before relaying anything. The path and working directory are local Axod metadata; the extension does not send them to Cloudflare.

## Axo MCP server

Account-wide Axo capabilities (managed agents, durable sessions, title/emoji updates via `agents_update`, human confirmations/forms via `elicitation_create`, MCP App widgets via `widget_create`, file uploads via `files_upload_*`, timers, terminals, computer use, and MCP resources) are served over `https://axo.leostera.dev/mcp` (available via mcpfs `servers/axo/` when mounted). This extension does not spawn a local stdio MCP server.

## Questions in Pi

With the matching daemon and extension, an agent's own elicitation appears in its Pi terminal:

```text
Agent asks                 (bold)
<the full question / description>

> Yes
  No
```

Use arrow keys and Enter; Escape cancels. Questions queue rather than overlap, and answering
on another device dismisses the terminal prompt. Expired, disconnected, or stale-session prompts
cannot approve anything; headless Pi leaves the question on the existing Axo clients.

These are advisory agent questions, not protected tool approvals. Computer-use gates and secret
input still require the existing trusted Axo app/device path. No model-callable answer tool or
unsigned resolve RPC is added. See [RFD0069](../../docs/rfds/RFD0069-pi-agent-question-ui.md).

## Local bridge v1

Records are UTF-8 JSON objects terminated by LF. Each direction is full-duplex. The server accepts one Axod connection at a time and can accept a replacement connection after disconnect.

Pi-to-Axod records:

- `hello`: protocol version and local Pi/Axo identity.
- `event`: monotonically sequenced Pi lifecycle, message, turn, and tool events.
- `commandResult`: the result for a control command.
- `protocolError`: a bounded framing/validation error without session content.

Axod-to-Pi records use `type: "command"`, a request ID, and the matching Axo Session ID. V1 supports `send` (normal, steer, follow-up, turn or interrupt delivery, with attachments), `stop`, `cancel`, `shutdown`, `resumeTurn`, `setModel` (model and thinking level), and additive scoped controls including `elicitation` / `dismissElicitation` for advisory agent questions. A `send` is taken as if typed into Pi's editor (`expandPromptTemplates`), so `/axo-share` and other extension commands sent from the app, the phone or the web run instead of reaching the model; Pi's built-in commands (`/reload`, `/model`, …) exist only in its terminal editor. Commands for a different Session are rejected. Duplicate request IDs return the cached result while this Pi process remains alive; after an ambiguous disconnect, Axod must not blindly replay a command.

The extension forwards structured Pi events to Axod only. Its `/resume` request includes a selected transcript path but is consumed locally by Axod and is never relayed. `/axo-import <path.jsonl>` asks Axod to copy that Pi transcript into a new Session in the current Session's folder, then focus the new Session; the source and current Session remain unchanged. Axod validates the Pi session header and copies it into its private history directory with that folder as its working directory. If Axod is disconnected, live events are not buffered in memory; Axod must reconcile from Pi's durable local session history. Terminal bytes never enter this channel. Pi remains the sole writer of its session file.

## Widgets

Use the local `widget` tool (`src/widget.ts`) for a self-contained interactive HTML diagram, chart or sketch (inline `html` up to 1 MiB, or a local file `path` inside the Session's folder up to 8 MiB). It calls `axo.session.webview.store` on the **Axod** socket (not the Pi bridge), returning `details.webview: 1` along with the public `/w/<64-hex-digest>` URL and the MCP App resource URI (`ui://axo/widget/<64-hex-digest>`).

Cloud sessions and external MCP clients create the same widgets via `widget_create` on `https://axo.leostera.dev/mcp`, which stores and publishes inline HTML directly in the account's assets and returns `ui://axo/widget/<64-hex-digest>` (`text/html;profile=mcp-app`) plus `_meta.ui.resourceUri`.

By default (`public: true`), new widgets are **public to anyone with the link** (`/w/<64-hex-digest>`); do not put private information in public widgets (pass `public: false` to keep a widget private to the account). This does not make old private assets public.

Design for phone, tablet and desktop. Use the host CSS variables (`--fg`, `--bg`, `--muted`, `--accent`, `--border`, `--font`, `--mono`, `--radius`) and MCP Apps `--color-*` tokens; keep normal text contrast at least 4.5:1 in both light and dark modes. Provide keyboard and touch access, an informative `alt`, and reduced-motion alternatives. For scripted presentation, read `window.axoWidget.environment` (`{ version: 1, colorScheme: 'light' | 'dark', reducedMotion: boolean }`) initially and again on `axo:environment`.

For general file uploads, use `files_upload_prepare` / `files_list` / `files_delete` on `https://axo.leostera.dev/mcp`.

## Session title, emoji, and activity

The extension injects an `axo` system prompt section (`before_agent_start`) reminding the agent of its `sessionId`, the local `widget` tool, and account-wide tools on `https://axo.leostera.dev/mcp` — including `agents_update` to keep the session's title and emoji concise and representative, and `sessions_share` to share transcripts.

### Restart continuation

Interrupted work uses the public Pi custom-message API with `display: false`, `deliverAs: "followUp"` and `triggerTurn: true` ([RFD0081](../../docs/rfds/RFD0081-hidden-restart-continuation.md)). This is hidden, not message-free: the runtime notice persists and enters model context, without becoming a human prompt or approval. Axod admits recovery only for interrupted work, once per replacement runtime. Explicit Stop, real queued prompts and uncertain dispatches retain their existing safeguards; no private Pi SDK patch is needed.

### Extension tool exposure

This extension registers the local `widget` tool (`src/widget.ts`). The other `registerTool` site (`remote-view.ts`) creates presentation proxies for tool calls executed on another host; those are not additional local capabilities and retain their replay behavior. No built-in coding tools or unrelated extensions are reconfigured.

The extension also forwards Pi's public agent-settled and blocking-UI-prompt lifecycle events. Axod derives sidebar status as ready, working, or needs attention from those events. A starting/disconnected Pi binding is not presented as ready. The attention indicator means Pi is currently waiting in a blocking UI prompt; arbitrary terminal output is never inspected to infer status.

## Session ownership

The extension prevents Pi from switching or forking a transcript behind Axod. `/resume` is forwarded as a local resume request; Axod accepts only an exact transcript path already owned by an Axo Session, reopens its archived Session record, and starts Pi against that same file. When the target is ready, Axod archives the Session that issued `/resume` and the Mac app switches to the resumed Session; if the target cannot be safely opened, the current Session remains open. The Pi switch itself remains canceled so Axod keeps sole ownership. Unknown or missing files are not adopted. `/new` and `/fork` remain blocked and must be initiated through Axo. Branch navigation within the current Pi file remains Pi-owned.

The Unix socket is local to the host. Axod places it in a private per-session directory and verifies the `hello` identity against its stored Pane/Session binding. Mode `0600` excludes other local user accounts. The bridge also requires its per-session token and validates the launched Pi identity, but an agent-controlled Pi process is still not a person credential: protected tool/input approvals never use terminal replies. Do not expose or forward this socket to remote clients; relay transcript/event sync is governed by the account/session authorization and retention policy in `axo-relay`.
