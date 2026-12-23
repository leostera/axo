# Managed Agents

```text
Extension:  dev.leostera.mcp/managed-agents
Revision:   draft
Status:     Draft. Unofficial: not an MCP project extension, not endorsed by MCP maintainers.
Requires:   MCP 2026-07-28 or later
Optional:   io.modelcontextprotocol/tasks
Updated:    2026-12-21
```

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT and MAY are used as in RFC 2119 and RFC 8174 when, and only when, they appear in all capitals.

## 1. Introduction

### 1.1 The problem

A coding agent is no longer a single request. It is a conversation that runs for hours, survives the process that started it, calls tools, waits for a person, and is steered while it works. Products that host such agents (on a laptop, in a Worker, in a vendor's cloud) each expose them differently, so a program that wants to start an agent, give it work and read what it did has to be written once per product.

MCP already connects models and programs to tools, and its Tasks extension gives long-running calls a durable handle. What MCP does not define is the agent itself: how to create one, address it later, send it a message while it is working, learn when that message has been handled, read what it did, stop it and get rid of it, safely across retries and disconnects.

### 1.2 The approach

This extension defines a small set of MCP tools, with fixed names, input schemas and output schemas, that any server hosting durable agents can offer. A server that declares the extension promises those tools behave as specified here. Everything a particular agent or product does beyond that stays the server's own business.

- An **agent** is addressed by an id the server assigns and outlives connections.
- A message to an agent is a **submission** with a client-chosen `requestId`. A server delivers each `requestId` at most once, so a client can always resend after an unknown outcome (§7).
- How a message joins a running conversation is explicit: after the current turn, during it, only when idle, or instead of it (§6).
- A submission ends when the turn that handled it ends, and that is observable by polling or, when negotiated, as an MCP Task (§8).
- What an agent did is read page by page in a neutral shape (§9).
- Who may see and steer which agent is defined, and steering an agent never confers the right to answer the questions it asks the person (§10).
- A server says how much it actually confines its agents, and MUST NOT claim more (§11).

### 1.3 Why tools

Managing agents is something models do: an orchestrating agent creates helpers, hands them work and reads their results. MCP's tools are its model-controlled primitive and work in every client that supports tools, including code-execution clients that turn tools into functions. This extension therefore reserves tool names rather than adding protocol methods. A client that understands the extension MAY also drive the tools directly from code.

### 1.4 Non-goals

- How an agent runs: its harness, model routing, memory, compaction and storage.
- Credentials for the tools an agent uses. Binding an agent to delegated capabilities is a separate extension.
- Terminals, file transfer, live token streaming and public sharing.
- Moving an agent between servers.

## 2. Terminology

- **Server:** an MCP server that hosts agents and declares this extension.
- **Controller:** whatever calls the server's tools: a program, an MCP host on behalf of a person, or another agent.
- **Principal:** the identity the server authenticates for a request, for example an OAuth subject and client, or a local process.
- **Person:** the human on whose behalf the server's agents act. The server decides who that is and how to reach them.
- **Harness:** the agent program a server runs, such as `pi`, `codex` or `claude-code`.
- **Agent:** one durable execution identity with one harness, hosted by the server.
- **Session:** a conversation record that an agent currently uses or has used. Session ids are opaque; an agent id and its session ids are distinct identities even when a server chooses equal string values.
- **Turn:** one run of the agent from a user message until it stops on its own, is stopped, or fails.
- **Submission:** one message given to an agent through `agents_prompt`, and the record of what became of it.

## 3. Capability negotiation

A server that implements this extension MUST declare it in `server/discover`, under `capabilities.extensions`, with its settings:

```json
{
  "capabilities": {
    "tools": {},
    "extensions": {
      "dev.leostera.mcp/managed-agents": {
        "harnesses": [
          {
            "id": "pi",
            "deliveries": ["followUp", "steer", "turn", "interrupt"],
            "models": ["anthropic/claude-sonnet-4-6"],
            "instructions": true
          },
          { "id": "codex", "deliveries": ["followUp", "interrupt"] }
        ],
        "isolation": "none",
        "workspaces": "path",
        "delete": ["archive"],
        "history": ["messages"],
        "sessions": true
      }
    }
  }
}
```

| Setting | Type | Meaning |
| --- | --- | --- |
| `harnesses` | array, REQUIRED, non-empty | The harnesses `agents_create` accepts. Each has an `id`, the `deliveries` it supports (§6, at least one), and MAY list the `models` it accepts and whether it takes `instructions`. |
| `isolation` | string, REQUIRED | What the server confines (§11). |
| `workspaces` | `"none"`, `"path"` or `"named"`, default `"none"` | Whether `agents_create` takes a `workspace`, and what it names (§5.3). |
| `delete` | array of `"archive"`, `"erase"`, REQUIRED, non-empty | The modes `agents_delete` supports (§5.8). |
| `history` | array, REQUIRED, contains `"messages"` | The history formats `agents_history` serves (§9). |
| `sessions` | boolean, default `false` | Whether `agents_sessions` is exposed (§20). Inspection does not promise support for attaching an existing session at creation. |
| `supervision` | boolean, default `false` | Whether the supervision tools are exposed (§19). |

A server that declares the extension MUST list all tools of §5 in `tools/list` under exactly those names. It MUST expose `agents_sessions` only when `sessions` is explicitly `true`, and the supervision tools only when `supervision` is explicitly `true`; merely implementing an optional handler does not enable its capability. A client MUST NOT assume a tool with one of these names follows this specification unless the server declared the extension.

A server MAY offer other tools beside these. It MUST NOT change the input or output schema of a reserved tool except by adding optional input fields and output fields under `_meta`.

Extension data in objects defined here goes under `_meta`, keyed by a prefix the extending party owns, for example `"_meta": { "dev.example/traceId": "…" }`. The standard optional `Agent.sessionId` field does not belong in `_meta`.

## 4. Objects

All times are RFC 3339 strings in UTC. All ids are opaque strings of 1 to 128 characters from `A-Z a-z 0-9 _ - . :`, chosen by the server unless noted, and compared byte for byte.

### 4.1 Agent

```ts
interface Agent {
  id: string;
  sessionId?: string;         // current conversation session id (§20), not an agent id
  name: string;               // 1–80 characters
  purpose?: string;           // why the agent exists; trimmed, 1–200 characters
  statusText?: string;        // current activity; trimmed, 1–200 characters
  harness: string;            // a declared harness id
  model?: string;
  status: AgentStatus;
  workspace?: string;
  createdAt: string;
  updatedAt: string;          // the last change to any field
  lastActivityAt?: string;    // the last record in its history
  _meta?: { [key: string]: unknown };
}

type AgentStatus =
  | "starting"         // being set up, or restarting
  | "idle"             // no turn running
  | "working"          // a turn is running
  | "input_required"   // a turn is waiting for the person (§10.4)
  | "unavailable"      // cannot run turns now; may recover
  | "archived";        // stopped for good; history retained (§5.8)
```

`purpose` describes the agent's enduring goal; `statusText` describes its current activity in human-readable text. Neither field replaces the machine-readable `status`, changes instructions, nor grants authority. Servers MUST trim leading and trailing whitespace before enforcing the 1–200 character limit, reject empty or whitespace-only values, and omit unset fields (not return `null`). Both fields are optional at creation and on older agents. Controllers MUST NOT infer lifecycle state from `statusText`.

### 4.2 Submission

```ts
interface Submission {
  id: string;
  agentId: string;
  requestId: string;          // chosen by the controller (§7)
  delivery: Delivery;
  state: SubmissionState;
  createdAt: string;
  deliveredAt?: string;       // read receipt: when the receiving agent pulled and consumed it
  updatedAt: string;
  reply?: { text: string; truncated?: boolean };    // when completed
  error?: { code: string; message: string };        // when failed, rejected or dropped
  _meta?: { [key: string]: unknown };
}

type Delivery = "followUp" | "steer" | "turn" | "interrupt";

type SubmissionState =
  | "queued"      // accepted, not yet given to the agent
  | "running"     // given to the agent; its turn is running
  | "completed"   // its turn ended normally
  | "cancelled"   // its turn was stopped (§5.7) or it was dropped before running by a cancel
  | "failed"      // its turn ended in an error
  | "dropped";    // accepted, but the agent stopped or was archived before it ran
```

`queued` and `running` are the only non-terminal states. A submission in a terminal state never changes again.

`reply` is the last assistant message of the turn that ended the submission, as plain text. A server MAY truncate it, and MUST then set `truncated: true`. When a `steer` submission joins a running turn, it ends together with that turn (sharing that turn's final `reply` if it completes, or ending `cancelled`/`failed` with the turn). The whole turn is in the history (§9).

### 4.3 History item

```ts
interface HistoryItem {
  id: string;                 // stable for the life of the agent
  at: string;
  kind: "user" | "assistant" | "tool_call" | "tool_result" | "notice";
  submissionId?: string;      // on the user item a submission produced
  text?: string;
  truncated?: boolean;
  tool?: {
    callId: string;
    name: string;
    input?: unknown;          // on tool_call
    output?: string;          // on tool_result
    isError?: boolean;
  };
  _meta?: { [key: string]: unknown };
}
```

`notice` items are what the server or harness reports outside the conversation, such as a compaction, a restart or a failure.

## 5. Tools

Every tool returns its result in `structuredContent`, valid against its output schema, and SHOULD repeat it as text in `content`. Failures are tool results with `isError: true` and a `structuredContent.error` as in §12, except that malformed input MAY be answered with JSON-RPC `-32602`.

### 5.1 `agents_list`

The agents the principal may see (§10.1), most recently active first.

| Input | Type | |
| --- | --- | --- |
| `status` | array of `AgentStatus` | Only agents in these statuses. Default: all but `archived`. |
| `limit` | integer 1–100 | Default 50. |
| `cursor` | string | From a previous `nextCursor`. |

Output: `{ "agents": Agent[], "nextCursor"?: string }`.

### 5.2 `agents_get`

Input: `{ "agentId" }`. Output: `{ "agent": Agent }`. An agent the principal may not see is answered as `unknownAgent`.

### 5.3 `agents_create`

Creates an agent and answers once it exists and can be addressed. The agent MAY still be `starting`.

| Input | Type | |
| --- | --- | --- |
| `idempotencyKey` | string, REQUIRED | §7. 8 to 128 characters, at least 96 bits of randomness. |
| `harness` | string, REQUIRED | A declared harness id. |
| `sessionId` | opaque id | Attach the new agent to an existing conversation session, if supported (§20). |
| `name` | string | 1–80 characters. Default chosen by the server. |
| `purpose` | string | Why the agent exists; trimmed, nonempty, at most 200 characters (§4.1). |
| `statusText` | string | Current activity; trimmed, nonempty, at most 200 characters (§4.1). |
| `model` | string | One of the harness's `models`, when it lists any. |
| `instructions` | string | Added to the agent's system prompt, only for harnesses declaring `instructions: true`. At most 100,000 characters. |
| `workspace` | string | Where the agent works. With `workspaces: "path"`, an absolute path on the server's machine; with `"named"`, a name the server defines. |

Output: `{ "agent": Agent, "created": boolean }`. `created` is `false` when the `idempotencyKey` was already used for the same request (§7).

A server MUST reject, rather than ignore, a `model`, `instructions`, `workspace` or `sessionId` it does not support for that harness, with `unsupported`. An unsupported attachment MUST NOT create an agent or consume the `idempotencyKey`. When attachment succeeds, the returned `agent.sessionId` MUST equal the requested id. `sessionId` participates in the create idempotency fingerprint; changing it under the same key MUST produce `idempotencyConflict` after a successful creation.

### 5.3.1 `agents_update`

Updates descriptive metadata without submitting work or changing the agent's lifecycle state, harness, model, workspace, instructions, history, or authority.

| Input | Type | |
| --- | --- | --- |
| `agentId` | string, REQUIRED | An agent the principal may control (§10.1). |
| `name` | string | 1–80 characters; cannot be cleared. |
| `purpose` | string or `null` | Trimmed, nonempty, at most 200 characters; `null` clears it. |
| `statusText` | string or `null` | Trimmed, nonempty, at most 200 characters; `null` clears it. |

At least one of `name`, `purpose`, or `statusText` MUST be supplied. Unknown input fields MUST be rejected, not silently ignored. Omitted fields MUST remain unchanged. The server MUST validate the entire request before applying any change, persist the supplied changes atomically, and update `updatedAt` without changing `lastActivityAt`. Repeating the same update is safe. Metadata can be updated even when the agent is busy, unavailable, or archived; this MUST NOT resume or interrupt it.

Output: `{ "agent": Agent }`, the resulting agent. An unknown agent or one outside the principal's authority is answered as `unknownAgent`.

### 5.4 `agents_prompt`

Gives an agent a message.

| Input | Type | |
| --- | --- | --- |
| `agentId` | string, REQUIRED | |
| `requestId` | string, REQUIRED | §7. 8 to 128 characters, at least 96 bits of randomness. |
| `text` | string, REQUIRED | 1 to 100,000 characters. |
| `delivery` | `Delivery` | §6. Default `followUp`. |
| `sender` | `PromptSender` | Optional sender attribution (`{ id?, name?, emoji? }`). |

When `sender` is supplied, it MUST be an object containing at least one of `id` (`Id`, 1–128 characters) or `name` (trimmed single-line plain text, 1–120 characters, no control characters), and MAY include `emoji` (trimmed single-line token without whitespace or control characters, 1–16 characters). Unknown fields inside `sender` MUST be rejected. Servers MAY use `sender` to attribute the prompt in conversation history or UI display, and MUST include `sender` in the §7.2 idempotency fingerprint when present.

Output: `{ "submission": Submission, "duplicate"?: true }`.

The server answers once the submission is durable (§7.2), normally in state `queued` or `running`. When the client negotiated Tasks, the server MAY answer with a task instead (§8). A refused submission is answered as an error and never recorded: `busy`, `unsupported`, `agentUnavailable` or `limitExceeded`.

### 5.5 `agents_submission`

Reads a submission, optionally waiting for it to end.

| Input | Type | |
| --- | --- | --- |
| `agentId` | string, REQUIRED | |
| `submissionId` | string, REQUIRED | |
| `waitMs` | integer 0–30,000 | Wait up to this long for a terminal state before answering. Default 0. |

Output: `{ "submission": Submission }`. A server MUST answer within `waitMs` plus its own processing time, with whatever state the submission is in then. A client waits for longer by calling again.

### 5.6 `agents_history`

Reads an agent's history, a page at a time.

| Input | Type | |
| --- | --- | --- |
| `agentId` | string, REQUIRED | |
| `from` | `"start"` or `"end"` | Without a cursor, read forward from the oldest item or backward from the newest. Default `"end"`. |
| `cursor` | string | From a previous `nextCursor`; continues in the same direction. |
| `limit` | integer 1–200 | Default 50. |
| `format` | string | A declared history format. Default `"messages"`. |

Output: `{ "items": HistoryItem[], "nextCursor"?: string }`. Items are always in chronological order within a page. Items are never removed or reordered while the agent exists, except by `agents_delete` with `erase`, so a cursor stays valid. Items MAY be appended while a client pages; a forward read reaches them.

A server MAY truncate long `text`, `tool.input` or `tool.output`, setting `truncated: true`. A server MAY offer other formats, for example `"atxf"` for ATXF records; they are outside this specification.

### 5.7 `agents_cancel`

Stops a turn.

| Input | Type | |
| --- | --- | --- |
| `agentId` | string, REQUIRED | |
| `submissionId` | string | The submission whose turn to stop. |

- With `submissionId` naming a `running` submission, the server stops that turn. The submission ends `cancelled`.
- With `submissionId` naming a `queued` submission, the server removes it from the queue. It ends `cancelled`.
- With `submissionId` naming a terminal submission, or a submission whose turn has already ended, the server does nothing.
- Without `submissionId`, the server stops whatever turn is running, and leaves queued submissions queued.

Output: `{ "stopped": boolean, "submission"?: Submission }`. With a `submissionId`, a server MUST NOT stop any turn but that submission's: a cancel never ends work the controller has not seen.

Stopping is cooperative. A tool call already under way may complete, and its effects stand.

### 5.8 `agents_delete`

| Input | Type | |
| --- | --- | --- |
| `agentId` | string, REQUIRED | |
| `mode` | `"archive"` or `"erase"`, REQUIRED | A declared delete mode. |

- `archive` stops the agent, drops its queued submissions, and sets its status to `archived`. Its history stays readable. An archived agent accepts no submissions.
- `erase` does what `archive` does, then removes the agent and its history. Afterwards it is `unknownAgent`. The server SHOULD say, in its documentation, what it keeps after an erase (logs, backups) and for how long.

Output: `{ "agent"?: Agent }`, the archived agent, or nothing after `erase`. Deleting an agent that is already archived (with `archive`) or erased (with `erase`) succeeds.

## 6. Delivery

How a submission joins the conversation. A server MUST support at least one delivery per harness and MUST answer an undeclared one with `unsupported`.

| Delivery | Agent idle | Turn running |
| --- | --- | --- |
| `followUp` | Starts a turn. | Waits; starts the next turn when the running one ends, after submissions queued before it. |
| `steer` | Starts a turn. | Joins the running turn after its current tool calls, before its next model call. Its submission is `running` and ends with that turn. |
| `turn` | Starts a turn. | Refused with `busy`. |
| `interrupt` | Starts a turn. | Stops the running turn (the submissions in it end `cancelled`), then starts a turn with this message, ahead of queued submissions. |

- A server MUST start turns for queued submissions in the order they were accepted, except as `interrupt` says.
- A server MUST hold at least 8 and MAY refuse more than 32 queued submissions per agent, with `busy`.
- Each submission that starts or joins a turn produces exactly one `user` history item carrying its `submissionId` (§9). A controller knows its message reached the agent when it sees that item.

## 7. Idempotency

### 7.1 Creating agents

A server MUST remember each `(principal, idempotencyKey)` pair `agents_create` accepted, with a fingerprint of the request's other inputs, for at least 24 hours or as long as the agent exists, whichever is longer (including while the agent is `archived`).

- The same pair with the same fingerprint answers the same agent with `created: false`, and creates nothing.
- The same pair with a different fingerprint is refused with `idempotencyConflict`.

A server MUST NOT return from `agents_create` with an agent it has not durably recorded, nor leave a durably recorded agent that a retry with the same key would not find.

### 7.2 Prompting

A server MUST give each `(principal, agentId, requestId)` to the agent at most once.

- The server MUST record the submission durably before it gives the message to the agent, and before it answers.
- The same triple with the same `text` and `delivery` answers the existing submission with `duplicate: true`, in its current state.
- The same triple with a different `text` or `delivery` is refused with `idempotencyConflict`.
- A server MUST remember a `requestId` for at least 24 hours after it was accepted.

A controller whose `agents_prompt` call has an unknown outcome (a timeout, a lost connection, a `retry: unknown` error) SHOULD call it again with the same `requestId`. That is always safe.

### 7.3 Retrying

| Tool | Class | Calling it again with the same input |
| --- | --- | --- |
| `agents_list`, `agents_get`, `agents_submission`, `agents_history` | Read-only | Safe. Answers the current state. |
| `agents_create` | Keyed | Safe with the same `idempotencyKey`. |
| `agents_prompt` | Keyed | Safe with the same `requestId`. |
| `agents_cancel` | Idempotent with `submissionId` | Safe with a `submissionId`. Without one, a second call may stop a newer turn. |
| `agents_delete` | Idempotent | Safe. |

## 8. Tasks

When the client declared `io.modelcontextprotocol/tasks` for the request, the server MAY answer `agents_prompt` with a `CreateTaskResult` instead of waiting:

- The server MUST NOT create the task before the submission is durable (§7.2).
- The task's `result`, when it completes, is the result `agents_prompt` would have returned with the submission in a terminal state: `{ "submission": Submission }`.
- The task is `working` while the submission is `queued` or `running`, and `completed` when the submission reaches any terminal state, `cancelled` and `failed` included: those are outcomes of the agent's turn, not failures of the tool call.
- `tasks/cancel` on the task is a request to `agents_cancel` the submission (§5.7), and equally cooperative.
- A duplicate `requestId` (§7.2) MAY answer the original submission's task. A server that does not keep task handles for duplicates answers with the submission directly.
- While the agent waits for the person, the task MAY be `input_required` only under §10.4.

`agents_submission` and the task observe the same submission, and a client MAY use either.

## 9. History

- The `messages` format (§4.3) is REQUIRED. It is lossy: it shows what was said and done, not how a harness stores it.
- A server MUST add a `user` item for every submission that starts or joins a turn, with its `submissionId`, before the submission becomes `running`.
- Tool calls appear as a `tool_call` item and, when they finish, a `tool_result` item with the same `callId`.
- A server MUST NOT include in history anything it would not show the person for that agent. History is the agent's conversation, not the server's internals.

## 10. Access and authority

### 10.1 Who sees which agents

A server MUST record which principal created each agent through `agents_create`. It MUST let a principal see and control (through §5's tools) the agents it created, and MUST NOT let it see or control others unless the server's own policy grants that, for example to the person who owns every agent on the server.

Agents the server hosts that were not created through this extension (for example, ones the person started by hand) MUST NOT be visible to a principal through these tools unless the server's policy grants it.

An agent a principal may not see is answered as `unknownAgent`, never as `forbidden`, so that its existence is not disclosed.

### 10.2 Agents creating agents

When an agent hosted by the server calls these tools, the server MUST authenticate it as itself, a principal distinct from the person and from other agents, and the agents it creates belong to it.

A server MUST NOT give an agent created by another agent more than its creator has: another harness or model only if the creator could use it; a workspace only within the creator's; no weaker isolation (§11); no access to tools, credentials or other agents the creator lacks. A server SHOULD limit how many agents, and how many live submissions, one agent's descendants may have together.

### 10.3 Limits

A server MAY limit agents per principal, submissions per minute, queued submissions per agent and anything else, answering `limitExceeded` or `rateLimited` (§12).

### 10.4 Questions to the person

Agents ask the person things: to approve an action, to enter a secret, to choose. The server routes those to the person, by whatever means it has.

Controlling an agent MUST NOT confer the right to answer its questions. A server MUST NOT accept an answer to a question from a principal it has not authenticated as the person, and MUST NOT treat a message from a controller (a submission) as an answer.

While a turn waits for an answer, the agent's status is `input_required`. A server MAY tell a controller that much, with a summary that discloses nothing the question protects. It MAY put the question in a task's `inputRequests` (§8) only for a client it has authenticated as the person.

## 11. Isolation

The `isolation` setting says what the server enforces for every agent it hosts through this extension:

| Value | Meaning |
| --- | --- |
| `none` | Agents act with the full authority of the account the server runs them as: its files, processes, network and credentials. Restrictions apply only to what the server itself mediates. |
| `workspace` | Agents can read and write files only within their workspace (and the harness's own state). Processes and network are not confined. |
| `sandbox` | As `workspace`, and agents' processes cannot reach the network except through what the server mediates, nor see other agents or the server's credentials. |

A server MUST NOT declare isolation stronger than what it enforces, and SHOULD document how. A controller MUST assume that anything an agent can reach under the declared isolation, the agent may be instructed to use.

## 12. Errors

A failed tool call returns `isError: true` and `structuredContent`:

```json
{ "error": { "code": "busy", "message": "The agent's queue is full.", "retry": "safe", "retryAfterMs": 2000 } }
```

`retry` says whether sending the same input again can work:

- `safe`: the call did not take effect.
- `unknown`: it may have taken effect. Only keyed calls (§7.3) are safe to resend.
- `never`: the same input will fail the same way.

| Code | `retry` | Meaning |
| --- | --- | --- |
| `unknownAgent` | `never` | No such agent the principal may see. |
| `unknownSubmission` | `never` | No such submission on that agent. |
| `unsupported` | `never` | The harness, model, delivery, workspace, instructions, format or delete mode is not declared. |
| `busy` | `safe` | The agent is working and the delivery was `turn`, or its queue is full. |
| `agentUnavailable` | `safe` | The agent is `starting` or `unavailable` and cannot take the submission now. |
| `archived` | `never` | The agent is archived. |
| `idempotencyConflict` | `never` | The key was used for a different request (§7). |
| `limitExceeded` | `never` | A limit of §10.3 or §13; `data.limit` names it. |
| `rateLimited` | `safe` | Try again after `retryAfterMs`. |
| `forbidden` | `never` | The principal may not do this to an agent it can see. |
| `internal` | `unknown` | Anything else. |

## 13. Limits

| Limit | Value |
| --- | --- |
| `name` | 1–80 characters |
| `purpose`, `statusText` | 1–200 characters after trimming; optional, nonempty when present |
| `text` of a submission | 1–100,000 characters |
| `instructions` | at most 100,000 characters |
| Queued submissions per agent | a server holds at least 8 and MAY refuse more than 32 |
| `waitMs` | at most 30,000 |
| Page size | `agents_list` at most 100; `agents_history` at most 200 |
| Idempotency memory | at least 24 hours (§7) |

## 14. Example

A controller creates an agent, gives it work as a Task, and reads what it did. Request `_meta` is omitted.

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"agents_create","arguments":{"idempotencyKey":"k_7Qm2vR8sLx4Zp9Tn","harness":"pi","name":"triage"}}}
{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"agent":{"id":"agt_5b7d9f1a","name":"triage","harness":"pi","status":"starting","createdAt":"2026-12-10T18:00:00Z","updatedAt":"2026-12-10T18:00:00Z"},"created":true},"content":[{"type":"text","text":"…"}]}}

