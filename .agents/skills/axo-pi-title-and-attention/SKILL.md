---
name: axo-pi-title-and-attention
description: Implement or troubleshoot Axo conversation naming, sidebar status, and attention coverage using public vanilla Pi APIs.
---

# Axo Pi titles and attention

Resolve paths from the Axo root (`../../..`). Follow the [native app](../axo-macos-native-apps/SKILL.md) and [packaging](../axo-macos-packaging/SKILL.md) skills. The integration is the `packages/pi-axo` extension, loaded by daemon-owned vanilla interactive Pi from the app bundle (`Contents/Resources/AxoPi/`).

## Extension (`packages/pi-axo/src`)

- `extension.ts` is the entry: it starts an authenticated per-Session bridge server (`bridge-server.ts`) on the socket and token Axod passes in, then forwards public Pi events (`session_*`, `message_*`, `turn_*`, `agent_*`, `tool_execution_*`, `session_info_changed`, `ui_prompt_start/end`) to Axod and accepts Axod's commands. `protocol.ts` defines the bridge messages; `index.ts` exports the extension.
- There is no local title tool. `extension.ts` injects an `axo` system prompt section (`before_agent_start`) reminding the agent of its `sessionId`, the local `widget` tool, and account-wide MCP tools at `https://axo.leostera.dev/mcp` — including `agents_update` to keep the Session title and emoji concise and representative and `sessions_share` to share transcripts. Session title/emoji metadata is stored through the account-wide MCP service (`axo-managed-agents`/`axo-api-worker`); manual names (`axo.session.rename`, `manualName`) remain separate and take precedence in client display names. Never fabricate user messages or make a separate naming model request.
- Elicitations from the agent appear in Pi's terminal via `elicitations.ts`; they are advisory, not protected tool approvals. `resume-turn.ts` implements the public custom-message restart continuation (RFD0081).

## Status and attention

- Axod derives Session status from bridge activity (`crates/axo-agent/src/activity.rs`, `Activity::status`): disconnected → `unavailable`, pending UI prompts → `needsAttention`, an active agent → `working`, otherwise `ready`; before the bridge connects, `starting`.
- Clients receive status in `session.snapshot` events and render it in their Session lists (web/iPhone `workbench.ts` labels `working`, `needsAttention`, `ready`, `starting`, `unavailable`, `offline`; Axo.app `TerminalCatalogSync`/`SessionsModel`). Missing, malformed or disconnected bridge state is unavailable/uncertain, never confirmed idle.
- Native macOS notifications cover elicitations (`ElicitationNotifications.swift`, generic body with no question text) and app upgrades (`AppUpgradeNotifications.swift`); there is no separate general Pi-attention notification beyond elicitations yet. Do not describe status fields as notifications.

## Validation

- `pnpm --dir packages/pi-axo test` covers the extension: bridge protocol, config, elicitations, widgets, cloud provider and lifecycle.
- `cargo test -p axod --test conformance_sessions` and `cargo test -p axo-server` cover bridge activity, status derivation and session events with the inert Pi fixtures.
- `swift test --package-path apple --filter AxoMacTests` covers catalog event application.
- Package after extension changes (`./tools/apple/build_mac_app.sh` rebuilds it, embeds it and puts the app at `dist/Axo.app`), then publish when safe, as [packaging](../axo-macos-packaging/SKILL.md) describes. Never stop a Pi hosting an active assistant turn, and get the user's consent before live restarts or notification acceptance that needs interaction.
