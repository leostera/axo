# Managed Agents

**Extension identifier:** `dev.leostera.mcp/managed-agents` · **Status:** `2026-12-10` snapshot · [Snapshot (`2026-12-10`)](specification/2026-12-10/managed-agents.md) · [Draft](specification/draft/managed-agents.md)

An MCP server that hosts durable agents declares this extension and offers eight tools with fixed names and schemas. Any controller (a script, an MCP host, another agent) can then create an agent, give it work, learn when that work is done, read what it did, and stop or delete it, the same way on every server.

```text
agents_list         agents_get          agents_create       agents_prompt
agents_submission   agents_history      agents_cancel       agents_delete
```

What it guarantees:

- **At most once.** Every message carries a `requestId`; resending after an unknown outcome never delivers it twice.
- **Explicit delivery.** A message waits for the current turn, joins it, runs only if idle, or interrupts it.
- **Observable completion.** A submission ends when its turn ends, by polling or as an MCP Task.
- **Ownership.** A principal sees and steers only the agents it may, and controlling an agent never lets it answer the person.
- **Honest isolation.** A server states what it confines its agents to and never claims more.

What it leaves to each server: how agents run, which harnesses and models, where history is stored, and how its agents get credentials for their own tools.

Implementations passing 13/13 conformance scenarios:

1. **Axo (`axod` + `axo-api-worker`)** ([RFD0101](../../docs/rfds/RFD0101-managed-agents-over-mcp.md)) — local stdio (`//mcp/managed-agents:axod_conformance_test`) and remote Streamable HTTP over relay (`//packages/axo-api-worker:managed_agents_mcp_test`).
2. **Worker Reference Server** ([`reference-worker/server.ts`](reference-worker/server.ts)) — standalone Web-Standards / Cloudflare Workers Streamable HTTP server (`//mcp/managed-agents:worker_conformance_test`).

Executable artifacts:

- **Frozen snapshot (`2026-12-10`):** [`specification/2026-12-10/managed-agents.md`](specification/2026-12-10/managed-agents.md) and [`schema/2026-12-10/managed-agents.schema.json`](schema/2026-12-10/managed-agents.schema.json)
- **Working draft schema:** [`schema/draft/schema.ts`](schema/draft/schema.ts) and generated [`schema/draft/managed-agents.schema.json`](schema/draft/managed-agents.schema.json)
- **Formal model:** [`specs/agents/managed-agents.spock`](../../specs/agents/managed-agents.spock)
- **Conformance kit:** [`conformance/`](conformance/) (`node --import tsx --test mcp/managed-agents/tests/*.test.ts`)