{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"agents_prompt","arguments":{"agentId":"agt_5b7d9f1a","requestId":"r_q8ZpL2vR7sKx3Mn1","text":"Summarize yesterday's failing builds."}}}
{"jsonrpc":"2.0","id":2,"result":{"resultType":"task","taskId":"tsk_91f0…","status":"working","createdAt":"2026-12-10T18:00:02Z","lastUpdatedAt":"2026-12-10T18:00:02Z","ttlMs":86400000,"pollIntervalMs":2000}}

{"jsonrpc":"2.0","id":3,"method":"tasks/get","params":{"taskId":"tsk_91f0…"}}
{"jsonrpc":"2.0","id":3,"result":{"resultType":"complete","taskId":"tsk_91f0…","status":"completed","result":{"structuredContent":{"submission":{"id":"sub_3c2a","agentId":"agt_5b7d9f1a","requestId":"r_q8ZpL2vR7sKx3Mn1","delivery":"followUp","state":"completed","reply":{"text":"Three builds failed…"},"createdAt":"2026-12-10T18:00:02Z","updatedAt":"2026-12-10T18:03:41Z"}}}}}

{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"agents_history","arguments":{"agentId":"agt_5b7d9f1a","from":"start","limit":2}}}
{"jsonrpc":"2.0","id":4,"result":{"structuredContent":{"items":[{"id":"m1","at":"2026-12-10T18:00:03Z","kind":"user","submissionId":"sub_3c2a","text":"Summarize yesterday's failing builds."},{"id":"m2","at":"2026-12-10T18:00:09Z","kind":"tool_call","tool":{"callId":"c1","name":"bash","input":{"command":"gh run list --status failure"}}}],"nextCursor":"…"}}}
```

A client without Tasks gets `{ "submission": { …, "state": "queued" } }` from `agents_prompt` and calls `agents_submission` with `waitMs` until the state is terminal.

## 15. Security considerations

- **Authority.** Creating an agent starts a program that acts with whatever authority §11 leaves it. A server MUST authenticate every principal, MUST apply §10 to every tool, and SHOULD let the person see and stop every agent, whoever created it.
- **Credentials.** A server MUST NOT put a controller's credentials, tokens or the server's own secrets into an agent's context, history or tool results.
- **Prompt injection.** A submission is untrusted input to the agent. History and replies are untrusted output to the controller: an agent's words can try to instruct the model that reads them.
- **Consent.** §10.4 is the line between steering an agent and acting as the person. A controller that is itself an agent can be instructed by what it reads; it must never be able to approve on the person's behalf.
- **Disclosure.** Unknown and unseen agents are indistinguishable (§10.1). Ids MUST NOT be the only protection: a guessed id is still answered as `unknownAgent` to a principal that may not see it.
- **Exhaustion.** Every input and page is bounded (§13). Servers SHOULD limit agents and submissions per principal (§10.3).

## 16. Privacy

History holds whatever people and agents wrote, including file contents, command output and credentials pasted by mistake. A server MUST NOT serve one principal's agents' history to another except under §10.1, MUST say how long it keeps history and what `erase` removes, and SHOULD let the person erase an agent.

## 17. Conformance

A conforming server:

1. declares the extension with valid settings (§3), lists every tool of §5 with conforming schemas, and gates optional sessions (§20) and supervision (§19) tools on their explicit capabilities;
2. passes the scenarios for §5 to §10 and §12, including: a resent `requestId` delivered once; a conflicting resend refused; a cancel naming a finished submission stopping nothing; an unseen agent answered as `unknownAgent`; a child agent refused anything its creator lacks; a submission never accepted as an answer to the person.

Scenarios and a machine-checked model of §6 to §8 accompany this document.

## 18. Relation to other work

- **MCP Tasks** (`io.modelcontextprotocol/tasks`) carries a submission's completion (§8). It is optional; `agents_submission` serves clients without it.
- **MCP Skills** and **Resources** may give agents instructions and files; this extension does not.
- **Agent Client Protocol** connects an editor to the agent it draws. A server MAY also speak it for interactive use; the two answer different questions.
- **A2A** exchanges tasks and messages between agents that trust each other as peers. This extension is for the party that runs agents and the parties that direct them.
- **AXP**, the Agent Xchange Protocol drafted in the Axo repository, specified hosts, hubs, replicated logs and pairing. This extension takes its command and delivery semantics and leaves transport, replication and device trust to MCP and to each server.

## 19. Supervision (optional)

When a server advertises `"supervision": true` in its `dev.leostera.mcp/managed-agents` extension capabilities, it exposes Erlang/OTP-style agent-to-agent monitoring without polling loops. If the setting is false or absent, the three supervision tools MUST NOT be listed or registered:


- **`agents_supervise`** (`erlang:monitor/2`): Registers or updates a durable supervision link `{ supervisor, worker, on?, delivery?, once? }` (`on` defaults to `["completed", "blocked", "failed"]`, `delivery` defaults to `"followUp"`, `once` defaults to `false`). Self-supervision (`supervisor === worker`) MUST be rejected.
- **`agents_unsupervise`** (`erlang:demonitor/1`): Removes a supervision link by `supervisionId` or `{ supervisor, worker }`.
- **`agents_supervisions`**: Lists active supervision links, optionally filtered by `supervisor` and/or `worker`.
- **`agents_create({ supervisor, superviseOn?, superviseDelivery?, superviseOnce? })`** (`spawn_monitor`): Atomically registers a supervision link from `supervisor` to the newly created worker immediately upon creation, eliminating any race between creation and monitoring.

On genuine live worker transitions (`completed`, `blocked`, `failed`), the server delivers a concise signal prompt to each subscribed supervisor using the link's `delivery` mode (`followUp` or `steer`) and a deterministic `requestId`. Links with `once: true` are automatically removed on first delivery. Supervision is purely agent-to-agent and carries no dependency on any higher-level grouping or workspace model.

## 20. Agent session links (optional)

`Agent.sessionId`, when known, identifies the agent's current conversation record. It is optional on older agents and servers, and uses the opaque id syntax of §4. Controllers MUST NOT parse it as an agent id, host address, path, or URL. An agent can outlive, switch, or branch its conversation record; metadata updates MUST NOT change these links.

### 20.1 `agents_sessions`

A server advertising `sessions: true` MUST expose this read-only, non-destructive, idempotent tool. False or absent means the tool MUST NOT be listed or registered, even if a handler exists.

| Input | Type | |
| --- | --- | --- |
| `agentId` | opaque id, REQUIRED | An agent visible to the principal (§10.1). |
| `limit` | integer 1–100 | Default 50; maximum links in this page. |
| `cursor` | nonempty string | Opaque `nextCursor` from the previous page for this agent. |

The input is strict: unknown fields MUST be rejected, not ignored. In particular, this tool has no session mutation or grouping inputs.

```ts
type AgentSessionRole = "current" | "branch" | "previous" | "archived";
interface AgentSessionLink {
  id: string;                // session id, not agent id
  role: AgentSessionRole;
  parentSessionId?: string;   // known parent conversation, e.g. for a branch
  createdAt?: string;         // RFC 3339 UTC when known
  updatedAt?: string;         // RFC 3339 UTC when known
}
interface AgentsSessionsOutput {
  agentId: string;
  currentSessionId?: string;
  sessions: AgentSessionLink[];
  nextCursor?: string;
}
```

`current` marks the conversation the agent currently uses; `branch` marks a related branch, `previous` a formerly current conversation, and `archived` an archived conversation record. These roles describe links, not agent lifecycle states. Archiving an agent does not require changing a current session link's role. A page MAY be empty. Unset optional fields MUST be omitted, not returned as `null`.

The returned `agentId` MUST identify the requested agent. When known, `currentSessionId` MUST match `Agent.sessionId` and the single `current` link across the full pagination traversal. That link need not occur on every page. For unchanged links, pagination MUST terminate without duplicate ids; a server MUST reject invalid or foreign cursors. An unknown or unseen agent MUST produce `unknownAgent`, including for archived agents whose links remain readable under the same authority rules.

This bridge does not require or import a separate sessions extension, prescribe a transcript format, grant transcript access, or depend on any higher-level grouping model. Inspecting links does not grant permission to attach to or read a session; attachment MUST apply the server's session authority checks. Servers that cannot attach existing conversations MUST explicitly reject `agents_create({ sessionId })` with `unsupported`, rather than silently create a fresh conversation. The fake and standalone reference servers deliberately support link inspection only, with one distinct current session per agent.
