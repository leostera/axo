# Timers MCP Server Protocol (`dev.leostera.mcp/timers`)

An **MCP server protocol** (tool contract + wire schema) for scheduling one-shot and recurring delayed messages over standard [MCP](https://modelcontextprotocol.io) `tools/call`.

Unlike a core MCP protocol extension, this defines a concrete server-side toolset that **any MCP server** can implement (a daemon, a cloud scheduler, a Durable Object, or a local runtime) so **any MCP client or agent** can schedule, inspect, and cancel timers programmatically without product-specific glue.

## Layout

| Path | What |
| --- | --- |
| [`specification/draft/timers.md`](specification/draft/timers.md) | Normative specification: tools, scheduling semantics, durability, isolation, and errors. |
| [`schema/draft/schema.ts`](schema/draft/schema.ts) | Executable Zod schemas and TypeScript types (single source of truth). |
| [`schema/draft/timers.schema.json`](schema/draft/timers.schema.json) | Generated JSON Schema 2020-12 bundle. |
| [`tests/schema.test.ts`](tests/schema.test.ts) | Sync and spec-example validation tests. |

## Reserved tools

- `timers_create_after` — schedule a one-shot delayed message (`delayMs`)
- `timers_create_interval` — schedule a recurring message (`intervalMs`)
- `timers_list` — list active timers owned by the caller (metadata only)
- `timers_get` — fetch metadata for a single timer
- `timers_cancel` — cancel future firings of a timer

## Validate

```bash
node --import tsx --test mcp/timers/tests/schema.test.ts
```
