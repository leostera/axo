# MCP extensions under `dev.leostera.mcp`

Unofficial [MCP](https://modelcontextprotocol.io) extensions, identified under the `dev.leostera.mcp/` prefix ([SEP-2133](https://modelcontextprotocol.io/seps/2133-extensions)). They are not MCP project extensions and are not endorsed by MCP's maintainers. They are meant to be published at `mcp.leostera.dev`.

| Extension | Status | What |
| --- | --- | --- |
| [`dev.leostera.mcp/sessions`](sessions/) | Draft | Durable append-only session logs: list, read, append, search, fork, merge, rebase, redact, translate, archive and share. |
| [`dev.leostera.mcp/managed-agents`](managed-agents/) | Draft | Create, prompt, observe and stop durable agents hosted by an MCP server. |

Conventions, following the official extension repositories:

- Each extension has `specification/draft/<name>.md` and, once released, dated snapshots `specification/<YYYY-MM-DD>/` that never change.
- A breaking change gets a new identifier (`…-v2`).
- Identifiers name the protocol, never a product: Axo, mcpfs or any other server may implement them.
