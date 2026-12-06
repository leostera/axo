# @axo/pi-axo

A first-party Pi extension for an Axod-owned interactive Pi process. Axod creates the PTY, chooses the exact Pi session-file path, and owns cloud/API relay. This extension provides a local structured event/control channel; it never connects to the API or writes Pi's JSONL session file.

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

When Axod also passes `AXOD` (its executable) and `AXO_SOCKET` (its local socket), the extension registers `axod mcp` for this Session as the `axo` MCP server with `codemode` exposure (`src/mcp.ts`). Its tools are not declared to the model; codemode scripts call them as `tools.mcp__axo__<tool>(...)` and read their instructions with `describeNamespace("mcp__axo")`. See RFD0015. The registration is independent of the bridge, and nothing is registered outside Axo.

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

Axod-to-Pi records use `type: "command"`, a request ID, and the matching Axo Session ID. V1 supports `send` (normal, steer, or follow-up delivery), `cancel`, and additive scoped controls including `elicitation` / `dismissElicitation` for advisory agent questions. A `send` is taken as if typed into Pi's editor (`expandPromptTemplates`), so `/axo-share` and other extension commands sent from the app, the phone or the web run instead of reaching the model; Pi's built-in commands (`/reload`, `/model`, …) exist only in its terminal editor. Commands for a different Session are rejected. Duplicate request IDs return the cached result while this Pi process remains alive; after an ambiguous disconnect, Axod must not blindly replay a command.

The extension forwards structured Pi events to Axod only. Its `/resume` request includes a selected transcript path but is consumed locally by Axod and is never relayed. `/axo-import <path.jsonl>` asks Axod to copy that Pi transcript into a new Session in the current Session's folder, then focus the new Session; the source and current Session remain unchanged. Axod validates the Pi session header and copies it into its private history directory with that folder as its working directory. If Axod is disconnected, live events are not buffered in memory; Axod must reconcile from Pi's durable local session history. Terminal bytes never enter this channel. Pi remains the sole writer of its session file.

## Widgets

Use `attach({ path })` for a file in this Session's folder (up to 5 GiB). Axod stores the file privately and the result attaches it to the conversation. Attaching never publishes it.

Use `widget` for a self-contained interactive HTML diagram, chart or sketch. New widgets are **public to anyone with the link** (`/w/<64-hex-digest>`); do not put private information in them. This does not make old private assets public. New results keep the installed-client `details.webview: 1` format and use `axo.session.webview.store` on the **Axod** socket, not the Pi bridge.

Design for phone, tablet and desktop. Use the host CSS variables (`--fg`, `--bg`, `--muted`, `--accent`, `--border`, `--font`, `--mono`, `--radius`); keep normal text contrast at least 4.5:1 in both light and dark modes. Provide keyboard and touch access, an informative `alt`, and reduced-motion alternatives. For scripted presentation, read `window.axoWidget.environment` (`{ version: 1, colorScheme: 'light' | 'dark', reducedMotion: boolean }`) initially and again on `axo:environment`.

## Sharing a conversation

`/axo-share` prepares a read-only snapshot of the current branch. Review its private preview on this Mac (`~/.axo/shares/<operation-id>.json`, mode 0600). Only after **your approval for this snapshot** will Axo publish it at `https://axo.leostera.dev/s/<share-id>/<slug>`. Anyone with the link can read it.

- **Default:** includes recorded, visible thinking text in transcript order, words, tool activity (output capped at 4,000 characters), and image and video attachments. Reasoning text and filenames receive the same text redaction as messages. Image pixels, video frames, audio and embedded metadata are **unchanged**; inspect them before approving. Hidden/redacted thinking, provider signatures and opaque state are never included. Widget results and widget links are omitted; HTML is not redacted. Known secret patterns are scrubbed before model review. Clef flags likely sensitive fields; Haiku names exact substrings to remove. Without a classifier all fields go to Haiku. Errors stop publication. Review is best effort; the scrubbed text goes to the model providers. `AXO_SHARE_CLASSIFIER` and `AXO_SHARE_REDACTOR` (`provider/model-id`) override model selection.
- **`--no-redact`:** same snapshot limits, but no scrubbing or redaction model calls. Includes successful current and historical widget metadata unchanged. Private information in text or included pages is not removed.
- **`--dry-run`:** saves only the preview; never uploads media bytes, requests approval or publishes. Native attachment markers may need a read-only lookup for exact metadata. Works with either mode.

