# Computer Use MCP Server Protocol

- **Protocol ID**: `dev.leostera.mcp/computer-use`
- **Revision**: `draft`
- **Kind**: MCP Server Protocol (reusable toolset contract)
- **Schema**: `https://mcp.leostera.dev/computer-use/draft/computer-use.schema.json`

## 1. Overview

This document specifies a standard MCP server contract for accessibility-first, human-gated desktop and GUI automation.

Any MCP server controlling a desktop or GUI environment (macOS Accessibility + ScreenCaptureKit, Linux AT-SPI + Wayland/X11, Windows UIA, or a managed browser/VDI host) may implement these tools so any MCP client or agent can inspect windows, act on accessibility elements, and handle sensitive logins safely without product-specific adapters.

## 2. Discovery & Capabilities

A conforming server **MUST** expose `computer_capabilities`, `computer_list_apps`, `computer_list_windows`, `computer_get_window_state`, and `computer_act` via `tools/list`. `computer_screenshot`, `computer_run_steps`, and `computer_request_input` are **RECOMMENDED** when supported by the host OS.

A server **MAY** advertise its host capabilities in `initialize` under `capabilities.extensions["dev.leostera.mcp/computer-use"]` (or `capabilities.experimental["dev.leostera.mcp/computer-use"]`):

```json
{
  "capabilities": {
    "extensions": {
      "dev.leostera.mcp/computer-use": {
        "platform": "macos",
        "backgroundExecution": true,
        "accessibility": true,
        "screenCapture": true,
        "inputSideChannel": true,
        "maxSteps": 32,
        "supportedActions": [
          "click",
          "double_click",
          "right_click",
          "type_text",
          "set_value",
          "press_key",
          "hotkey",
          "scroll",
          "drag",
          "invoke_menu",
          "launch_app",
          "bring_to_front",
          "set_window_frame"
        ]
      }
    }
  }
}
```

## 3. Core Safety Invariants

1. **Human-only safety gate**: Every mutating action (`computer_act` and every step of `computer_run_steps`) **MUST** pass through the server's safety gate before execution. Actions that may send, post, pay, delete, grant privileges, or are otherwise irreversible **MUST** require explicit human confirmation out-of-band (for example via MCP Elicitations or a native human approval prompt).
2. **Caller cannot self-approve**: Passing `confirm: true` requests confirmation unconditionally; passing `confirm: false` or omitting it **MUST NEVER** bypass the gate. The schema intentionally defines no approval or override field.
3. **Zero-secret side channel (`computer_request_input`)**: Passwords, login credentials, and one-time codes **MUST** be collected directly from the human on their own device and injected by the server into the target form (or non-interactive `sudo` askpass pipe). The secret values **MUST NEVER** appear in MCP tool requests, responses, transcripts, or logs.
4. **Target & origin verification before secret fill**: Before injecting secrets collected via `computer_request_input`, the server **MUST** re-verify that the target window, application identity, form fields, and (for browsers) page origin have not changed since the prompt was presented. Any mismatch **MUST** fail closed with `target_changed` or `origin_unverifiable` without falling back to blind keyboard or clipboard injection.
5. **Post-fill redaction & screenshot withholding**: After filling secrets via `computer_request_input`, the server **MUST** redact filled values in subsequent accessibility reads (`redacted: true`, e.g. `•••• (filled by user)`) and **SHOULD** withhold screenshots (`screenshotWithheld: true` or `screenshot_withheld`) while the sensitive view remains exposed.
6. **Fail-closed on missing grants or locked desktop**: Revoked OS accessibility/screen-recording permissions or a locked desktop **MUST** fail with `permission_denied` or `screen_locked`.
7. **Stop-on-first-failure in `computer_run_steps`**: A declined gate, failed step, stale snapshot, or permission loss **MUST** stop the remaining steps immediately and report `completedSteps` and `stoppedReason`.
8. **Accessibility-first targeting**: Servers **SHOULD** prefer background accessibility actions (`elementToken` from `computer_get_window_state`, or `{ role, name }`) that avoid stealing focus or moving the user's pointer whenever the target application supports it.

## 4. Tools

| Tool | Read-only | Destructive | Description |
| --- | --- | --- | --- |
| `computer_capabilities` | Yes | No | Return platform, permissions, and supported actions. |
| `computer_list_apps` | Yes | No | List running applications and PIDs. |
| `computer_list_windows` | Yes | No | List windows (optionally filtered by `pid` or `appName`). |
| `computer_get_window_state` | Yes | No | Read window accessibility elements (`<snapshotId>:<index>` tokens) and optional screenshot. |
| `computer_screenshot` | Yes | No | Capture full display or region screenshot. |
| `computer_act` | No | Yes | Execute one gated UI action (`click`, `type_text`, `set_value`, etc.). |
| `computer_run_steps` | No | Yes | Execute 1–32 gated UI actions in sequence with optional post-step observation. |
| `computer_request_input` | No | Yes | Request out-of-band human entry for GUI credentials or privileged `sudo` execution; returns a receipt only. |

## 5. Errors

Tool failures return `isError: true` with `structuredContent` matching `ErrorResult`:

```json
{
  "error": {
    "code": "gate_declined",
    "message": "human declined action: click button \"Send\"",
    "retry": "never"
  }
}
```

## 6. End-to-End Example

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"computer_get_window_state","arguments":{"pid":4210,"windowId":91,"query":"Sign in","includeScreenshot":false}}}
{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[1] AXTextField \"Email\"\n[2] AXSecureTextField \"Password\"\n[3] AXButton \"Sign in\""}],"structuredContent":{"snapshotId":"snap_01","pid":4210,"windowId":91,"title":"Sign in","appName":"Safari","origin":"https://example.com","elements":[{"token":"snap_01:1","role":"AXTextField","name":"Email","enabled":true},{"token":"snap_01:2","role":"AXSecureTextField","name":"Password","enabled":true},{"token":"snap_01:3","role":"AXButton","name":"Sign in","enabled":true}]}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"computer_request_input","arguments":{"target":{"kind":"gui","pid":4210,"windowId":91,"fields":[{"kind":"email","label":"Email"},{"kind":"password","label":"Password"}],"submit":"Sign in"},"reason":"Sign in to example.com"}}}
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"Filled Email and Password and pressed Sign in"}],"structuredContent":{"filled":true,"fieldsFilled":["Email","Password"],"submitted":true}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"computer_act","arguments":{"action":{"kind":"click","pid":4210,"windowId":91,"target":{"elementToken":"snap_01:3"}},"confirm":true}}}
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"Clicked Sign in (approved by human)"}],"structuredContent":{"applied":true,"gateDecision":"approved","summary":"Clicked AXButton \"Sign in\""}}}
```
