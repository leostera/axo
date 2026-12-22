# RFD0105 - Axo: MCP Events (`mcpfs` Signed Webhooks to Cloud & Fleet Agents)

- Feature Name: `mcpfs-events`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-22
- Document Type: Design
- Related: [RFD0101](RFD0101-managed-agents-over-mcp.md), [RFD0102](RFD0102-cloud-ask-axo.md), [RFD0104](RFD0104-first-class-mcpfs.md)

## Summary

Connect `mcpfs`'s event bus to Axo Cloud and fleet agents through one account-level signed webhook subscription managed by `AxoAccountManager`. Incoming verified events deduplicate idempotently, refresh Axo's `mcpfs` server/tool inventory on `server.changed`, and wake matching agents via Axo's durable `agents_prompt` (`followUp` / `steer`) path without holding open SSE streams inside Durable Objects.

## Architecture

### 1. Outbound Account Subscription (`AxoAccountManager` -> `mcpfs`)

Using the account's existing `mcpfs` OAuth 2.1 Bearer grant (`packages/axo-api-worker/src/mcpfs/connection.ts`), `McpfsConnection` registers and upserts one subscription via `POST <mcpfsOrigin>/api/events/subscriptions`:

```json
{
  "externalId": "axo:<accountId>",
  "callbackUrl": "https://axo.leostera.dev/api/v1/webhooks/mcpfs/<accountId>/<hookId>",
  "secret": "whsec_<48-hex-chars>",
  "topics": ["upstream", "resources", "servers", "elicitations"],
  "label": "axo-cloud"
}
```

- Stored in additive columns on `mcpfs_connection` (`webhook_id`, `webhook_hook_id`, `webhook_secret_sealed`, `last_delivered_seq`). The webhook secret is AES-GCM sealed via `Keyring` with account-bound AAD (`mcpfs-webhook-secret\0<accountId>`).
- Registration runs automatically after `connect`, OAuth `completeFlow`, `sync`, and `mcpfs_events_subscribe`. If `mcpfs` returns `404`, `405`, or `501` during rollout, Axo degrades gracefully without failing connect/sync.
- On `mcpfs` disconnect, Axo schedules best-effort `DELETE <mcpfsOrigin>/api/events/subscriptions/:id`, wipes local webhook & dedup state, and returns `410 Gone` for subsequent deliveries to the stale hook URL.
- Optional catch-up (`GET <mcpfsOrigin>/api/events/history?afterSeq=<lastSeq>&limit=50`) replays missed v1 envelopes through the same dedup and wake pipeline and no-ops cleanly on `404`.

### 2. Inbound Signed Webhook Receiver (`POST /api/v1/webhooks/mcpfs/:accountId/:hookId`)

Public route (`packages/axo-api-worker/src/mcpfs/webhook.ts`) with no session cookie:

- Enforces `POST` (`405`), valid UUID `accountId` + token `hookId` (`400`), and a `256 KiB` body cap on both `Content-Length` and streamed body (`413`).
- Non-existent accounts, disconnected `mcpfs`, and unknown/stale `hookId` all return `410 Gone` (zero account-existence oracle, immediate `mcpfs` self-cleanup).
- Verifies `X-Mcpfs-Timestamp` (`|now - ts| <= 300s`), `X-Mcpfs-Subscription-Id` matching stored `webhook_id`, and constant-time `X-Mcpfs-Signature: sha256=<hex>` over `HMAC-SHA256(secret, "${timestamp}.${rawBody}")` (`401` on failure).
- Deduplicates `X-Mcpfs-Event-Id` in `mcpfs_event_dedup` (pruned at 7 days / 2,000 rows), returning `200 { ok: true, duplicate: true }` on retries.
- Advances `last_delivered_seq = MAX(last_delivered_seq, seq)`, schedules a debounced background `mcpfs.sync()` on `servers`/`server.changed`, dispatches agent wakes via `waitUntil`, and responds `202 { ok: true, delivered: matchedCount }`.

### 3. Agent Subscriptions & Durable Wake Delivery

- Stored in `mcpfs_event_subscriptions` (capped at 128 per account) with an in-memory write-through cache for zero warm SQLite reads when idle or handling warm webhooks.
- Exposed via three tools on both Axo Cloud (`cloud-tools.ts`, gated on `mcpfs` connected, defaulting `agentId` to the calling Cloud session) and Account Fleet MCP (`/mcp` in `account-tools.ts`, requiring explicit `<host>:<sessionId>` and `agents:manage` scope; excluded from `/mcp/managed-agents` to keep `mcp/managed-agents/` standalone):
  - `mcpfs_events_subscribe`
  - `mcpfs_events_unsubscribe`
  - `mcpfs_events_list`
- Wakes dispatch through `AxoHostDO.mcpCall` (`agents_prompt` with `delivery: "followUp" | "steer"` and deterministic `requestId: "mcpfs-evt:<subId>:<eventId>"`, falling back to KeystoneDB offline inbox when a physical host is offline). Archived/deleted/revoked agents auto-clean their stale subscriptions.
