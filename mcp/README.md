# MCP extensions under `dev.leostera.mcp`

Specifications and MCP TypeScript SDK (`@modelcontextprotocol/server@2.5+` / `@modelcontextprotocol/client@2.5+`) extensions published under the `dev.leostera.mcp/` namespace (`mcp.leostera.dev`). They are unofficial and are not endorsed by MCP's maintainers.

## Extensions

Every directory below implements the [MCP Extensions framework](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/advanced/extensions.md) (`ServerExtension` & `ClientExtension` via `{ id, setup(ctx) }`, negotiated under `capabilities.extensions`), backed by executable Zod 4 schemas and generated JSON Schema 2020-12 bundles:

| Extension | ID | Factory | What |
| --- | --- | --- | --- |
| [`managed-agents`](managed-agents/) | `dev.leostera.mcp/managed-agents` | `managedAgentsExtension` | Create, prompt, observe, cancel, and delete durable agents. |
| [`sessions`](sessions/) | `dev.leostera.mcp/sessions` | `sessionsExtension` | Durable append-only session logs: list, read, append, search, fork, merge, rebase, redact, translate, archive, and share. |
| [`timers`](timers/) | `dev.leostera.mcp/timers` | `timersExtension` | One-shot (`after`) and recurring (`interval`) delayed message timers with owner isolation and no catch-up bursts. |
| [`terminals`](terminals/) | `dev.leostera.mcp/terminals` | `terminalsExtension` | Interactive PTY management (7 tools + optional `terminal://{terminalId}/screen` resource template). |
| [`computer-use`](computer-use/) | `dev.leostera.mcp/computer-use` | `computerUseExtension` | Accessibility-first, human-gated desktop automation with an out-of-band zero-secret input side channel. |
| [`projects`](projects/) | `dev.leostera.mcp/projects` | `projectsExtension` | Cross-host project organization, shared instructions, atomic session membership, coordinator handoff, and deduplicated usage. |

## Usage with the MCP TypeScript SDK (v2.5+)

```ts
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import {
  managedAgentsExtension,
  managedAgentsClientExtension,
  createManagedAgentsClient,
  timersExtension,
  terminalsExtension,
} from "./index.ts";

const server = new McpServer(
  { name: "my-hub", version: "1.0.0" },
  {
    extensions: [
      managedAgentsExtension({ capabilities: managedAgentsCaps, backend: managedAgentsBackend }),
      timersExtension({ capabilities: timersCaps, backend: timersBackend }),
      terminalsExtension({ capabilities: terminalsCaps, backend: terminalsBackend }),
    ],
  },
);

const client = new Client(
  { name: "my-client", version: "1.0.0" },
  { extensions: [managedAgentsClientExtension()] },
);

const agents = createManagedAgentsClient(client);
const { agents: list } = await agents.list();
```

## Conventions

- Each extension has `specification/draft/<name>.md`, executable Zod schemas in `schema/draft/schema.ts`, a generated JSON Schema 2020-12 bundle `schema/draft/<name>.schema.json`, and SDK extension adapters in `extension.ts` / `index.ts`.
- Once released, dated snapshots live under `specification/<YYYY-MM-DD>/` and never change.
- A breaking change gets a new identifier (`…-v2`).
- Identifiers name the protocol, never a product: any server or client may implement them.
