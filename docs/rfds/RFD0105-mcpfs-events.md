# RFD0105 - Axo: MCP Events (SEP-3415 `io.modelcontextprotocol/events` Webhooks to Cloud & Fleet Agents)

- Feature Name: `mcpfs-events`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-22
- Document Type: Design
- Related: [RFD0101](RFD0101-managed-agents-over-mcp.md), [RFD0102](RFD0102-cloud-ask-axo.md), [RFD0104](RFD0104-first-class-mcpfs.md)

## Summary

Connect `mcpfs`'s event bus to Axo Cloud and fleet agents through **SEP-3415 (`io.modelcontextprotocol/events`, Beta)** over Streamable HTTP MCP JSON-RPC and **Standard Webhooks** signed delivery managed by `AxoAccountManager`. Incoming verified occurrences deduplicate idempotently, advance per-event cursors, refresh Axo's `mcpfs` server/tool inventory on `server.changed`, recover gaps via `events/poll`, and wake matching agents via Axo's durable `agents_prompt` (`followUp` / `steer`) path without holding open SSE streams inside Durable Objects.

## Architecture

### 1. Outbound SEP-3415 Lifecycle (`AxoAccountManager` -> `mcpfs` `POST /mcp`)

Using the account's existing `mcpfs` OAuth 2.1 Bearer grant and `packages/axo-api-worker/src/mcpfs/client.ts` Streamable HTTP client:

1. **Capability Negotiation (`initialize`)**:
   - Axo advertises `capabilities.extensions["io.modelcontextprotocol/events"] = {}` and checks the server's `capabilities.extensions["io.modelcontextprotocol/events"]`.
   - Servers that do not advertise the extension degrade gracefully (`webhookStatus: "unsupported"`) without failing connect or sync.
2. **Discovery (`events/list`)**:
   - Calls `events/list` (`{ resultType: "complete", events: EventType[] }`) and selects advertised core event names supporting webhook delivery:
     `upstream.event`, `resource.changed`, `server.changed`, `elicitation.requested`, `elicitation.resolved`, `workspace.changed`.
3. **Pre-Subscribe Persistence & Webhook Registration (`events/subscribe`)**:
   - Axo maintains one account-level unguessable `hookId` and one Standard Webhooks secret (`whsec_<base64-of-32-random-bytes>`), AES-GCM sealed via `Keyring` with account-bound AAD (`mcpfs-webhook-secret\0<accountId>`), reused across all subscribed event names for the account.
   - **Critical Ordering**: `webhook_hook_id` and `webhook_secret_sealed` are persisted to `mcpfs_connection` **before** calling `events/subscribe` because `mcpfs` sends a signed `{ "type": "verification", "challenge": "<nonce>" }` POST to `callbackUrl` **during** `events/subscribe` before returning `200`.
   - Calls idempotent `events/subscribe` per event name:
     ```json
     {
       "name": "upstream.event",
       "arguments": {},
       "delivery": {
         "mode": "webhook",
         "url": "https://axo.leostera.dev/api/v1/webhooks/mcpfs/<accountId>/<hookId>",
         "secret": "whsec_<base64-of-32-random-bytes>"
       },
       "cursor": "seq:42",
       "ttlMs": null
     }
     ```
   - Immediately persists each returned `{ id: "sub_<hex>", cursor, refreshBefore }` into `mcpfs_connection.webhook_subscriptions_json` (keyed by event name).
4. **Gap & Reconnect Replay (`events/poll`)**:
   - Calls `events/poll` with `{ name, arguments: {}, cursor, maxEvents }` on inbound `gap` control envelopes (via `waitUntil`) and on explicit reconnect catch-up, feeding replayed `EventOccurrence` objects through the same dedup, cursor advancement, and wake pipeline.
5. **Teardown (`events/unsubscribe`)**:
   - On `mcpfs` disconnect or endpoint switch, Axo schedules best-effort `events/unsubscribe` (`{ name, arguments: {}, delivery: { url } }`) for each subscribed event name, wipes local credentials, webhook state, and dedup entries, and returns `410 Gone` for any subsequent deliveries to the stale hook URL.
6. **SEP-3415 JSON-RPC Error Handling**:
   - `-32601` (method not found) degrades cleanly to `"unsupported"`.
   - `-32026` (expired/invalid cursor) clears the stale cursor and retries once without cursor (or from fallback cursor on `gap`).
   - `-32023` (unknown event) skips that event without failing other subscriptions.
   - `-32024` (subscription not found) is treated as idempotent success on `events/unsubscribe`.
   - `-32602` (invalid params), `-32025` (delivery/verification failed), and `-32027` (limit exceeded) record sanitized `lastError` without crashing connect or sync.

