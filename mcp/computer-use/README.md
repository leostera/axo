# Computer Use MCP Server Protocol (`dev.leostera.mcp/computer-use`)

An **MCP server protocol** (tool contract + wire schema) for accessibility-first, human-gated desktop and application automation over standard [MCP](https://modelcontextprotocol.io) `tools/call`.

Any MCP server controlling a desktop or GUI environment (macOS Accessibility/ScreenCaptureKit, Linux AT-SPI/Wayland/X11, Windows UIA, or a remote VDI/browser host) can implement this contract so any MCP client or agent can inspect windows, perform structured UI actions, and request out-of-band human credential entry programmatically.

## Layout

| Path | What |
| --- | --- |
| [`specification/draft/computer-use.md`](specification/draft/computer-use.md) | Normative specification: tools, human-only safety gate, zero-secret input side channel, fail-closed guarantees, and errors. |
| [`schema/draft/schema.ts`](schema/draft/schema.ts) | Executable Zod schemas and TypeScript types (single source of truth). |
| [`schema/draft/computer-use.schema.json`](schema/draft/computer-use.schema.json) | Generated JSON Schema 2020-12 bundle. |
| [`tests/schema.test.ts`](tests/schema.test.ts) | Sync, safety-invariant, and spec-example validation tests. |

## Reserved tools

- `computer_capabilities` — query host OS, permissions, background support, and enabled actions
- `computer_list_apps` — list running applications
- `computer_list_windows` — list windows (optionally filtered by `pid` or `appName`)
- `computer_get_window_state` — read accessibility elements (with `elementToken`s) and optional screenshot
- `computer_screenshot` — capture full desktop or a screen region
- `computer_act` — execute a single typed UI action through the human-only safety gate
- `computer_run_steps` — execute an ordered batch of 1–32 gated actions with optional post-observation
- `computer_request_input` — out-of-band human-only credential/secret fill (returns receipt only, never values)

## Validate

```bash
node --import tsx --test mcp/computer-use/tests/schema.test.ts
```
