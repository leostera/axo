# Managed Agents

**Extension identifier:** `dev.leostera.mcp/managed-agents` · **Status:** `2026-12-10` snapshot · [Snapshot (`2026-12-10`)](specification/2026-12-10/managed-agents.md) · [Draft](specification/draft/managed-agents.md)

An MCP server that hosts durable agents declares this extension and offers tools with fixed names and schemas. Any controller (a script, an MCP host, another agent) can then create an agent, give it work, learn when that work is done, read what it did, and stop or delete it, the same way on every server. The frozen snapshot has eight core tools; the working draft adds `agents_update` for descriptive metadata and optional `agents_sessions` for conversation links.

```text
agents_list         agents_get          agents_create       agents_update
agents_prompt       agents_submission   agents_history      agents_cancel
agents_delete
# Optional: sessions: true
agents_sessions
```

What it guarantees:

- **At most once.** Every message carries a `requestId`; resending after an unknown outcome never delivers it twice.
- **Explicit delivery.** A message waits for the current turn, joins it, runs only if idle, or interrupts it.
- **Observable completion.** A submission ends when its turn ends, by polling or as an MCP Task.
- **Ownership.** A principal sees and steers only the agents it may, and controlling an agent never lets it answer the person.
- **Honest isolation.** A server states what it confines its agents to and never claims more.

What it leaves to each server: how agents run, which harnesses and models, where history is stored, and how its agents get credentials for their own tools.

The draft adds optional `purpose` (why an agent exists) and `statusText` (current activity), trimmed to nonempty text of at most 200 characters. `agents_update` changes `name`, `purpose`, and/or `statusText`; omitted fields stay unchanged and `null` clears either optional field. These fields do not alter instructions, lifecycle status, or authority. The typed client exposes `update(...)`.

The draft also adds optional `Agent.sessionId` and `agents_create({ sessionId })`, both opaque ids. With `sessions: true`, `agents_sessions({ agentId, limit?, cursor? })` returns `{ agentId, currentSessionId?, sessions, nextCursor? }`. Links carry `id`, a `current | branch | previous | archived` role, and optional parent/timestamps. The typed client exposes `sessions(...)`; backends can implement `sessions(input)` or the tool-key form `agents_sessions(input)`. Inputs are strict and pages are bounded to 1–100 links. The bridge has no imports or dependency on a separate sessions extension or any grouping model.

Optional session and supervision tools are registered only when their respective capability is explicitly `true`, even if backend handlers exist. Session inspection does not promise attachment support: fake/reference servers expose one distinct current transcript per agent and reject `agents_create({ sessionId })` with `unsupported`, without consuming the create key. They never silently ignore it.

Conformance implementations (the draft suite also checks metadata, session links, pagination, strict validation, capability gating, attachment behavior, and ownership):

1. **Axo (`axod` + `axo-api-worker`)** ([RFD0101](../../docs/rfds/RFD0101-managed-agents-over-mcp.md)) — local JSON-RPC conformance in `crates/axod/tests/conformance/managed_agents.rs` (`cargo test -p axod --test conformance_managed_agents`) and remote Streamable HTTP over relay in `packages/axo-api-worker/tests/managed-agents-mcp-e2e.test.ts` (`pnpm --dir packages/axo-api-worker run test:relay`).
2. **Worker Reference Server** ([`reference-worker/server.ts`](reference-worker/server.ts)) — standalone Web-Standards / Cloudflare Workers Streamable HTTP server (`node --import tsx --test mcp/managed-agents/tests/worker-conformance.test.ts`).

Executable artifacts:

- **Frozen snapshot (`2026-12-10`):** [`specification/2026-12-10/managed-agents.md`](specification/2026-12-10/managed-agents.md) and [`schema/2026-12-10/managed-agents.schema.json`](schema/2026-12-10/managed-agents.schema.json)
- **Working draft schema:** [`schema/draft/schema.ts`](schema/draft/schema.ts) and generated [`schema/draft/managed-agents.schema.json`](schema/draft/managed-agents.schema.json)
- **Formal model:** [`specs/agents/managed-agents.spock`](../../specs/agents/managed-agents.spock)
- **Conformance kit:** [`conformance/`](conformance/) (`node --import tsx --test mcp/managed-agents/tests/*.test.ts`)
