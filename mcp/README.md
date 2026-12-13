# MCP specifications under `dev.leostera.mcp`

Specifications published under the `dev.leostera.mcp/` namespace (`mcp.leostera.dev`). They are unofficial and are not endorsed by MCP's maintainers.

## MCP Extensions

Protocol-level [MCP](https://modelcontextprotocol.io) extensions ([SEP-2133](https://modelcontextprotocol.io/seps/2133-extensions)), negotiated under `capabilities.extensions`:

| Extension | Status | What |
| --- | --- | --- |
| [`dev.leostera.mcp/sessions`](sessions/) | Draft | Durable append-only session logs: list, read, append, search, fork, merge, rebase, redact, translate, archive and share. |
| [`dev.leostera.mcp/managed-agents`](managed-agents/) | Draft | Create, prompt, observe and stop durable agents hosted by an MCP server. |

## MCP Server Protocols

Reusable server-side tool contracts and wire schemas built on standard MCP `tools/list` and `tools/call`. Any MCP server may implement one of these contracts so any MCP client or agent can drive it programmatically without product-specific adapters:

| Protocol | Status | What |
| --- | --- | --- |
| [`dev.leostera.mcp/timers`](timers/) | Draft | One-shot (`after`) and recurring (`interval`) delayed message timers with owner isolation and no catch-up bursts. |
| [`dev.leostera.mcp/terminals`](terminals/) | Draft | Interactive PTY management: list, create, write, read screen/scrollback, resize, signal, and close. |
| [`dev.leostera.mcp/computer-use`](computer-use/) | Draft | Accessibility-first, human-gated desktop automation with an out-of-band zero-secret input side channel. |

## Conventions

- Each specification has `specification/draft/<name>.md`, executable Zod schemas in `schema/draft/schema.ts`, and a generated JSON Schema 2020-12 bundle `schema/draft/<name>.schema.json`.
- Once released, dated snapshots live under `specification/<YYYY-MM-DD>/` and never change.
- A breaking change gets a new identifier (`…-v2`).
- Identifiers name the protocol, never a product: any server or client may implement them.
