# RFD0101 Implementation Checklist — Managed Agents over MCP

Tracks the phased implementation of [RFD0101](RFD0101-managed-agents-over-mcp.md) and [`dev.leostera.mcp/managed-agents`](../../mcp/managed-agents/specification/draft/managed-agents.md).

## Grounded codebase notes

Axo already implements several pieces RFD0101 originally listed as missing, plus a few edge cases that need explicit handling:

- **At-most-once prompts (`CommandId`)**: `pi-axo` (`packages/pi-axo/src/remote-commands.ts`) writes `axo.command` receipts before user messages, deduplicates `commandId`, and stops runs by `StopTarget` (`crates/axo-protocol/src/commands.rs`, `crates/axo-server/src/remote.rs`). Codex and OpenCode adapters accept command IDs too.
  - `requestId` needs a durable **ledger** mapping `(principal, agent, requestId)` → `(submissionId, commandId, fingerprint)`.
  - **Gap to close (Phase 2/3)**: `RemoteCommands.stop()` only aborts a *running* turn; it cannot dequeue a held (`axo.command.queued`) prompt, and `restore()` replays queued entries without receipts. Cancelling queued submissions needs a dequeue + tombstone entry (`axo.command.cancelled`), and `agents_cancel` without `submissionId` needs a stop path that does not require `StopTarget`'s non-empty guard.
  - **Gap to close (Phase 2)**: `RemoteCommands` only takes `followUp | steer | interrupt` (not `turn`). `agents_prompt` must uphold both §7.2 (record durably before delivery) and §5.4 (never leave a refused `busy`/`agentUnavailable` submission recorded).
- **Principals**: `crates/axo-server/src/callers.rs` and `crates/axo-server/src/session/prompts.rs::Origin` already classify callers once at ingress. That evolves into `Principal` (`Person`, `Session`, `LocalUser`, `Remote`).
- **MCP binding & naming**: `crates/axo-mcp` currently opens with `axo.mcp.open { sessionId }`. Moving to a `Principal`-scoped server lets unbound local callers (`LocalUser`) omit session-only tools (`self`, `whoami`, `terminal_write`, timers). Existing `crates/axo-server/src/agents.rs` (`axo.agents.list`) will be absorbed into `crates/axo-server/src/agents/`. The new pure domain crate is named `crates/axo-managed-agents` to stay distinct from `crates/axo-agent` (harness adapters).

## Recorded decisions

1. **Local scripts (`LocalUser`)**: non-Session local processes on the Mac act as `LocalUser` and see every agent (matching RFD0100). Session-only MCP tools are omitted when no Session is bound.
2. **Clean cutover in Phase 3**: remove `session_create`, `session_prompt`, `session_catalog` (and retire `session_ping` if redundant) from `axo-mcp` with no legacy aliases; rewrite the agent brief to match.
3. **AXP archival in Phase 6**: remove `axp/` from the tree once the second server passes conformance (history stays in git). Confirm separately before taking down `axp.leostera.dev`.
4. **Spec home**: keep `mcp/` in `leostera/axo` while building the reference server; split to `mcp.leostera.dev` once the second independent server exists.

## Target architecture

```text
crates/axo-managed-agents (pure, no IO)  Agent, Submission, Delivery, states, ids, fingerprints,
                                         Principal, access & attenuation rules, error codes/retry
crates/axo-store                         migrations: agent_owners, submissions
crates/axo-server/src/agents/            service: create, prompt, track, cancel, archive, history;
                                         absorbs agents.rs; startup reconciliation from transcript
crates/axo-mcp                           Principal-scoped MCP server; 8 agents_* tools; Tasks
packages/axo-api-worker + relay          per-host Streamable HTTP MCP endpoint forwarding
                                         opaque `axo.remote.mcp` with caller identity
mcp/managed-agents/                      schema/draft/schema.ts → JSON Schema, conformance kit
specs/agents/managed-agents.spock        Spock formal model + negative controls
```

## Invariants preserved in every phase

- Each `(principal, agent, requestId)` reaches the agent at most once and is recorded before delivery; refused calls (`busy`, `unsupported`, `agentUnavailable`, `limitExceeded`) are never recorded.
- Terminal submission states are immutable; restarts settle open submissions from the transcript.
- `agents_cancel { submissionId }` stops only that submission's turn or tombstones that queued submission; never stops an unseen turn.
- Only the authenticated person answers `input_required` questions (RFD0077 unchanged).
- Unseen agents are answered as `unknownAgent`, never `forbidden`.
- Child agents never exceed their creator's authority (workspace, harness, model, isolation, limits).
- No credentials appear in history, replies, or tool results.

---

## Phase 0: Executable spec (no Axo runtime changes)

