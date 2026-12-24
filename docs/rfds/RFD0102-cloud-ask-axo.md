# RFD0102 - Axo Cloud: an always-online agent host

- Feature Name: `cloud-ask-axo`
- Status: Implemented (Cloud Ask Axo Slice 2)
- Author: leostera
- Start Date: 2026-12-21
- Document Type: Implementation snapshot
- Related: [RFD0018](RFD0018-session-sync-and-client-delivery.md), [RFD0033](RFD0033-session-controls-for-clients.md), [RFD0101](RFD0101-managed-agents-over-mcp.md)

## Summary

Each account owns one deterministic **Axo Cloud** virtual host. Its existing HostDO runs a bounded streaming agent loop, writes native Pi/3 transcripts through SessionDO, and exposes the same client and Fleet protocols as a physical host. Ask Axo targets this host rather than depending on a Mac being awake. Cloud sessions are general sessions: they can participate in projects and supervision; the account assistant is one reserved session, not another runtime.

## Motivation

An account assistant that runs on a Mac disappears when that Mac sleeps. The person should still be able to ask about projects, use connected apps, answer questions, and delegate work to machines that are online. A parallel chat API or transcript format would split history, clients, model controls and supervision into incompatible implementations.

## Guide

Ask Axo opens a conversation on Axo Cloud. With no connected provider, creation still succeeds, the model is null, and the composer links to **Settings → Providers**. The account can connect Anthropic, OpenAI/Codex, xAI or Gemini using the existing provider setup. Returning refreshes available models without sending the saved draft automatically.

Cloud can inspect Fleet, manage projects and agents, call connected third-party MCP servers, built-in apps and asset tools, and ask the person through the existing question cards. Cloud cannot run a local shell or access a local filesystem. Coding and machine actions must be delegated to an online physical host. A disconnected host is a visible blocked target, never evidence that work ran.

Moving the Ask Axo shortcut retires its old physical-host binding only. The old session and transcript remain available in ordinary history.

## Reference

### Ownership and protocols

`src/cloud-contracts/host.ts` derives a UUIDv8 host ID from the account ID with a domain-separated SHA-256 digest. AccountManager inserts one `host_kind=cloud` row and initializes the existing HostDO. Its generation equals its deterministic ID and its presence is always online. It has no daemon credential or registration, pairing, rename or revoke path.

HostDO routes validated remote commands and Fleet MCP calls internally. `cloud-agent/runtime.ts` owns session creation, model selection, per-session queues, abort scopes and the loop. `cloud-agent/transcript.ts` serializes native Pi/3 appends, including queued-command receipts, assistant messages and tool results. Existing HostDO append fanout, status reporting, queue processing and OTP-style supervision remain authoritative.

Current project assignment is read and confirmed from the account at prompt delivery and read again for each model round. Project guidance is user-provided context, not a grant of permissions. No role is inferred from conversation history.

### Providers and tools

Connected providers discover their account-authenticated live model catalogs instead of treating a static preview as availability. Discovery runs in parallel under a shared three-second deadline, with a five-minute single-flight cache scoped to credential identity and generation. Retired models are not silently substituted for explicit user defaults; an unavailable selected model gives actionable, secret-free feedback.

Provider adapters stream Anthropic Messages, OpenAI Responses (including Codex OAuth), xAI chat completions and Gemini SSE. They preserve provider-native reasoning/signature replay where needed, normalize usage and tool calls, retain partial output on failures, and propagate cancellation. Credentials stay in account-owned provider storage; upstream error bodies are not reflected into transcripts.

The cloud tool registry receives the existing account Fleet definitions and dispatcher by injection. The HTTP MCP endpoint and cloud calls share `src/mcp/account-tools.ts`; cloud-agent modules do not import parent Durable Object or HTTP implementations. App tool names are deterministic, provider-safe opaque dispatch keys, while core Fleet tool names remain unchanged. AccountApps reuses its existing discovery, authorization, logging and dispatch for built-in apps, third-party MCP and assets. Local shell/filesystem adapters are not exposed. When the combined catalog exceeds 120 tools, Fleet names remain direct and app/MCP tools use schema discovery plus an app-only invocation router. This keeps advertised functions below provider limits without removing any connected tool or bypassing its existing validation/authorization path.

Own-session `elicitation_create` uses an abort-bound in-worker waiter. HostDO retains the shared question history, notices, notifications and blocked supervision signals. Only the authenticated person's resolution path accepts answers. Form values are schema checked and excluded from resolution broadcasts. Explicit questions for another host retain Fleet routing. Eviction cancels persisted cloud cards; approvals and waiters are never restored or replayed.

### Durability and bounds

- Prompt acceptance follows a committed queued-command receipt; request IDs bind to their original session, text and delivery mode. Fleet responses use the shared managed-agent schemas: model strings, `modelId` configuration, status-array filters, `nextCursor` listing, and queued/running/completed/failed/cancelled submission states.
- Managed-agent history is normalized into user, assistant, tool-call, tool-result and notice items. Scoped record/part cursors page in either direction without whole-history reads, including when one native assistant record contains more tool calls than a page.
- Active/queued work keeps a durable HostDO wakeup, composed with existing lease and notification deadlines; idle hosts do not poll. Each cloud HostDO wake starts recovery, even if the account object stayed alive. Startup reconciles interrupted acceptance against committed receipts. Ambiguous running work is failed, not replayed; missing tool outcomes are recorded as uncertain before the failed turn.
- Follow-ups wait, steering joins the next loop boundary, interrupts take priority, and stop targets observed turns or named submissions rather than an unrelated later turn.
- The loop has no default tool-round cap (callers may opt into a finite `maxToolRounds` limit), at most 32 queued prompts per session and 16 active session drains per host. Context uses a bounded transcript suffix. Tool discovery and calls have isolated deadlines and byte-bounded output; an indefinite human question is bounded by its parent abort scope instead of a zero-ms timer.
- Branches verify source ownership/checkpoints and cap the source at 8 MiB. Native appends use batches of at most 64 records. Retries resume only a verified copied prefix in the same idempotent destination.
- Missing provider operations return `-32010`: `Connect a cloud provider in Settings → Providers to use Axo Cloud.` Creation and an empty model catalog remain available.

### Rollout and validation

Only the Worker and web deliverables change; existing physical clients and daemon binaries are not rebuilt or restarted. Deploy integrated main through the existing Cloudflare build pipeline and verify its commit, public assets and health endpoint. Protocol tests, Worker typechecking/core tests, provider/tool/runtime tests, Web model/browser tests, site typechecking/build and a semguard baseline comparison gate integration. Structured `cloud_turn` events record started, completed, aborted, failed and recovered outcomes without prompt text or credentials.

## Drawbacks

The Worker now owns an agent runtime and provider protocol maintenance. A Worker restart can interrupt a turn, and ambiguous external actions require reconciliation instead of transparent retry. Cloud has no local workspace, shell, terminal or physical computer surface. Attachment input in cloud prompts is explicitly refused in this slice; uploaded assets remain accessible through account tools. Provider catalogs and tool schemas remain subject to upstream limits.

## Alternatives

Keeping the Mac assistant is simpler but preserves the asleep-machine failure. A separate cloud daemon adds another availability and deployment boundary. A separate chat API duplicates the already-shipped protocols, transcript storage and clients. Reusing HostDO and SessionDO keeps those contracts intact while making execution location explicit.

## Out of scope

Persistent cloud timers, a project coordinator product UX, attachment-to-provider conversion, automatic external-action replay and local machine emulation are independent changes, not implicit capabilities of this host.
