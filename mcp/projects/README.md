# Projects MCP Server Protocol (`dev.leostera.mcp/projects`)

An **MCP server protocol** (tool contract + wire schema) for organizing sessions and managed agents across machines into projects with instructions, atomic membership, coordinator election/handoff, and deduplicated usage reporting over standard [MCP](https://modelcontextprotocol.io) `tools/call`.

## Layout

| Path | What |
| --- | --- |
| [`specification/draft/projects.md`](specification/draft/projects.md) | Normative specification: tools, concurrency, membership, coordinator handoff, and errors. |
| [`schema/draft/schema.ts`](schema/draft/schema.ts) | Executable Zod schemas and TypeScript types (single source of truth). |
| [`schema/draft/projects.schema.json`](schema/draft/projects.schema.json) | Generated JSON Schema 2020-12 bundle. |
| [`extension.ts`](extension.ts) | MCP TypeScript SDK `ServerExtension`, `ClientExtension`, and typed client. |
| [`tests/schema.test.ts`](tests/schema.test.ts) | Sync and spec-example validation tests. |
| [`tests/extension.test.ts`](tests/extension.test.ts) | End-to-end SDK server/client extension tests. |

## Reserved tools

- `projects_list` — list projects and the directory revision
- `projects_get` — fetch one project by `projectId` or `name`
- `projects_create` — create a new project with optional instructions and initial sessions
- `projects_update` — update project metadata, pin state, or archive state
- `projects_move` — move sessions into a project or unfile them (`projectId: null`)
- `projects_coordinate` — optional: assign or promote a project's coordinator
- `projects_usage` — optional: read deduplicated token/message/cost usage across project members

## Validate

```bash
node --import tsx --test mcp/projects/tests/*.test.ts
```
