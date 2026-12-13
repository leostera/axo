# Terminals MCP Server Protocol

- **Protocol ID**: `dev.leostera.mcp/terminals`
- **Revision**: `draft`
- **Kind**: MCP Server Protocol (reusable toolset contract)
- **Schema**: `https://mcp.leostera.dev/terminals/draft/terminals.schema.json`

## 1. Overview

This document specifies a standard MCP server contract for creating, writing to, reading, resizing, signaling, and closing interactive pseudo-terminals (PTYs).

Any MCP server managing PTYs (terminal multiplexers, local daemons, sandboxed containers, or remote SSH hosts) can implement these tools so any MCP client or agent can operate terminals programmatically without product-specific adapters.

## 2. Discovery & Capabilities

A conforming server **MUST** expose `terminals_list`, `terminals_write`, and `terminals_read` via `tools/list`. `terminals_create`, `terminals_resize`, `terminals_signal`, and `terminals_close` are **RECOMMENDED** when lifecycle management is supported.

A server **MAY** advertise its terminal limits under `capabilities.extensions["dev.leostera.mcp/terminals"]` (or `capabilities.experimental["dev.leostera.mcp/terminals"]`):

```json
{
  "capabilities": {
    "extensions": {
      "dev.leostera.mcp/terminals": {
        "supportsAnsiReads": true,
        "supportsResize": true,
        "supportsSignals": true,
        "supportsResourceSubscriptions": true,
        "maxScrollbackLines": 10000,
        "maxWriteBytes": 65536,
        "maxTerminalsPerScope": 16
      }
    }
  }
}
```

### Optional MCP Resources integration

When `supportsResourceSubscriptions: true`, a server **MAY** also expose each terminal screen as an MCP Resource at URI template `terminal://{terminalId}/screen` (`mimeType: "text/plain"`) and emit standard `notifications/resources/updated` when output advances `seq`.

## 3. Core Invariants

1. **Scope-isolated writes**: `terminals_write`, `terminals_resize`, `terminals_signal`, and `terminals_close` **MUST** only succeed when the caller is authorized to mutate the terminal's owning `scope` (`writable: true`). Mutating another agent's or scope's terminal **MUST** fail with `unauthorized_scope`.
2. **Policy-governed reads**: A server **MAY** allow cross-scope read-only inspection (`writable: false`) when policy permits, or refuse with `unknown_terminal` when scopes are strictly isolated.
3. **Plain text by default**: `terminals_read` **MUST** strip ANSI escape sequences and return clean UTF-8 lines unless `includeAnsi: true` is requested and supported.
4. **Bounded reads and writes**: `terminals_read` caps `lines` (default 200, max 10,000); `terminals_write` rejects payloads exceeding `maxWriteBytes` with `write_too_large`.
5. **Explicit keyboard bytes**: `terminals_write` writes raw bytes to the PTY master without implicit newlines — callers send `"\r"` for Enter and `"\u0003"` for Ctrl-C (or `encoding: "base64"` for arbitrary binary sequences).
6. **Monotonic `seq`**: Every `terminals_read` returns a non-decreasing integer `seq` representing the screen revision so clients can poll incrementally (`sinceSeq`) without re-parsing unchanged screens.
7. **Exited terminal safety**: Writing to an exited terminal **MUST** fail with `terminal_exited`; reading an exited terminal **SHOULD** remain possible until `terminals_close` removes it so callers can inspect final output and `exitCode`.

## 4. Tools

| Tool | Read-only | Destructive | Description |
| --- | --- | --- | --- |
| `terminals_list` | Yes | No | List visible terminals (optionally filtered by `scope`). |
| `terminals_create` | No | No | Spawn a new PTY terminal in the authorized scope. |
| `terminals_write` | No | Yes | Send keystrokes or bytes (`utf8` or `base64`) to an owned PTY. |
| `terminals_read` | Yes | No | Read the last `lines` lines of screen + scrollback, cursor position, status, and `seq`. |
| `terminals_resize` | No | No | Change PTY dimensions (`cols`, `rows`). |
| `terminals_signal` | No | Yes | Deliver a signal (`SIGINT`, `SIGTERM`, `SIGKILL`, `SIGHUP`, `SIGQUIT`, or `EOF`). |
| `terminals_close` | No | Yes | Close the PTY and terminate its process group. |

## 5. Errors

Tool failures return `isError: true` with `structuredContent` matching `ErrorResult`:

```json
{
  "error": {
    "code": "unauthorized_scope",
    "message": "caller is not permitted to write to terminal term_other",
    "retry": "never"
  }
}
```

## 6. End-to-End Example

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"terminals_create","arguments":{"cwd":"/workspace/repo","cols":120,"rows":40,"title":"build"}}}
{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Created terminal term_01"}],"structuredContent":{"terminal":{"id":"term_01","scope":"self","title":"build","cwd":"/workspace/repo","shell":"/bin/zsh","cols":120,"rows":40,"status":"running","writable":true,"createdAt":"2026-12-13T22:00:00Z","updatedAt":"2026-12-13T22:00:00Z"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"terminals_write","arguments":{"terminalId":"term_01","data":"cargo test\r"}}}
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"Wrote 11 bytes"}],"structuredContent":{"terminalId":"term_01","bytesWritten":11}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"terminals_read","arguments":{"terminalId":"term_01","lines":50}}}
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"$ cargo test\ntest result: ok. 12 passed; 0 failed"}],"structuredContent":{"terminalId":"term_01","screen":"$ cargo test\ntest result: ok. 12 passed; 0 failed","scrollbackLines":2,"cols":120,"rows":40,"cursor":{"row":2,"col":0},"status":"running","seq":4}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"terminals_close","arguments":{"terminalId":"term_01"}}}
{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"Closed terminal term_01"}],"structuredContent":{"terminalId":"term_01","closed":true}}}
```
