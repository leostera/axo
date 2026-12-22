# RFD0104 - Axo: first-class mcpfs and retirement of Axo Apps

- Feature Name: `first-class-mcpfs`
- Status: Draft
- Author: leostera
- Start Date: 2026-12-22
- Document Type: Proposal
- Related: [RFD0016](RFD0016-connections-and-tools.md), [RFD0028](RFD0028-computer-use.md), [RFD0030](RFD0030-assets.md), [RFD0070](RFD0070-computer-use-as-a-real-boundary.md), [RFD0076](RFD0076-keyed-secrets-and-rotation.md), [RFD0101](RFD0101-managed-agents-over-mcp.md), [RFD0102](RFD0102-cloud-ask-axo.md), [RFD0103](RFD0103-cloud-provider-accounts-and-routing.md)

## Summary

Elevate **`mcpfs`** (`https://<user>.mcpfs.xyz/mcp` and local `/Users/Shared/mcpfs/`) to Axo's single first-class external integration layer, and retire Axo's duplicate built-in Apps and third-party MCP OAuth stack.

Each Axo account stores **one** sealed `mcpfs` connection in `AxoAccountManager` instead of maintaining 23 custom built-in apps (214 tools across OAuth, token, device-code, Mac CLI, Telegram MTProto, and WhatsApp linked-device runtimes) plus N per-server third-party MCP OAuth grants. Axo keeps its own core primitives native — Account Fleet MCP (hosts, managed agents, sessions, projects, supervision, timers, terminals, computer use, elicitation, files/widgets), `notify`, and `assets` — while all external services (Linear, GitHub, Stripe, Cloudflare, ShotKit, Google, Slack, WhatsApp, Notion, etc.) live exclusively in `mcpfs`.

## Motivation

Axo currently maintains two parallel integration stacks that solve the exact same problem:

1. **Axo's own built-in Apps & third-party MCP stack** ([RFD0016](RFD0016-connections-and-tools.md)):
   - `packages/axo-apps/` + `packages/axo-api-worker/src/apps/builtin/` implement 23 hand-maintained integrations (`gmail`, `calendar`, `drive`, `docs`, `sheets`, `slides`, `contacts`, `tasks`, `meet`, `cloud`, `github`, `spotify`, `withings`, `hetzner`, `octopus`, `wise`, `kraken`, `discord`, `unifi`, `chatgpt`, `onepassword`, `telegram`, `whatsapp`) totaling **214 built-in tools**, six distinct sign-in flows (`oauth`, `token`, `device`, `mac`, `phone`, `linked`), a dedicated `AxoWhatsAppDO` Durable Object (currently emergency-paused via `WHATSAPP_PAUSED = true` in `packages/axo-api-worker/src/apps/whatsapp-do.ts`), and bespoke per-provider OAuth quirks.
   - `packages/axo-api-worker/src/apps/third-party.ts`, `oauth.ts`, `mcp-client.ts`, and `site-icon.ts` re-implement MCP OAuth 2.1 discovery, dynamic client registration, token refresh, icon scraping, and cached tool-list syncing per remote MCP server.
   - `packages/axo-web-app/src/chat/apps.tsx` (1,249 lines), `servers.ts` (12 hardcoded `KNOWN_SERVERS`), `apple/AxoMobile/Sources/AxoMobile/AppsView.swift` + `AppPageView.swift` + `ServerPagesView.swift` + `AppsModel.swift`, and 28–29 duplicated logo assets across web (`packages/axo-web-app/src/chat/logos/`) and iOS (`apple/AxoMobile/Resources/AppLogos.xcassets/`) duplicate the entire connector catalog and auth UI across every client.
2. **`mcpfs`**, which already runs on local machines (`/Users/Shared/mcpfs/`) and in the cloud (`https://<user>.mcpfs.xyz/mcp`):
   - Already owns OAuth sign-in, token refresh, server catalogs, generated TypeScript SDKs (`/Users/Shared/mcpfs/servers/<server>/`), reusable skills, isolated task workspaces, and multi-device sync.
   - Already mounts Axo's own Account Fleet MCP (`https://axo.leostera.dev/mcp`) as `/Users/Shared/mcpfs/servers/axo/`, which `packages/pi-axo/src/extension.ts` injects into local sessions.

Maintaining both stacks causes concrete runtime failures in **Axo Cloud** ([RFD0102](RFD0102-cloud-ask-axo.md)):

- **Catalog explosion & stale `needsSignIn` bloat.** `BuiltinApps.tools()` (`packages/axo-api-worker/src/apps/builtin/index.ts`) advertises every tool of every configured app even when zero accounts are signed in, so `AccountApps.cloudTools()` injects 200+ unusable `needsSignIn` tools before a single third-party server is added. Adding an aggregator or multiple MCP servers pushes the flattened catalog to 400–600+ tools, forcing `createCloudTools()` (`packages/axo-api-worker/src/cloud-agent/cloud-tools.ts`) past its 120-tool cap into a naive 5-result-per-page substring search (`apps_tools_search` / `apps_tools_call`) over opaque `app_<service>_<tool>` identifiers.
- **Short hardcoded timeouts.** `cloud-tools.ts` caps every non-Fleet tool at `CLOUD_TOOL_TIMEOUT_MS = 30_000` (30s), and `apps/mcp-client.ts` caps MCP requests at `REQUEST_TIMEOUT_MS = 60_000` (60s). Long-running remote tools routed through `mcpfs` (such as ShotKit media/video rendering or complex upstream queries) time out and fail as `outcome: "unknown"`, whereas local `/Users/Shared/mcpfs/client.ts` allows up to `MAX_RPC_TIMEOUT_MS = 360_000`.
- **OAuth registration mismatch.** `packages/axo-api-worker/src/apps/oauth.ts` unconditionally requests `grant_types: ["authorization_code", "refresh_token"]` during RFC 7591 registration without checking `grant_types_supported`. Live metadata at `https://<user>.mcpfs.xyz/.well-known/oauth-authorization-server` advertises `"grant_types_supported": ["authorization_code"]`, causing strict registration servers to reject Axo or misclassify refresh behavior.
- **Split user configuration.** Users have to connect Linear, Cloudflare, GitHub, Stripe, or ShotKit once in `mcpfs` for local coding sessions and a second time in Axo's Settings → Apps for Axo Cloud.