### 2. Well-Known Receiver Discovery (`GET /.well-known/mcp-webhook-receiver.json`)

Public, cacheable (`Cache-Control: public, max-age=3600`, `Content-Type: application/json`) discovery document served by `packages/axo-api-worker/src/http/router.ts` (and forwarded by `sites/axo.leostera.dev/src/index.ts`):

```json
{ "receivers": ["/api/v1/webhooks/mcpfs/"] }
```

### 3. Inbound Standard Webhooks Receiver (`POST /api/v1/webhooks/mcpfs/:accountId/:hookId`)

Public route (`packages/axo-api-worker/src/mcpfs/webhook.ts`) with no user session cookie:

- Enforces `POST` (`405`), valid UUID `accountId` + token `hookId` (`400`), and a `256 KiB` body cap on both `Content-Length` and streamed body (`413`).
- Non-existent accounts, disconnected `mcpfs`, and unknown/stale `hookId` all return `410 Gone` (zero account-existence oracle, immediate `mcpfs` self-cleanup).
- Verifies Standard Webhooks headers (`401` on failure):
  - `webhook-id` (`msg_...`)
  - `webhook-timestamp` (unix seconds, `|now - ts| <= 300s`)
  - `webhook-signature` (space-delimited `v1,<base64>` tokens; decodes `secret.slice(6)` from base64, computes `HMAC-SHA256(keyBytes, "${webhook-id}.${webhook-timestamp}.${rawBody}")` as base64, and constant-time matches **any** `v1,<sig>` token to support secret rotation grace windows)
  - `X-MCP-Subscription-Id` (`sub_...`, required and matched against the account's stored subscription IDs for all non-verification envelopes)
- **Control Envelopes** (top-level `type` field):
  - `{ "type": "verification", "challenge": "<nonce>" }` -> returns `200 { "challenge": "<nonce>" }` immediately once `hookId` + Standard Webhooks signature verify (even before `sub_<hex>` is stored); never deduplicated or routed to agents.
  - `{ "type": "gap", "cursor": "..." }` -> returns `200 { "ok": true }` and triggers background `events/poll` catch-up from the stored cursor via `waitUntil`.
  - `{ "type": "terminated", "error": { ... } }` -> marks that remote subscription inactive, records a safe `lastError`, and returns `200 { "ok": true }`.
- **Event Occurrence Envelopes** (no top-level `type` field):
  ```json
  { "eventId": "evt_...", "name": "upstream.event", "timestamp": "...", "data": { ... }, "cursor": "seq:42" }
  ```
  - Deduplicates `eventId` in `mcpfs_event_dedup` (pruned at 7 days / 2,000 rows), returning `200 { "ok": true, "duplicate": true }` on retries or poll overlap.
  - Advances stored `cursor` for `name`.
  - Schedules a debounced background `mcpfs.sync()` via `waitUntil` when `name === "server.changed"`.
  - Dispatches matching agent wakes via `waitUntil` and responds `202 { "ok": true, "delivered": matchedCount }`.

### 4. Agent Subscriptions & Durable Wake Delivery

- Stored in `mcpfs_event_subscriptions` (capped at 128 per account, with additive `events_json` column) with an in-memory write-through cache for zero warm SQLite reads when idle or handling warm webhooks.
- Supports filtering by SEP-3415 `events` names and/or `topics` aliases (`upstream`, `resources`, `servers`, `elicitations`, `workspaces`), `servers`, `eventTypes`, and `uriPrefixes` cleanly extracted from `name` + `data`.
- Exposed via three tools on both Axo Cloud (`cloud-tools.ts`, gated on `mcpfs` connected, defaulting `agentId` to the calling Cloud session) and Account Fleet MCP (`/mcp` in `account-tools.ts`, requiring explicit `<host>:<sessionId>` and `agents:manage` scope; excluded from `/mcp/managed-agents` to keep `mcp/managed-agents/` standalone):
  - `mcpfs_events_subscribe`
  - `mcpfs_events_unsubscribe`
  - `mcpfs_events_list`
- Wakes dispatch through `AxoHostDO.mcpCall` (`agents_prompt` with `delivery: "followUp" | "steer"` and deterministic `requestId: "mcpfs-evt:<subId>:<eventId>"`, falling back to KeystoneDB offline inbox when a physical host is offline). Archived/deleted/revoked agents auto-clean their stale subscriptions.