Media is limited to 32 distinct images, videos and included widgets together, up to 32 MiB total of images and widgets. Videos may be up to 5 GiB each. MP4 (including M4V), WebM and QuickTime videos are shared as recorded, without transcoding. An unsupported video attachment stops the share instead of being left out. Pi hashes inline images locally, preserves media-only rows, and sends only transcript selectors to Axod. Only after approval does Axod stage recorded inline bytes privately; a missing attachment, changed content or exceeded limit stops publication. Native markers in user messages and tool results are resolved by asset, never by opening a path from chat.

The approval card is an Axo agent elicitation for this Session on the Axod socket. Decline, timeout, disconnection and malformed answers are not consent. Progress, safe errors and the final URL are recorded as `axo_share_status` custom entries, grouped by operation ID; they are not user/assistant messages and do not start a turn. Pi also notifies its local UI. The same operation ID is the publication ID; if a reply is lost, Pi uses read-only lookup, never a blind retry. On session start an interrupted operation is cancelled if it had not begun publishing, otherwise checked by publication ID. An unverified result stays uncertain.

## Session title, emoji, and activity

On the first user turn of an unnamed conversation, the extension adds a structured prompt section asking Pi to call `await tools.axo_set_title({ title, emoji })` through codemode in that same turn with a concise title and one representative emoji. The tool has codemode-only exposure (no separate model declaration) and remains available to update both when the conversation's focus materially changes; the prompt discourages renaming on routine turns. Titles are persisted through Pi's public `setSessionName()` API, and the current emoji is saved as a Pi custom entry that does not enter model context. Axod receives only validated title/emoji metadata through the exact bound bridge and stores the sidebar projection locally. Naming guidance also refreshes on hidden recovery turns; it must not depend on the title tool appearing in the active declarations.

### Restart continuation

Interrupted work uses the public Pi custom-message API with `display: false`, `deliverAs: "followUp"` and `triggerTurn: true` ([RFD0081](../../docs/rfds/RFD0081-hidden-restart-continuation.md)). This is hidden, not message-free: the runtime notice persists and enters model context, without becoming a human prompt or approval. Axod admits recovery only for interrupted work, once per replacement runtime. Explicit Stop, real queued prompts and uncertain dispatches retain their existing safeguards; no private Pi SDK patch is needed.

### Extension tool exposure

The local title tool is codemode-only. Axo MCP tools already use codemode exposure (`mcp.ts`). The other `registerTool` site (`remote-view.ts`) creates presentation proxies for tool calls executed on another host; those are not additional local capabilities and retain their replay behavior. No built-in coding tools or unrelated extensions are reconfigured.

The extension also forwards Pi's public agent-settled and blocking-UI-prompt lifecycle events. Axod derives sidebar status as ready, working, or needs attention from those events. A starting/disconnected Pi binding is not presented as ready. The attention indicator means Pi is currently waiting in a blocking UI prompt; arbitrary terminal output is never inspected to infer status.

## Session ownership

The extension prevents Pi from switching or forking a transcript behind Axod. `/resume` is forwarded as a local resume request; Axod accepts only an exact transcript path already owned by an Axo Session, reopens its archived Session record, and starts Pi against that same file. When the target is ready, Axod archives the Session that issued `/resume` and the Mac app switches to the resumed Session; if the target cannot be safely opened, the current Session remains open. The Pi switch itself remains canceled so Axod keeps sole ownership. Unknown or missing files are not adopted. `/new` and `/fork` remain blocked and must be initiated through Axo. Branch navigation within the current Pi file remains Pi-owned.

The Unix socket is local to the host. Axod must place it in a private per-session directory and verify the `hello` identity against its stored Pane/Session binding. Mode `0600` excludes other local user accounts. The bridge also requires its per-session token and validates the launched Pi identity, but an agent-controlled Pi process is still not a person credential: protected tool/input approvals never use terminal replies. Do not expose or forward this socket to remote clients, and do not relay Pi event content to server-side storage until Axod implements the host/session authorization and the event retention/sharing policy.