Connecting `mcpfs` once at the Axo account level eliminates duplicate credentials, deletes ~23 bespoke app runtimes and their multi-client Settings UIs, and gives Axo Cloud clean, fast access to every tool already connected in `mcpfs`.

## What Stays Native vs What Moves to `mcpfs`

Axo remains authoritative for **fleet, account, session, and device primitives** — capabilities that depend directly on `AxoAccountManager`, `AxoHostDO`, `AxoSessionDO`, `AxoAssetsDO`, `AxoPushRegistry`, or a paired `axod` daemon. Everything external moves exclusively to `mcpfs`.

| Surface | Owner | Current location | Disposition |
| --- | --- | --- | --- |
| **Fleet MCP: hosts & managed agents** (`hosts_list`, `agents_*`) | **Native (Axo)** | `packages/axo-api-worker/src/mcp/account-tools.ts`, `agent-sessions.ts` | **Keep** (62-tool `/mcp` surface; mounted into `mcpfs` as `servers/axo/`) |
| **Fleet MCP: sessions** (`sessions_*`) | **Native (Axo)** | `packages/axo-api-worker/src/mcp/sessions-fleet.ts` | **Keep** |
| **Fleet MCP: projects** (`projects_*`) | **Native (Axo)** | `packages/axo-api-worker/src/mcp/projects-fleet.ts` | **Keep** |
| **Fleet MCP: supervision** (`agents_supervise`, `agents_unsupervise`, `agents_supervisions`) | **Native (Axo)** | `packages/axo-api-worker/src/mcp/supervision-fleet.ts` | **Keep** |
| **Fleet MCP: timers, terminals, computer use, elicitation** (`timers_*`, `terminals_*`, `computer_*`, `elicitation_create`, `terminal://`) | **Native (Axo)** | `packages/axo-api-worker/src/mcp/protocols-fleet.ts`, `cloud-agent/elicitations.ts` | **Keep** |
| **Fleet MCP: files & widgets** (`files_upload_prepare`, `files_list`, `files_delete`, `file://`, `ui://`) | **Native (Axo)** | `packages/axo-api-worker/src/mcp/resources-uploads.ts`, `assets/assets-do.ts` | **Keep** |
| **Account push notifications** (`notify.send`) | **Native (Axo)** | `src/apps/account.ts` → `AxoPushRegistry` | **Promote out of `AccountApps`** into native Cloud & Fleet tools (`notify_send`) before Phase 3 |
| **Account assets tools** (`assets.list`, `.get`, `.read`, `.save`) | **Native (Axo)** | `src/apps/assets-tools.ts` → `AxoAssetsDO` + R2 `AXO_ASSETS` | **Promote out of `src/apps/`** into `src/assets/` and native Cloud tools alongside `files_*` before Phase 3 |
| **Tamper-evident call audit log** (`connection_calls`, `call_chain`, `call_chain_anchor`) | **Native (Axo)** | `src/apps/call-log.ts` | **Keep** and move to `src/audit/call-log.ts`; log `mcpfs` and native Cloud calls |
| **Cloud LLM providers & routing** (Anthropic, OpenAI/Codex, xAI, Gemini) | **Native (Axo)** | `src/cloud-providers.ts`, `src/cloud-agent/routing.ts` | **Keep** (RFD0103); decouple `appOAuth` ChatGPT links from `app_accounts` before Phase 3 |
| **Local AI inference** (`ai.*` via `axo.apps.ai`) | **Native (Axo)** | `src/apps/account.ts`, `crates/axo-relay/src/ai.rs` | **Keep out of `mcpfs`**; evaluate promoting `ai_*` to Fleet MCP or keeping a narrow relay method before retiring `axo.apps.run` |
| **23 built-in external apps** (Google Workspace/Cloud, GitHub, Spotify, Withings, Hetzner, Octopus, Wise, Kraken, Discord, UniFi, ChatGPT app, 1Password, Telegram, WhatsApp) | **Moves to `mcpfs`** | `packages/axo-apps/`, `src/apps/builtin/`, `src/apps/whatsapp-do.ts` | **Retire in Phase 3** (delete code, tables, `AxoWhatsAppDO`, `GOOGLE_CLIENT_*` secrets) |
| **Third-party remote MCP servers & per-server OAuth** (Linear, Cloudflare, Stripe, PayPal, Strava, Ahrefs, Hugging Face, ShotKit, custom URLs) | **Moves to `mcpfs`** | `src/apps/third-party.ts`, `src/apps/oauth.ts`, `src/apps/site-icon.ts`, `web/servers.ts`, `mobile/ServerPagesView.swift` | **Retire in Phase 3** (single `mcpfs` OAuth client replaces all per-server OAuth/catalog code) |
| **Settings → Apps UI & 29 vendor logos** | **Replaced by Settings → Integrations (`mcpfs`)** | `web/apps.tsx`, `web/logos/`, `mobile/AppsView.swift`, `mobile/AppLogos.xcassets` | **Cut over in Phase 2, delete in Phase 3** |

### Critical Dependency to Unwind Before Phase 3: ChatGPT `appOAuth` in `CloudProviders`

`packages/axo-api-worker/src/auth/account-manager.ts` currently wires `CloudProviders` ([RFD0103](RFD0103-cloud-provider-accounts-and-routing.md)) to `BuiltinApps`:

- `existingChatGPT: () => this.requireApps().apps.accounts("chatgpt").filter(a => a.state === "ready").map(a => a.account)`
- `resolveChatGPT: account => this.requireApps().apps.resolveChatGPT(account)`