- [x] `mcp/managed-agents/schema/draft/schema.ts` + generated `managed-agents.schema.json` (JSON Schema 2020-12) and schema sync/example validation tests.
- [x] `specs/agents/managed-agents.spock` modelling delivery (`followUp`, `steer`, `turn`, `interrupt`), idempotency ledger (including refuse-vs-record race), queued cancel + restart tombstone, Tasks, consent, ownership, and attenuation — with failing negative-control variants for every safety invariant.
- [x] `specs/conformance/agents/managed-agents.spock.test.ts` witness traces wired into `specs/BUILD.bazel`.
- [x] `mcp/managed-agents/conformance/` transport-agnostic suite (stdio + HTTP) verified against a trivial fake server.

## Phase 1: Domain and storage (internal, behaviour unchanged)

- [x] New pure crate `crates/axo-managed-agents` with unit + property tests (ids, fingerprints, cursor round-trips, state machine, access & attenuation rules, error codes with retry hints).
- [x] Store migrations in `crates/axo-store`:
  - `submissions(id, session_id, principal, request_id, fingerprint, delivery, command_id, state, reply, error, created_at, updated_at)` with `UNIQUE(principal, session_id, request_id)`.
  - `agent_owners(session_id, principal, idempotency_key, fingerprint, created_at)` retaining idempotency keys across `archive`.
- [x] Refactor `crates/axo-server/src/callers.rs` to return `Principal` (`Person`, `Session`, `LocalUser`, `Remote(account, client)`) and derive `prompts.rs::Origin` from it.

## Phase 2: First vertical slice (local + Pi)

- [x] Allow `axod mcp` without a Session to serve `LocalUser` over stdio (omitting session-only tools).
- [x] Implement 5 tools: `agents_list`, `agents_get`, `agents_create` (`idempotencyKey`), `agents_prompt` (ledger + `CommandId` + refuse-without-recording + `turn` handling), `agents_submission` (`waitMs`).
- [x] Turn tracking: `queued` → `running` on `axo.command` receipt in transcript; `completed` on Pi end-of-run with last assistant text (shared by joined `steer` submissions); `failed`/`dropped` on Pi error/exit.
- [x] Startup reconciliation in `axod`: settle open submissions from the transcript.
- [x] End-to-end tests with real `axod` + fake Pi, including killing `axod` mid-turn.

## Phase 3: Full local surface + clean cutover

- [x] Implement `agents_history` (`messages` pages from transcript, tagging user items with `submissionId` via `axo.command` receipt).
- [x] Implement `agents_cancel`: `StopTarget` for running turns, queued dequeue + `axo.command.cancelled` tombstone in `pi-axo`, and stop-running-only path when `submissionId` is omitted.
- [x] Implement `agents_delete` (`mode: "archive"`), dropping queued submissions as `dropped` and keeping history readable.
- [x] Enforce ownership & attenuation: a Session sees only what it created; child Sessions stay inside its folder, harnesses, and limits; unseen agents return `unknownAgent`.
- [x] Remove `session_create`, `session_prompt`, `session_catalog` (and evaluate `session_ping` — kept as Pi health/wake helper) from `axo-mcp`; rewrite agent brief. Keep `whoami`, `self`, `terminal_*`, `apps_*`, `computer`, and timers.
- [x] Run `mcp/managed-agents/conformance` against local `axod` over stdio.

## Phase 4: MCP `2026-07-28` and Tasks

- [x] Support both `2025-06-18` (`initialize` + `capabilities.experimental`) and `2026-07-28` (`server/discover` + `capabilities.extensions`) in `axo-mcp`.
- [x] Implement `io.modelcontextprotocol/tasks` for `agents_prompt` backed directly by the `submissions` table (`taskId == submissionId`).

## Phase 5: Remote MCP over relay

- [x] Expose per-host Streamable HTTP MCP endpoint with OAuth (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `POST /api/v1/account/hosts/:host/mcp`) on `packages/axo-api-worker`.
- [x] Forward opaque `axo.remote.mcp` frames with caller identity over the existing host relay socket.
- [x] Handle `axo.remote.mcp` in `axod` via `axo-mcp` definitions & `agents::service` as a `Remote(account, client)` principal (never elevating to `Person` for RFD0077 answers).
- [x] Pass `mcp/managed-agents/conformance` over Streamable HTTP against the Worker + real `axod` (`//packages/axo-api-worker:managed_agents_mcp_test`: 13/13 scenarios, 0 skips). *(Note: mounting live in `mcpfs` as `servers/axo` awaits production deploy.)*

## Phase 6: Breadth and clean-up

- [x] Declare Codex, OpenCode, and Claude Code harnesses with only the deliveries each adapter genuinely supports (`crates/axo-mcp/src/lib.rs`, `crates/axo-server/src/agents/service.rs`, verified in `crates/axod/tests/conformance/managed_agents.rs`).
- [x] Pass `mcp/managed-agents/conformance` with a second independent server (`mcp/managed-agents/reference-worker/server.ts`, `//mcp/managed-agents:worker_conformance_test`: 13/13 scenarios, 0 skips), and cut the first dated snapshot (`mcp/managed-agents/specification/2026-12-10/` & `mcp/managed-agents/schema/2026-12-10/`).
- [x] Remove `axp/` from the tree (`sites/axp.leostera.dev` kept intact pending explicit confirmation before takedown).
