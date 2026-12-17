# Projects MCP Server Protocol

- **Protocol ID**: `dev.leostera.mcp/projects`
- **Revision**: `draft`
- **Kind**: MCP Server Protocol (reusable toolset contract)
- **Schema**: `https://mcp.leostera.dev/projects/draft/projects.schema.json`

## 1. Overview

This document specifies a standard MCP server contract for organizing durable sessions and managed agents across one or more machines into named projects with shared instructions, atomic session membership, optional coordinator assignment and handoff, and deduplicated usage accounting.

Any MCP server may implement these tools over standard MCP `tools/list` and `tools/call`. Clients discover support either by inspecting `tools/list` for the `projects_*` tools or via the capability declaration in `initialize`.

## 2. Discovery & Capabilities

A conforming server **MUST** expose the required tools via `tools/list` (`projects_list`, `projects_get`, `projects_create`, `projects_update`, and `projects_move`). `projects_coordinate` and `projects_usage` are **OPTIONAL** and advertised via `supportsCoordinator` and `supportsUsage`.

A server **MAY** advertise its parameters in `initialize` under `capabilities.extensions["dev.leostera.mcp/projects"]` (or `capabilities.experimental["dev.leostera.mcp/projects"]`):

```json
{
  "capabilities": {
    "extensions": {
      "dev.leostera.mcp/projects": {
        "version": "2026-12-17",
        "icons": ["folder", "orbit", "bolt", "cube", "layers", "cloud"],
        "maxNameLength": 80,
        "maxInstructionsLength": 32768,
        "maxProjects": 512,
        "maxSessionsPerMove": 4096,
        "supportsCoordinator": true,
        "supportsUsage": true,
        "usageBatchSize": 8
      }
    }
  }
}
```

## 3. Core Invariants

1. **Single-project membership**: Every session belongs to at most one project at a time. Moving a session into a project atomically reassigns it from any prior project; moving it with `projectId: null` makes it standalone.
2. **Account ownership verification**: Servers **MUST** verify that every referenced session exists and belongs to the authenticated principal before filing it into a project. Unindexed or unowned IDs **MUST NOT** be stored speculatively.
3. **Optimistic concurrency (`revision`)**: The project directory maintains a monotonic integer `revision`. When a caller passes an explicit `revision` that does not match the current directory revision, the server **MUST** reject the mutation with `conflict` and leave state unchanged.
4. **Archived projects are read-only for membership**: A server **MUST** reject adding sessions to or assigning a coordinator for an archived project (`archived`). Restoring a project via `projects_update({ archived: false })` re-enables membership mutations.
5. **Coordinator handoff preserves membership**: Assigning an initial coordinator (`coordinate`) fails with `conflict` if a coordinator is already set. Promoting an existing member (`promote`) transfers only the coordinator role without removing the previous coordinator from the project.
6. **Least-privilege isolation**: Narrow per-client tokens that do not hold account-wide visibility **MUST** receive `forbidden` rather than reading or mutating account-level projects.
7. **Usage reads are side-effect free**: `projects_usage` **MUST NOT** mutate sessions, transcripts, or project membership, and **SHOULD** deduplicate shared branch/fork prefixes across project members.

## 4. Tools

| Tool | Read-only | Description |
| --- | --- | --- |
| `projects_list` | Yes | List projects (optionally filtering out archived projects) and return the directory `revision`. |
| `projects_get` | Yes | Fetch one project by `projectId` or case-insensitive `name`. |
| `projects_create` | No | Create a project with unique case-insensitive name, optional `icon`, `instructions`, `pinned`, and initial `sessions`. |
| `projects_update` | No | Update `name`, `icon`, `instructions`, `pinned`, or `archived` on an existing project. |
| `projects_move` | No | Atomically file one or more sessions into `projectId`, or unfile them when `projectId` is `null`. |
| `projects_coordinate` | No | Optional. Elect a project's initial coordinator (`coordinate`) or hand off to an existing member (`promote`). |
| `projects_usage` | Yes | Optional. Read deduplicated token, message, tool-call, and cost metrics for a project's members. |

## 5. Errors

Tool failures return `isError: true` with `structuredContent` matching `ErrorResult`:

```json
{
  "error": {
    "code": "conflict",
    "message": "Projects changed. Refresh and try again.",
    "retry": "safe"
  }
}
```

## 6. End-to-End Example

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"projects_create","arguments":{"name":"Axo","icon":"orbit","instructions":"Keep builds green.","pinned":true}}}
{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Created project Axo"}],"structuredContent":{"revision":1,"project":{"id":"11111111-1111-4111-8111-111111111111","name":"Axo","icon":"orbit","instructions":"Keep builds green.","pinned":true,"archived":false,"sessions":[]}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"projects_move","arguments":{"projectId":"11111111-1111-4111-8111-111111111111","sessions":["mac_studio:22222222-2222-4222-8222-222222222222"]}}}
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"Moved 1 session"}],"structuredContent":{"revision":2,"project":{"id":"11111111-1111-4111-8111-111111111111","name":"Axo","icon":"orbit","instructions":"Keep builds green.","pinned":true,"archived":false,"sessions":[{"id":"mac_studio:22222222-2222-4222-8222-222222222222","host":"mac_studio","hostId":"33333333-3333-4333-8333-333333333333","sessionId":"22222222-2222-4222-8222-222222222222"}]},"moved":[{"id":"mac_studio:22222222-2222-4222-8222-222222222222","host":"mac_studio","hostId":"33333333-3333-4333-8333-333333333333","sessionId":"22222222-2222-4222-8222-222222222222"}]}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"projects_list","arguments":{}}}
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"1 project"}],"structuredContent":{"revision":2,"projects":[{"id":"11111111-1111-4111-8111-111111111111","name":"Axo","icon":"orbit","instructions":"Keep builds green.","pinned":true,"archived":false,"sessions":[{"id":"mac_studio:22222222-2222-4222-8222-222222222222","host":"mac_studio","hostId":"33333333-3333-4333-8333-333333333333","sessionId":"22222222-2222-4222-8222-222222222222"}]}]}}}
```