`packages/axo-api-worker/src/cloud-providers.ts` creates linked OpenAI provider accounts (`auth_kind = "appOAuth"`, `source_key = "app:chatgpt:<email>"`, `app_account = "<email>"`) that read and refresh their `OpenAIGrant` out of `app_accounts`.

**Requirement:** Before deleting `BuiltinApps` or dropping `app_accounts` in Phase 3, `CloudProviders` must run a one-time idempotent startup migration that copies each live `app_accounts` row for `app = 'chatgpt'` into `cloud_provider_accounts.sealed` (re-sealed with `CloudProviders`'s own Keyring purpose, switching `auth_kind` to `"deviceCode"` and clearing `app_account`), while preserving the provider-account UUID, routing chain, cooldowns, and default selection. Because `CloudProviders` already supports direct OpenAI device-code sign-in and token refresh natively (RFD0103), removing `apps.chatgpt` then causes zero disruption to OpenAI Codex / ChatGPT routing.

## Architecture

### 1. Account-Level `mcpfs` Connection in `AxoAccountManager`

`AxoAccountManager` (exported as `AxoAccountDirectory` in `packages/axo-api-worker/src/index.ts`) owns a **single** `mcpfs` connection per Axo account, implemented in a new self-contained module `packages/axo-api-worker/src/mcpfs/` (`connection.ts`, `oauth.ts`, `client.ts`, `cloud-bridge.ts`).

#### SQLite Schema (`AxoAccountManager`)

```sql
CREATE TABLE IF NOT EXISTS mcpfs_connection (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  endpoint_url TEXT NOT NULL,          -- normalized https://<host>/mcp (e.g. https://leostera.mcpfs.xyz/mcp)
  dashboard_url TEXT NOT NULL,         -- e.g. https://leostera.mcpfs.xyz/mcp_servers
  discovery_json TEXT,                 -- RFC 9728 + RFC 8414 metadata including grantTypesSupported
  client_sealed TEXT,                  -- sealed OAuth Client (purpose: "mcpfs-client\0<accountId>")
  grant_sealed TEXT,                   -- sealed OAuth Grant (purpose: "mcpfs-grant\0<accountId>")
  grant_generation INTEGER NOT NULL DEFAULT 0,
  servers_json TEXT NOT NULL DEFAULT '[]', -- lightweight server summaries (name, url, state, toolCount, lastError)
  tools_cache_json TEXT,               -- bounded tool index for mcpfs_search (name, server, description, inputSchema)
  synced_at REAL,
  last_error TEXT,
  needs_sign_in INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS mcpfs_oauth_flows (
  nonce TEXT PRIMARY KEY,
  endpoint_url TEXT NOT NULL,
  verifier TEXT NOT NULL,              -- PKCE S256 verifier; never leaves AxoAccountManager
  created_at REAL NOT NULL,
  opened INTEGER NOT NULL DEFAULT 0,
  redeemed INTEGER NOT NULL DEFAULT 0
);
```

Design properties:

- **Single connection per account.** `singleton = 1` enforces one authoritative `mcpfs` endpoint per Axo account (hosted `https://<user>.mcpfs.xyz/mcp` or self-hosted `https://<custom-domain>/mcp`). Switching endpoints atomically replaces the row, increments `grant_generation`, clears cached sessions/catalogs, and starts a fresh OAuth flow.
- **Sealed credentials, zero client egress.** `client_sealed` and `grant_sealed` use `Keyring.seal` ([RFD0076](RFD0076-keyed-secrets-and-rotation.md)) scoped to `mcpfs-client\0<accountId>` and `mcpfs-grant\0<accountId>`. Access tokens, refresh tokens, and PKCE verifiers never leave `AxoAccountManager` and never appear in HTTP snapshots, transcripts, or logs.
- **Dedicated OAuth callback & flow cookie.**
  - Start: `GET /api/v1/account/mcpfs/oauth/start?flow=<nonce>`
  - Callback: `GET /api/v1/account/mcpfs/oauth/callback`
  - Flow cookie: `__Host-axo_mcpfs_oauth` (`HttpOnly`, `Secure`, `SameSite=Lax`, 10-minute TTL)
  - State sealing purpose: `mcpfs-oauth-state` (`{ accountId, nonce }`)
  - Keeping `mcpfs` OAuth routes separate from `/api/v1/connections/oauth/*` lets Phase 1 run side-by-side with legacy Apps and lets Phase 3 delete legacy routes without touching `mcpfs`.
- **OAuth 2.1 + PKCE + refresh token handling.**
  - Discovers RFC 9728 (`/.well-known/oauth-protected-resource/...`) and RFC 8414 (`/.well-known/oauth-authorization-server`).
  - Requires `S256` in `code_challenge_methods_supported`.
  - Respects `grant_types_supported` during RFC 7591 registration (see Security section below).
  - Supports `refresh_token` rotation with generation-fenced single-flight renewal (`grant_generation` CAS update) whenever the `mcpfs` authorization server issues refresh tokens; when a server only issues non-refreshable tokens (current `mcpfs` behavior), expiry transitions cleanly to `needs_sign_in = 1` with an actionable reconnect link.

#### Account HTTP API & DO RPCs

New routes in `packages/axo-api-worker/src/http/router.ts` (handled by `packages/axo-api-worker/src/http/mcpfs.ts`):

- `GET /api/v1/account/mcpfs` — returns `McpfsStatus`: `{ connected, endpointUrl, dashboardUrl, state: "ready" | "needsSignIn" | "error" | "disconnected", servers: McpfsServerSummary[], syncedAt, lastError }`.
- `POST /api/v1/account/mcpfs/connect` — body `{ url }` (`https://` URL, normalized so bare `https://<user>.mcpfs.xyz` resolves to `/mcp` while preserving explicit paths); discovers OAuth metadata, registers client if supported, returns `{ status, signInUrl }`.
- `POST /api/v1/account/mcpfs/reconnect` — mints a fresh OAuth sign-in URL for the configured endpoint.
- `POST /api/v1/account/mcpfs/sync` — refreshes the server list and tool index from `mcpfs`, returning updated `McpfsStatus`.
- `POST /api/v1/account/mcpfs/disconnect` — deletes `mcpfs_connection`, clears `mcpfs_oauth_flows`, and drops cached MCP sessions.
- `GET /api/v1/account/mcpfs/oauth/start` and `GET /api/v1/account/mcpfs/oauth/callback` — browser OAuth 2.1 flow endpoints.

`AxoAccountManager` RPCs:
- User-facing: `getMcpfs()`, `connectMcpfs(url)`, `reconnectMcpfs()`, `syncMcpfs()`, `disconnectMcpfs()`, `openMcpfsFlow(nonce)`, `completeMcpfsFlow(nonce, code)`.
- Worker-internal (cloud host only, verified by `cloudToolSource()`): `listCloudMcpfsServers()`, `searchCloudMcpfsTools(query)`, `callCloudMcpfsTool(input)`, `cancelCloudMcpfsTool(callId)`.

### 2. Axo Cloud Direct `mcpfs` Runtime

The core problem in `packages/axo-api-worker/src/cloud-agent/cloud-tools.ts` today is flattening every external tool into the LLM's top-level function catalog alongside Fleet MCP tools. First-class `mcpfs` replaces that with a **compact, bounded, always-direct native catalog + three dedicated `mcpfs` meta-tools**.

#### Cloud Tool Surface

Every Axo Cloud turn advertises:
1. **Native Account Fleet MCP tools** (62 tools from `fleetToolDefinitions()` in `packages/axo-api-worker/src/mcp/account-tools.ts`: hosts, agents, supervision, sessions, projects, timers, terminals, computer use, elicitation, files).
2. **Native account tools** promoted out of `AccountApps`: `notify_send` (1 tool) and `assets_list`, `assets_get`, `assets_read`, `assets_save` (4 tools).
3. **First-class `mcpfs` tools** (3 tools, exposed whenever `mcpfs_connection` is configured; if disconnected, a single `mcpfs_servers` tool still reports `{ connected: false, setupUrl: "https://axo.leostera.dev/app/settings/integrations" }` so the assistant can guide the user instead of hallucinating):
   - **`mcpfs_servers`** — Returns the connected `mcpfs` endpoint, dashboard URL, sync freshness, and every upstream server's `{ name, state, toolCount, description?, authUrl? }`. Never lists stale legacy `needsSignIn` Axo built-in apps.
   - **`mcpfs_search`** — Searches the account's `mcpfs` tool index by `{ server?, query, limit?, offset? }` (`limit` 1..10, default 10). Returns exact `{ server, tool, title, description, inputSchema }` records plus `{ total, nextOffset }`. Uses token + server-name weighted matching (and filters out the `axo` self-mount by default when searching external integrations, avoiding redundant recursion back into Axo's own Fleet MCP unless `server: "axo"` is explicitly passed).
   - **`mcpfs_call`** — Invokes `{ server, tool, arguments, timeoutMs? }` against `mcpfs`:
     - `arguments`: JSON object (not a double-encoded `argumentsJson` string, eliminating JSON-in-JSON escaping errors that plague `apps_tools_call`).
     - `timeoutMs`: optional integer in `1_000..120_000` (default **120,000 ms** for `mcpfs_call`, solving the 30s/60s timeout failures for ShotKit and other slow upstream tools).
     - Routes through `AxoAccountManager.callCloudMcpfsTool()`, which verifies `cloudToolSource()`, records a `CallLog` start/finish entry, checks `RunScope` cancellation, and invokes `mcpfs` over authenticated Streamable HTTP (`/mcp` `tools/call` or `mcpfs`'s `/api/rpc` endpoint — see Transport section below).

Total advertised cloud tools: **~70 tools**, always well below the 120-tool threshold and provider function ceilings (Anthropic, OpenAI/Codex, xAI, Gemini), regardless of whether the user has 3 servers or 30 servers (600+ tools) connected in `mcpfs`.

#### Transport Between `AxoAccountManager` and `mcpfs`

`McpfsConnection` communicates with the user's `mcpfs` server using the account's sealed OAuth bearer token:

- **Primary (standard MCP):** Streamable HTTP (`POST <endpoint_url>`) via a dedicated `packages/axo-api-worker/src/mcpfs/client.ts` (derived from `apps/mcp-client.ts` with configurable per-call timeouts up to `120_000 ms`, `MAX_RESPONSE_BYTES = 4 MiB`, no redirect following, and `AbortSignal` binding per call).
  - Tool inventory and invocation follow `mcpfs`'s advertised MCP contract (either per-server prefixed tools or `mcpfs` gateway discovery/RPC tools, normalized into `{ server, tool }` pairs inside `McpfsConnection`).
  - If `mcpfs` also exposes authenticated `/api/rpc` and server-catalog endpoints (as used by `/Users/Shared/mcpfs/client.ts` in sandbox mode with `MCPFS_URL` + `MCPFS_TOKEN`), `McpfsConnection` can prefer structured server-level catalog metadata while keeping standard Streamable HTTP MCP as the guaranteed interoperable baseline.
- **Self-mount deduplication.** Because users commonly mount `https://axo.leostera.dev/mcp` inside `mcpfs` as `servers/axo/` for local agents, `McpfsConnection` detects upstream servers whose URL matches Axo's own origin (`axo.leostera.dev/mcp`) and marks them `nativeInAxoCloud: true`, excluding them from default `mcpfs_search` results so Axo Cloud always calls native Fleet MCP directly without a network loop.

#### Optional Phase 1b / Phase 2 Enhancement: Sandboxed `mcpfs_eval`

`sites/axo.leostera.dev/cloudflare.config.ts` already binds `LOADER: bindings.workerLoader()` (Dynamic Workers with `globalOutbound: null`, currently powering `src/apps/runner.ts`). Keeping `mcpfs_servers` + `mcpfs_search` + `mcpfs_call` as the Phase 1 baseline guarantees immediate compatibility and simplicity; a follow-up `mcpfs_eval` tool can reuse `LOADER` + `ToolDispatcher` (`RunScope` budgets: 120s wall clock, max 25 tool calls, max 4 concurrent calls, 64 KiB result cap, zero network egress, zero secrets in isolate) so Axo Cloud sessions can loop, paginate, and filter large `mcpfs` payloads in code — matching local `codemode` ergonomics.

#### Prompt & Runtime Updates (`packages/axo-api-worker/src/cloud-agent/runtime.ts`)

Update the `SYSTEM` prompt in `runtime.ts` to instruct Axo Cloud:
- Use native Fleet tools (`hosts_list`, `projects_list`, `agents_list`, etc.), `notify_send`, and `assets_*` directly.
- Use `mcpfs_servers` and `mcpfs_search` to inspect connected external integrations and their exact schemas, then invoke them with `mcpfs_call`.
- If `mcpfs` is not connected or an upstream server inside `mcpfs` requires sign-in, surface the exact Settings → Integrations link or `mcpfs` dashboard link instead of retrying.

### 3. Local Hosts (`axod`, Pi, Codex, Claude Code)

Local machines require **zero new daemon proxy code** for external services:

- **Unchanged local workflow:** Pi, Codex, Claude Code, and OpenCode sessions on Mac and Linux hosts continue using local `/Users/Shared/mcpfs/` (`client.ts` over `~/.config/mcpfs/mcpfsd.sock`, generated TypeScript SDKs under `/Users/Shared/mcpfs/servers/<server>/`, `skills/`, and `workspace/`) via `codemode`.
- **Axo capabilities in local sessions:** `packages/pi-axo/src/extension.ts` already points local Pi sessions to `https://axo.leostera.dev/mcp` via `mcpfs` `servers/axo/`.
- **Mac setup & health visibility:** `apple/AxoMac/Sources/AxoMac/App/AppSetupState.swift` / `AppSetupLive.swift` adds an optional, non-blocking `mcpfs` status check (checking whether `/Users/Shared/mcpfs/client.ts` exists and optionally reading `mcpfs status` output) surfaced in **Setup & Permissions** and/or **Settings → Agent**, showing mount state, account handle, connected server count, a button to open the `mcpfs` dashboard, and a one-click copy of `mcpfs setup` if unmounted. `mcpfs` status never blocks `axod` startup or local session creation.
- **Legacy `axo.apps.*` relay surface (`crates/axo-apps/`, `crates/axo-protocol/src/rpc.rs`):** Kept intact through Phases 1 and 2 so older deployed `axod` daemons never break. In Phase 3, `axo.apps.add` / `axo.apps.remove` are retired (returning clear deprecation guidance pointing to `mcpfs`), while host-local primitives (`axo.apps.bash`, `axo.apps.computer`, `axo.apps.consent`, `axo.apps.ai`) are either kept narrowly for legacy scripts or migrated onto Fleet MCP before `crates/axo-apps` is removed.

### 4. Web, iOS, and Mac UI

Replace **Settings → Apps** with **Settings → Integrations (`mcpfs`)** across Web and iOS, and add local `mcpfs` health to macOS Settings:

- **Web (`packages/axo-web-app/src/chat/`):**
  - New route `/app/settings/integrations` (`SettingsRoute` adds `{ kind: "integrations" }` in `src/chat/route.ts`), implemented by `src/chat/integrations.tsx`.
  - Shows:
    1. **Connection card:** `mcpfs` endpoint URL input (`https://<username>.mcpfs.xyz/mcp` or custom self-hosted URL), status pill (`Connected`, `Needs sign-in`, `Not connected`, `Error`), and primary actions (`Connect mcpfs`, `Sign in again`, `Sync now`, `Disconnect`).
    2. **Connected servers list:** Read-only live inventory of upstream servers synced from `mcpfs` (server name, status dot, tool count, inline auth notice if an upstream server needs sign-in inside `mcpfs`).
    3. **Deep-link CTA:** **Manage servers in mcpfs ↗** opening `https://<user>.mcpfs.xyz/mcp_servers` (derived from `dashboardUrl`).
    4. **Recent activity & log integrity:** Preserves the 30-day call audit view and hash-chain verification (`GET /api/v1/account/apps/log` → aliased as `/api/v1/account/activity` and `/api/v1/account/activity/integrity`).
  - Composer `+` menu (`conversation.tsx`) and sidebar settings open **Settings → Integrations**.
- **iOS (`apple/AxoMobile/Sources/AxoMobile/`):**
  - New `IntegrationsView.swift` + `apple/AxoMobile/Sources/AxoMobileModel/IntegrationsModel.swift` + `apple/AxoClient/Sources/AxoClient/Remote/McpfsClient.swift` + `apple/AxoProtocol/Sources/AxoProtocol/Mcpfs.swift`.
  - Replaces the `Apps` row in `SettingsView.swift` (and `+` menu entry in `ChatComposer.swift` / `ConversationView.swift`) with **Integrations**, displaying connection status, synced `mcpfs` server list, web OAuth handoff (`ASWebAuthenticationSession` or browser link to `/app/settings/integrations`), and a deep-link button to open `dashboardUrl` (`https://<user>.mcpfs.xyz/mcp_servers`).
- **macOS (`apple/AxoMac/Sources/AxoMac/`):**
  - Surfaces local `/Users/Shared/mcpfs` mount health, account handle, and dashboard link in **Setup & Permissions** (`AppSetupState.swift` / `AppSetupView.swift`) without duplicating cloud OAuth settings that already live on Web/iOS.

## 3-Phase Rollout & Safe Deprecation Plan

### Phase 1 — Additive (Zero Breakage, Immediate Unblock)

**Goal:** Ship first-class `mcpfs` end-to-end and immediately unblock Axo Cloud sessions (including ShotKit and other slow/external `mcpfs` tools) without breaking any existing Apps user or deployed native client.

1. **Worker (`packages/axo-api-worker/`):**
   - Add `src/mcpfs/` (`oauth.ts` with `grant_types_supported` handling, `client.ts` with 120s per-call timeout, `connection.ts` managing `mcpfs_connection` + `mcpfs_oauth_flows` in `AxoAccountManager`).
   - Add HTTP routes `/api/v1/account/mcpfs/*` (`src/http/mcpfs.ts`, wired in `src/http/router.ts`) and `AxoAccountManager` RPCs.
   - Promote `notify_send` and `assets_*` out of `AccountApps.cloudTools()` so Axo Cloud binds them directly alongside Fleet MCP.
   - Wire `mcpfs_servers`, `mcpfs_search`, and `mcpfs_call` (120s timeout) into `src/cloud-agent/cloud-tools.ts` and `src/mcp/cloud-tools-bridge.ts`.
   - When `mcpfs` is connected on an account, Axo Cloud stops advertising unsigned-in `BuiltinApps` (`needsSignIn`) tools — immediately eliminating catalog bloat while keeping any actively signed-in legacy app callable during migration.
   - Update `src/cloud-agent/runtime.ts` system prompt for `mcpfs_*` tools.
2. **Protocol & Web (`packages/axo-api/`, `packages/axo-web-app/`):**
   - Add `packages/axo-api/src/mcpfs.ts` schemas.
   - Add `Settings → Integrations` (`/app/settings/integrations`) to the Web app while keeping `/app/settings/apps` accessible.
3. **Deploy scope:** Worker + Web only (no Mac/iOS/daemon release required in Phase 1).

### Phase 2 — UI & Client Cutover + Migration Banner

**Goal:** Make `mcpfs` the sole primary integrations surface across Web, iOS, and macOS, while guiding accounts that still hold legacy Axo Apps grants onto `mcpfs`.

1. **Web cutover:**
   - Replace primary navigation links (`Settings → Apps`, composer `+` → Plugins) with **Settings → Integrations** (`/app/settings/integrations`).
   - Route `/app/settings/apps` to Integrations with a collapsible **Legacy Axo Apps (Deprecated)** section only when the account actually has active rows in `app_accounts` or `third_party_connections`.
   - Show a read-only **Migration Checklist** listing every currently connected legacy built-in app / third-party MCP server on the account, with one-click sign-out/remove and a deep-link to connect the equivalent server in `mcpfs` (`dashboardUrl`).
   - Disable adding *new* legacy third-party MCP servers or new built-in app accounts from UI (existing connections remain readable/removable during the migration window).
2. **ChatGPT `appOAuth` migration (`CloudProviders`):**
   - Ship the idempotent `CloudProviders` migration that copies active `app_accounts` (`app = 'chatgpt'`) grants into owned `cloud_provider_accounts` rows (`auth_kind = "deviceCode"`), and remove the UI copy referencing "Your ChatGPT App stays connected in Settings → Apps" (`providers-settings.tsx`, `ProviderAccountStatus.swift`).
3. **iOS & macOS cutover:**
   - Ship `IntegrationsView.swift` / `IntegrationsModel.swift` / `McpfsClient.swift` in `apple/AxoMobile` + `AxoClient` + `AxoProtocol`, replacing `AppsView.swift` in `SettingsView.swift` (with a compact legacy deprecation notice if legacy connections exist).
   - Ship optional local `mcpfs` health row in `apple/AxoMac` **Setup & Permissions**.
   - Publish affected clients (Web, iOS, macOS) in place once validated.

### Phase 3 — Clean Removal

**Goal:** Delete the legacy built-in Apps and third-party MCP stack cleanly with zero dangling references and safe storage cleanup.

**Preconditions before Phase 3 merges:**
- Zero active accounts relying on `app_accounts` for `CloudProviders` ChatGPT routing (verified via migration completion metric / audit).
- Phase 2 clients deployed to fleet devices; legacy `/api/v1/account/apps` call volume at zero (or acceptable compatibility stub for old iOS builds).

**Exact removals:**
1. **Packages & Worker code:**
   - Delete `packages/axo-apps/` entirely (removing `@axo/apps`, `baileys`, `whatsapp-rust-bridge`, `@octokit/*`, `grammy`, `discord.js` REST deps from the Worker bundle!).
   - Delete `packages/axo-api-worker/src/apps/builtin/`, `src/apps/third-party.ts`, `src/apps/oauth.ts`, `src/apps/site-icon.ts`, `src/apps/whatsapp-do.ts`.
   - Move `src/apps/call-log.ts` → `src/audit/call-log.ts` and `src/apps/assets-tools.ts` → `src/assets/tools.ts`.
   - Remove `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` bindings from `sites/axo.leostera.dev/cloudflare.config.ts`.
   - Remove legacy `AppsStub` RPCs from `AxoAccountManager` (`listApps`, `addApp`, `removeApp`, `setConnectionClient`, `addAppToken`, `startAppDevice`, `pollAppDevice`, `startAppMacSignIn`, `pollAppMacSignIn`, `appPhoneSignIn`, `appLink`, `appSignInLink`, `openConnectionFlow`, `completeConnectionFlow`) and `existingChatGPT` / `resolveChatGPT` hooks from `CloudProviders`.
   - Remove `/api/v1/account/apps/*` (except keeping `/api/v1/account/activity` + `/integrity`, and optionally returning `410 Gone` JSON `{ error: "Axo Apps was replaced by mcpfs. Open Settings → Integrations." }` on `/api/v1/account/apps` for one release cycle so un-updated iOS clients render a clean error instead of a generic 404). Remove `/api/v1/connections/oauth/start` and `/callback`.
   - Remove `apps_tools_search` / `apps_tools_call` legacy discovery router from `src/cloud-agent/cloud-tools.ts`.
   - Clean up legacy specs (`specs/apps/connection-sign-in.*`, `specs/apps/tool-lists.spock`) and tests (`tests/apps*.test.ts`, `tests/third-party.test.ts`), replacing them with `specs/mcpfs/` and `tests/mcpfs*.test.ts`.
2. **Safe SQLite & Durable Object retirement:**
   - In `AxoAccountManager`, run a versioned cleanup migration (`schema_version` / `mcpfs_migrations`) executing `DROP TABLE IF EXISTS` on the 11 legacy tables: `app_accounts`, `app_grants`, `app_device_flows`, `app_mac_sign_ins`, `app_flows`, `app_clients`, `app_phone_flows`, `app_link_flows`, `app_migrations`, `third_party_connections`, `connection_flows`. Never drop `connection_calls`, `call_chain`, or `call_chain_anchor`.
   - For `AxoWhatsAppDO` (`sites/axo.leostera.dev/cloudflare.config.ts` and `packages/axo-api-worker/src/index.ts`): because Cloudflare Durable Object namespaces require an explicit deletion migration when removing an exported DO class, first remove all references and strip the class to a minimal no-op tombstone if needed, then retire it via an explicit `deleted_classes: ["AxoWhatsAppDO"]` migration once confirmed safe for preview and production environments.
3. **Web & Apple clients:**
   - Delete `packages/axo-web-app/src/chat/apps.tsx`, `servers.ts`, and all 29 SVGs in `packages/axo-web-app/src/chat/logos/`.
   - Delete `apple/AxoMobile/Sources/AxoMobile/{AppsView,AppsGridView,AppPageView,ServerPagesView,PreviewApps}.swift`, `AppsModel.swift`, `apple/AxoMobile/Resources/AppLogos.xcassets/`, `apple/AxoClient/Sources/AxoClient/Remote/AppsClient.swift`, and `apple/AxoProtocol/Sources/AxoProtocol/Apps.swift` (and corresponding tests).
   - Remove `apps_add`, `apps_remove`, and `axo.apps.signIn` (`crates/axo-relay/src/signin.rs`, used exclusively by Kraken Mac loopback OAuth) once no caller depends on them.

## Security, Permissions, Observability & Open Questions

### OAuth 2.1 `grant_types_supported` Handling

`packages/axo-api-worker/src/apps/oauth.ts` currently hardcodes `grant_types: ["authorization_code", "refresh_token"]` in `register()` and drops `grant_types_supported` from `Discovery` and `metadataOf()`.

`packages/axo-api-worker/src/mcpfs/oauth.ts` MUST fix this directly:

1. Persist `grantTypesSupported?: string[]` in `Discovery` from RFC 8414 `authorizationServerMetadata.grant_types_supported` (defaulting per RFC 8414 §2 to `["authorization_code", "implicit"]` when omitted, and requesting `"authorization_code"` plus `"refresh_token"` **only** when `"refresh_token"` is advertised or when `grant_types_supported` is absent and the server accepts it — with automatic fallback to `["authorization_code"]` if RFC 7591 registration returns HTTP 400 `invalid_client_metadata` mentioning `grant_types`).
2. Pass `grant_types_supported` through `metadataOf(discovery)` to `@modelcontextprotocol/sdk/client/auth`.
3. Never assume a token response includes `refresh_token`. Store `refreshToken: tokens.refresh_token ?? previousRefresh ?? null` and `expiresAt: tokens.expires_in ? now + tokens.expires_in * 1000 : null`.

### Token Refresh & Auth Error Separation

- **Single-flight, generation-fenced renewal:** Only one refresh runs per `(accountId, grant_generation)`. A completed refresh lands via `UPDATE mcpfs_connection SET grant_sealed = ?, updated_at = ? WHERE singleton = 1 AND grant_generation = ?`, so a concurrent re-sign-in or disconnect can never be overwritten by a stale refresh.
- **Pre-expiry renewal:** Renew access tokens within 60s of `expiresAt` if `refreshToken` is present. If no `refreshToken` exists and the token expires (or refresh is refused with HTTP 4xx `GrantRefused`), clear `grant_sealed`, set `needs_sign_in = 1`, record a secret-free `last_error`, and return an actionable prompt telling the user to reconnect in **Settings → Integrations**.
- **HTTP 401 from `mcpfs` vs upstream server error:**
  - HTTP `401` on `POST <mcpfs_url>` means **Axo's `mcpfs` token** was rejected → attempt one single-flight refresh (if refreshable) and retry **only** idempotent operations (`initialize`, `tools/list`, `mcpfs_servers`, `mcpfs_search`) or a `tools/call` that was rejected before reaching the upstream tool (HTTP 401 from the `mcpfs` gateway itself guarantees the upstream tool did not execute). If still 401, mark `mcpfs_connection.needs_sign_in = 1`.
  - A JSON-RPC `200 OK` response with `isError: true` mentioning upstream auth failure (e.g., Linear or ShotKit needs re-auth inside `mcpfs`) MUST **never** drop Axo's `mcpfs` grant; instead, return the upstream error alongside `dashboardUrl` (`https://<user>.mcpfs.xyz/mcp_servers`) so the user can re-auth that single server inside `mcpfs`.

### Timeout Budgets & Cancellation Safety

- **Turn-start server/catalog read:** 3,000 ms deadline (`CLOUD_TOOL_DISCOVERY_TIMEOUT_MS`); reads cached `servers_json` / `tools_cache_json` from `AxoAccountManager` SQLite so turn startup never blocks on remote `mcpfs` network latency, triggering background refresh via `ctx.waitUntil()` when stale (> 15 minutes).
- **Explicit `mcpfs_sync` / on-demand refresh:** 15,000 ms deadline.
- **`mcpfs_call` execution:** default and ceiling **120,000 ms** (configurable per call via `timeoutMs` in `1_000..120_000`). Both `withCloudToolDeadline` in `cloud-tools.ts` and `McpfsClient` (`src/mcpfs/client.ts`) honor the exact call deadline, unlike the legacy 30s / 60s caps.
- **No blind retries on uncertain outcomes:** If `mcpfs_call` aborts, times out, or drops mid-flight after the POST was transmitted, record `outcome = "unknown"` in `CallLog` and return `{ error, outcome: "unknown" }` to the model — never automatically replaying potentially side-effecting external actions.

### Multi-Tenant Isolation & SSRF Defenses

- **Per-account DO isolation:** Every `mcpfs` connection, OAuth client, token, and server cache lives strictly inside the owning account's `AxoAccountManager` SQLite storage, sealed with account-bound Keyring AAD (`mcpfs-client\0<accountId>`, `mcpfs-grant\0<accountId>`).
- **Caller verification:** Worker-internal `callCloudMcpfsTool` verifies `cloudToolSource({ hostId, sessionId })` (confirming the caller is this account's deterministic cloud host UUID with an existing session) before dispatching.
- **Endpoint validation & redirect refusal:** `connectMcpfs(url)` enforces `https://`, rejects embedded credentials, loopback/private/link-local/metadata IP literals, and Axo's own origin (`axo.leostera.dev`) to prevent SSRF or auth-loop footguns. Every outbound OAuth and MCP `fetch` uses `redirect: "manual"` (never forwarding bearer tokens across redirects).
- **Response caps:** `MAX_RESPONSE_BYTES = 4 MiB` on `mcpfs` HTTP/SSE responses; `CLOUD_TOOL_OUTPUT_BYTES = 64 KiB` on serialized tool output returned to LLM context (preserving valid UTF-8 boundaries).
- **Interactive consent / elicitation:** External `mcpfs` tools inherit the upstream server's scopes inside `mcpfs`. For sensitive actions, Axo Cloud continues to use native `elicitation_create` to ask the human before calling `mcpfs_call`.

### Observability & Auditability

- **Tamper-evident `CallLog`:** Every `mcpfs_call` records `start` (before network send, sealed input truncated at 64 KiB) and `finish` (`ok | error | unknown`, `durationMs`, sanitized error ≤ 512 chars) into `connection_calls` + `call_chain`, using `service = "mcpfs"` (or `mcpfs:<server>`) and `tool = "<server>.<tool>"`.
- **Structured Worker events (`src/observability.ts`):** Emit sampled `mcpfs_oauth`, `mcpfs_sync`, and `mcpfs_call` events with `{ outcome, server, durationMs, timeoutMs, httpStatus }` — never logging bearer tokens, OAuth codes, tool inputs, or upstream response bodies.

### Invariants & Validation Plan

- `specs/mcpfs/connection.spock`: models single-connection lifecycle, OAuth flow cookie/account binding, `grant_types_supported` registration, single-flight generation-fenced refresh, and `needs_sign_in` transitions.
- Worker unit & E2E tests covering: RFC 9728/8414 discovery with `grant_types_supported: ["authorization_code"]` (no `refresh_token`) AND with `["authorization_code", "refresh_token"]`; 120s timeout propagation & mid-flight abort producing `outcome: "unknown"`; HTTP 401 refresh vs upstream `isError: true` non-eviction; self-mount (`axo.leostera.dev/mcp`) exclusion from default `mcpfs_search`; and `CloudProviders` ChatGPT `appOAuth` → `deviceCode` idempotent migration before Phase 3 table drops.
- Web & iOS UI tests for `Settings → Integrations`, migration checklist visibility, and deep-link generation.

### Drawbacks & Alternatives

- **Dependency on `mcpfs` availability for external tools.** Routing external Cloud tools through `mcpfs` introduces one additional hop (`Axo Worker → mcpfs Worker → upstream MCP server`). In practice both run on Cloudflare Workers, keeping added latency minimal while removing dozens of bespoke Worker integrations and dependencies (`baileys`, `whatsapp-rust-bridge`, `grammy`, `octokit`, `discord.js`).
- **Alternative: keep built-in apps alongside `mcpfs`.** Rejected; maintaining two credential stores, two OAuth stacks, and two Settings catalogs creates permanent drift and catalog bloat.
- **Alternative: connect `mcpfs` as an ordinary `ThirdPartyApps` entry.** Rejected; `ThirdPartyApps` flattens every tool into the 606-tool cloud catalog, caps requests at 30s/60s, fails strict `grant_types_supported` registration, lacks server-level UI/dashboard deep-linking, and keeps all legacy Apps UI and built-in code alive.

### Open Questions

1. **`mcpfs` refresh token support:** Today `https://<user>.mcpfs.xyz/.well-known/oauth-authorization-server` advertises `grant_types_supported: ["authorization_code"]` only. Should `mcpfs` add OAuth 2.1 `refresh_token` issuance (with rotation) alongside Phase 1 so Axo Cloud connections stay long-lived without periodic browser re-auth, or how long are `mcpfs` access tokens currently valid?
2. **`mcpfs` server-catalog protocol:** Does `mcpfs` expose a dedicated lightweight endpoint or MCP tool/resource listing connected upstream servers with their per-server health/auth status (so Axo's Settings → Integrations UI can show per-server status badges and direct per-server sign-in links), or should Phase 1 parse server prefixes from `tools/list` until a structured catalog endpoint is standardized?
3. **`mcpfs_eval` timing:** Should sandboxed Dynamic Worker `mcpfs_eval` (`LOADER`) ship in Phase 1b immediately after `mcpfs_servers` / `mcpfs_search` / `mcpfs_call`, or wait until real Axo Cloud usage shows payload-filtering pressure?
4. **Fate of `codemode.ai.*` (`axo.apps.ai`) and `crates/axo-apps`:** Local GGUF/MLX/Core ML inference (`ai.capabilities`, `ai.list`, `ai.info`, `ai.install`, `ai.load`, `ai.unload`, `ai.run`) currently lives inside `AccountApps` and `axo.apps.run`. Before deleting `AccountApps` and `LOADER` completely in Phase 3, should `ai_*` be promoted into Account Fleet MCP (`https://axo.leostera.dev/mcp`, making it available to local agents via `servers/axo/` and to Axo Cloud directly), or retired?
5. **Legacy `app_accounts` export window:** For users who still have Google/Spotify/Hetzner/Telegram/Wise credentials only in Axo's built-in Apps, how long should Phase 2's read-only Migration Checklist remain live before Phase 3 drops `app_accounts`?
