# Terminals MCP Server Protocol (`dev.leostera.mcp/terminals`)

An **MCP server protocol** (tool contract + wire schema) for managing interactive pseudo-terminals (PTYs) over standard [MCP](https://modelcontextprotocol.io) `tools/call` (with optional MCP `resources` screen subscriptions).

Any MCP server backed by PTYs (a terminal emulator, `tmux`, a container runtime, an SSH multiplexer, or a local daemon) can implement this contract so any MCP client or agent can spawn, write to, read, resize, signal, and close terminals programmatically.

## Layout

| Path | What |
| --- | --- |
| [`specification/draft/terminals.md`](specification/draft/terminals.md) | Normative specification: tools, scope authorization, screen reads, and errors. |
| [`schema/draft/schema.ts`](schema/draft/schema.ts) | Executable Zod schemas and TypeScript types (single source of truth). |
| [`schema/draft/terminals.schema.json`](schema/draft/terminals.schema.json) | Generated JSON Schema 2020-12 bundle. |
| [`tests/schema.test.ts`](tests/schema.test.ts) | Sync and spec-example validation tests. |

## Reserved tools

- `terminals_list` — list terminals visible to the caller
- `terminals_create` — spawn a new PTY terminal
- `terminals_write` — send keystrokes / bytes to an owned terminal
- `terminals_read` — read screen and scrollback text (plain or ANSI)
- `terminals_resize` — resize terminal rows/columns
- `terminals_signal` — deliver a POSIX signal (`SIGINT`, `SIGTERM`, etc.) or `EOF`
- `terminals_close` — close a terminal and terminate its process group

## Validate

```bash
node --import tsx --test mcp/terminals/tests/schema.test.ts
```
