# Timers MCP Server Protocol

- **Protocol ID**: `dev.leostera.mcp/timers`
- **Revision**: `draft`
- **Kind**: MCP Server Protocol (reusable toolset contract)
- **Schema**: `https://mcp.leostera.dev/timers/draft/timers.schema.json`

## 1. Overview

This document specifies a standard MCP server contract for scheduling one-shot (`after`) and recurring (`interval`) delayed messages to an addressable target (such as an agent, session, or `"self"`).

Any MCP server may implement these tools over standard MCP `tools/list` and `tools/call`. Clients discover support either by inspecting `tools/list` for the `timers_*` tools or via an optional capability declaration in `initialize`.

## 2. Discovery & Capabilities

A conforming server **MUST** expose the required tools via `tools/list` (`timers_create_after`, `timers_create_interval`, `timers_list`, `timers_cancel`; `timers_get` is **RECOMMENDED**).

A server **MAY** advertise its scheduling parameters in `initialize` under `capabilities.extensions["dev.leostera.mcp/timers"]` (or `capabilities.experimental["dev.leostera.mcp/timers"]`):

```json
{
  "capabilities": {
    "extensions": {
      "dev.leostera.mcp/timers": {
        "durable": false,
        "minDelayMs": 1000,
        "maxDelayMs": 86400000,
        "minIntervalMs": 5000,
        "maxTimersPerOwner": 16,
        "deliveries": ["followUp", "steer"]
      }
    }
  }
}
```

## 3. Core Invariants

1. **Creation is not delivery**: `timers_create_after` and `timers_create_interval` return a `Timer` handle immediately; they **MUST NOT** block waiting for the timer to fire.
2. **No catch-up bursts**: After process sleep, clock jumps, or recovery (for durable servers), an interval timer **MUST** schedule at most one pending firing and never emit a burst of missed ticks.
3. **Cancel stops future ticks only**: `timers_cancel` guarantees no new firing is claimed after cancellation completes. An already-admitted delivery **MUST NOT** be assumed retracted.
4. **Uncertain delivery stops recurrence**: If firing an interval timer encounters an uncertain delivery outcome (for example a transport disconnect or timeout where admission is unknown), the server **MUST** transition the timer to `stopped` rather than scheduling further ticks.
5. **Owner isolation**: Every timer has an owning principal. `timers_list`, `timers_get`, and `timers_cancel` **MUST** only observe or mutate timers owned by the caller; foreign IDs **MUST** return `unknown_timer` (never leak existence).
6. **Payload privacy in listings**: `Timer` objects returned by `timers_list` and `timers_get` **MUST NOT** echo the scheduled message `text`.
7. **Honest durability**: If `durable: false`, timers are runtime-only and lost on server restart. If `durable: true`, scheduled timers survive restart without duplicating already-admitted firings.
8. **Idempotency**: When `idempotencyKey` is supplied, repeating the same creation parameters with the same key **MUST** return the existing timer; reusing the key with different parameters **MUST** return `idempotency_conflict`.

## 4. Tools

| Tool | Read-only | Description |
| --- | --- | --- |
| `timers_create_after` | No | Schedule a one-shot message after `delayMs`. `target` defaults to `"self"`; `delivery` defaults to `"followUp"`. |
| `timers_create_interval` | No | Schedule a recurring message every `intervalMs` (first firing after one interval), optionally bounded by `maxFirings`. |
| `timers_list` | Yes | List timers owned by the calling principal (active by default; set `includeRetired: true` if supported). |
| `timers_get` | Yes | Fetch metadata for one owned timer by `timerId`. |
| `timers_cancel` | No | Cancel future firings of an owned timer. Idempotent on already-cancelled/retired timers. |

## 5. Errors

Tool failures return `isError: true` with `structuredContent` matching `ErrorResult`:

```json
{
  "error": {
    "code": "quota_exceeded",
    "message": "owner has reached the maximum of 16 active timers",
    "retry": "never"
  }
}
```

## 6. End-to-End Example

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"timers_create_after","arguments":{"text":"Check CI status and summarize failures.","delayMs":60000,"target":"self","delivery":"followUp","idempotencyKey":"ci-check-0001"}}}
{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Scheduled timer tmr_01"}],"structuredContent":{"timer":{"id":"tmr_01","kind":"after","status":"scheduled","target":"self","delivery":"followUp","delayMs":60000,"firedCount":0,"createdAt":"2026-12-13T22:00:00Z","nextFireAt":"2026-12-13T22:01:00Z","durable":false}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"timers_list","arguments":{}}}
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"1 active timer"}],"structuredContent":{"timers":[{"id":"tmr_01","kind":"after","status":"scheduled","target":"self","delivery":"followUp","delayMs":60000,"firedCount":0,"createdAt":"2026-12-13T22:00:00Z","nextFireAt":"2026-12-13T22:01:00Z","durable":false}]}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"timers_cancel","arguments":{"timerId":"tmr_01"}}}
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"Cancelled timer tmr_01"}],"structuredContent":{"timerId":"tmr_01","cancelled":true,"retired":true}}}
```
