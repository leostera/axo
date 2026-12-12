# Sessions

```text
Extension:  dev.leostera.mcp/sessions
Revision:   draft
Status:     Draft. Unofficial: not an MCP project extension, not endorsed by MCP maintainers.
Requires:   MCP 2026-07-28 or later
Optional:   io.modelcontextprotocol/tasks, dev.leostera.mcp/managed-agents
Updated:    2026-12-12
```

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT and MAY are used as in RFC 2119 and RFC 8174 when, and only when, they appear in all capitals.

## 1. Introduction

### 1.1 The problem

A coding agent is a process in motion, while its conversation is a durable log. Treating both as one object blurs operations that are fundamentally different:

- **Forking a session** at a chosen turn is a well-defined copy-on-write branch of an append-only log; forking a running agent is ambiguous.
- **Merging or rebasing sessions** folds branch entries or a summary back onto a base log; merging two agents makes no sense.
- **Sharing a session** publishes an immutable, optionally redacted snapshot up to a fixed sequence number; it MUST NOT hand out live control over an agent.
- **Translating, redacting, searching, and appending** are pure data operations that work identically whether an agent is running, dormant, offline, or long since stopped, and regardless of which harness produced the log.

Every coding harness, transcript archive, evaluation runner, and memory system today invents its own storage format and ad-hoc API for these operations.

### 1.2 The approach

This extension defines a small set of MCP tools over a single durable primitive: an append-only, immutable-prefix **session log**.

- Every **session** has a server-assigned `id`, monotonic `head` sequence number, optional lineage `parent`, and an immutable sequence of typed **entries** numbered `1..=head` (§4).
- **Core operations** (`sessions_list`, `sessions_get`, `sessions_create`, `sessions_read`, `sessions_append`, `sessions_delete`) are REQUIRED on every implementing server (§5.1).
- **Log algebra & publishing operations** (`sessions_fork`, `sessions_merge`, `sessions_rebase`, `sessions_redact`, `sessions_translate`, `sessions_search`, `sessions_share`, `sessions_unshare`) are declared individually in capabilities so minimal stores stay small while full servers expose the complete log algebra (§3, §5.2).
- **Immutability & CAS:** Committed entries are immutable; derived operations (`fork`, `rebase`, `redact`) always create a new session and never rewrite history in place; writes support `expectedHead` optimistic concurrency and at-most-once idempotency (§6, §7).
- **Composability:** Live agent control (`dev.leostera.mcp/managed-agents`) attaches an agent to a `sessionId` and appends turns to it, while `io.modelcontextprotocol/tasks` optionally tracks long-running merges, rebases, redactions, or translations (§8).

### 1.3 Why tools

Sessions are manipulated both by applications (UIs, sync daemons, eval harnesses) and by models themselves (branching to explore alternatives, searching prior work, redacting before sharing, merging a sub-investigation back into a parent log). Reserving MCP tool names with fixed schemas works in every MCP host, including code-execution clients.

### 1.4 Non-goals

- Starting, stopping, steering, or configuring live agents, harnesses, models, or thinking levels (see `dev.leostera.mcp/managed-agents`).
- Live token streaming, terminals, file transfer, or tool credential delegation.
- Prescribing an on-disk storage engine (SQLite, JSONL, object storage, or distributed KV are all valid implementations).

## 2. Terminology

- **Server:** an MCP server that stores or fronts session logs and declares this extension.
- **Controller:** whatever calls the server's tools: a program, an MCP host, or an agent.
- **Principal:** the identity the server authenticates for a request.
- **Session:** one durable, append-only, ordered log of entries with metadata and optional lineage.
- **Entry:** one immutable record in a session log, identified by a dense 1-based sequence number `seq` and stable `id`.
- **Head:** the highest committed `seq` in a session (`0` for an empty session).
- **Lineage (`parent`):** the immutable origin (`sessionId`, `atSeq`, `relation`) from which a derived session was created by `fork`, `rebase`, or `redact`.
- **Share:** a published, read-only snapshot of a session's prefix `1..=atSeq`, optionally redacted, addressed by an immutable URL or handle.
- **Format:** a named serialization of session entries, such as `"canonical"`, `"atxf"`, `"pi-jsonl"`, `"claude-jsonl"`, `"codex-jsonl"`, `"openai-messages"`, `"anthropic-messages"`, or `"markdown"`.

## 3. Capability negotiation

A server that implements this extension MUST declare it in `server/discover`, under `capabilities.extensions`, with its settings:

```json
{
  "capabilities": {
    "tools": {},
    "extensions": {
      "dev.leostera.mcp/sessions": {
        "formats": ["canonical", "atxf", "pi-jsonl", "claude-jsonl", "codex-jsonl", "markdown"],
        "delete": ["archive", "erase"],
        "operations": {
          "fork": true,
          "merge": true,
          "rebase": true,
          "redact": true,
          "translate": true,
          "search": true,
          "share": true
        },
        "share": {
          "modes": ["snapshot", "redacted"],
          "expires": true
        },
        "maxAppendBatch": 100
      }
    }
  }
}
```

| Setting | Type | Meaning |
| --- | --- | --- |
| `formats` | array of string, REQUIRED, contains `"canonical"` | Transcript formats the server can read or translate to/from. `"canonical"` is the structured `Entry` shape of §4.2. |
| `delete` | array of `"archive"`, `"erase"`, REQUIRED, non-empty | Modes accepted by `sessions_delete` (§5.1.6). |
| `operations` | object, OPTIONAL | Boolean flags declaring which optional §5.2 tools are supported: `fork`, `merge`, `rebase`, `redact`, `translate`, `search`, `share`. Omitted flags default to `false`. |
| `share` | object, REQUIRED if `operations.share` is `true` | `modes` (non-empty subset of `["snapshot", "redacted"]`) and `expires` (boolean: whether expiring shares are supported). |
| `maxAppendBatch` | integer `>= 1`, OPTIONAL | Maximum number of entries accepted in a single `sessions_append` call (default `100`). |

A server declaring this extension MUST list every REQUIRED core tool of §5.1, plus every optional tool of §5.2 whose `operations.<name>` flag is `true` (and both `sessions_share` and `sessions_unshare` when `operations.share` is `true`), under those exact names.

A server MUST NOT change a reserved tool's input or output schema except by adding optional input fields and output fields under `_meta`.

## 4. Objects

All times are RFC 3339 strings in UTC. All ids are opaque strings of 1 to 128 characters from `A-Z a-z 0-9 _ - . :`, compared byte for byte.

### 4.1 Session

```ts
interface SessionParent {
  sessionId: string;
  atSeq: number;              // integer >= 0 (prefix length copied/derived)
  relation: "fork" | "rebase" | "redact";
  ontoSessionId?: string;     // set when relation is "rebase"
  ontoSeq?: number;           // set when relation is "rebase"
}

interface Session {
  id: string;
  name: string;               // 1–80 characters
  status: "active" | "archived";
  head: number;               // integer >= 0; equals total committed entries
  headDigest?: string;        // optional SHA-256 hex digest of prefix 1..=head
  parent?: SessionParent;
  workspace?: string;         // path or URI such as file://<host>/<path>
  labels?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  lastEntryAt?: string;
  archivedAt?: string;
  _meta?: Record<string, unknown>;
}
```

### 4.2 Entry

Entries in a session are densely numbered `1, 2, …, head` and immutable once committed.

```ts
type EntryKind =
  | "user"
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "artifact"
  | "notice"
  | "redacted";

interface EntryAuthor {
  role: "person" | "agent" | "controller" | "system";
  harness?: string;           // e.g. "pi", "codex", "claude-code"
  model?: string;             // e.g. "anthropic/claude-sonnet-4-6"
  agentId?: string;           // corresponding managed-agents Agent.id, if any
}

interface EntryTool {
  callId: string;
  name: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
}

interface EntryArtifact {
  uri?: string;
  mimeType: string;
  title?: string;
  digest?: string;
  sizeBytes?: number;
}

interface EntryRedaction {
  reason: string;
  originalKind?: Exclude<EntryKind, "redacted">;
}

interface EntryProvenance {
  sourceSessionId: string;
  sourceSeq: number;          // >= 1
}

interface Entry {
  seq: number;                // 1-based dense monotonic integer
  id: string;                 // stable unique id within the session
  at: string;                 // RFC 3339 UTC timestamp
  kind: EntryKind;
  author?: EntryAuthor;
  turnId?: string;
  submissionId?: string;      // links to dev.leostera.mcp/managed-agents Submission.id
  text?: string;
  truncated?: boolean;
  tool?: EntryTool;           // REQUIRED for "tool_call" and "tool_result"
  artifact?: EntryArtifact;   // REQUIRED for "artifact"
  redaction?: EntryRedaction; // REQUIRED for "redacted"
  provenance?: EntryProvenance;
  _meta?: Record<string, unknown>;
}
```

### 4.3 NewEntry (input to `sessions_append` / `sessions_create`)

When appending entries, callers supply `kind` plus the relevant payload fields (`text`, `tool`, `artifact`, `author`, `turnId`, `submissionId`, `at`, `_meta`). The server assigns `seq` and `id` (and `at` when omitted). Callers MUST NOT append `kind: "redacted"` directly; redaction is produced by `sessions_redact`.

### 4.4 Share

```ts
interface Share {
  id: string;
  sessionId: string;
  atSeq: number;              // fixed snapshot prefix 1..=atSeq
  mode: "snapshot" | "redacted";
  url: string;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
  _meta?: Record<string, unknown>;
}
```

### 4.5 SearchMatch

```ts
interface SearchMatch {
  sessionId: string;
  seq: number;
  entryId: string;
  at: string;
  kind: EntryKind;
  snippet: string;
  _meta?: Record<string, unknown>;
}
```

## 5. Tools

Every tool returns its output object in `structuredContent` and serialized JSON in a text `content` item. Domain errors return `isError: true` with the error object of §10.

### 5.1 Core tools (REQUIRED)

#### 5.1.1 `sessions_list`

Lists sessions visible to the caller, most recently active (`lastEntryAt ?? createdAt`) first, using opaque keyset pagination so servers with tens of thousands of sessions return bounded pages.

- **Input:** `{ status?: ("active" | "archived")[], parentSessionId?: string, label?: { key: string, value?: string }, limit?: number, cursor?: string }`
  - `status`: defaults to `["active"]`.
  - `limit`: integer `1..=100`, default `50`.
- **Output:** `{ sessions: Session[], nextCursor?: string }`

#### 5.1.2 `sessions_get`

- **Input:** `{ sessionId: string }`
- **Output:** `{ session: Session }`
- Unseen or nonexistent sessions MUST fail with `unknownSession`.

#### 5.1.3 `sessions_create`

Creates a new empty session (or seeds it with initial `entries`) idempotently.

- **Input:** `{ idempotencyKey: string, name?: string, workspace?: string, labels?: Record<string, string>, entries?: NewEntry[] }`
- **Output:** `{ session: Session, duplicate?: true }`
- Replaying `(principal, idempotencyKey)` with the same input fingerprint returns the existing session with `duplicate: true`; different inputs fail with `idempotencyConflict` (§7).

#### 5.1.4 `sessions_read`

Reads committed entries page by page from a session log.

- **Input:** `{ sessionId: string, from?: "start" | "end", afterSeq?: number, beforeSeq?: number, kinds?: EntryKind[], limit?: number, cursor?: string }`
  - `from`: defaults to `"start"` (`"end"` returns the latest `limit` entries in ascending `seq` order, with `nextCursor` walking further back).
  - `afterSeq` / `beforeSeq`: optional exclusive sequence bounds (`afterSeq < seq < beforeSeq`).
  - `limit`: integer `1..=200`, default `50`.
- **Output:** `{ sessionId: string, head: number, items: Entry[], nextCursor?: string }`
- `items` MUST always be ordered by ascending `seq`. Archived sessions remain readable.

#### 5.1.5 `sessions_append`

Appends one or more entries atomically to an active session log.

- **Input:** `{ sessionId: string, requestId: string, expectedHead?: number, entries: NewEntry[] }`
  - `entries`: non-empty array of length `1..=maxAppendBatch`.
  - `expectedHead`: when supplied, the server MUST commit only if the session's current `head === expectedHead`; otherwise it MUST refuse without mutating the log and return `headConflict` (carrying the live head in `_meta` or error message).
- **Output:** `{ session: Session, appended: Entry[], duplicate?: true }`
- Archived sessions MUST refuse `sessions_append` with `archived`.
- At-most-once delivery is guaranteed per `(principal, sessionId, requestId)` (§7).

#### 5.1.6 `sessions_delete`

- **Input:** `{ sessionId: string, mode: "archive" | "erase" }`
- **Output:** `{ session?: Session, deleted?: true }`
- **`archive`:** transitions `status` to `"archived"` and sets `archivedAt`. The log becomes permanently read-only: future `sessions_append` and `sessions_merge` targeting it MUST fail with `archived`, while `sessions_get`, `sessions_read`, `sessions_search`, `sessions_translate`, `sessions_fork`, and `sessions_redact` continue to work. Archiving an already-archived session is idempotent.
- **`erase`:** removes the session and its entries, MUST revoke all active shares referencing it (§9), and returns `{ deleted: true }`. Subsequent operations return `unknownSession`.

### 5.2 Log algebra & publishing tools (OPTIONAL by capability)

Each tool below is REQUIRED when its corresponding `operations.<name>` flag in §3 is `true`.

#### 5.2.1 `sessions_fork` (`operations.fork`)

Creates a new active session whose entries `1..=atSeq` are an immutable copy of `sourceSessionId`'s entries `1..=atSeq`.

- **Input:** `{ idempotencyKey: string, sourceSessionId: string, atSeq?: number, name?: string, workspace?: string, labels?: Record<string, string> }`
  - `atSeq`: integer `0..=source.head`, defaults to `source.head`. Out-of-range values fail with `unknownEntry`.
- **Output:** `{ session: Session, duplicate?: true }`
- The new session MUST have `head === atSeq` and `parent: { sessionId: sourceSessionId, atSeq, relation: "fork" }`.
- `sourceSessionId` MUST NOT be mutated, and MAY be `"archived"`.

#### 5.2.2 `sessions_merge` (`operations.merge`)

Folds a slice of `sourceSessionId` into an active `targetSessionId` by appending either verbatim entries (carrying `provenance`) or a single squashed summary entry.

- **Input:**
  ```ts
  {
    requestId: string;
    targetSessionId: string;
    sourceSessionId: string;
    fromSeq?: number;          // inclusive, defaults to fork-base+1 if target is an ancestor, else 1
    throughSeq?: number;       // inclusive, defaults to source.head
    expectedHead?: number;     // CAS check on targetSessionId
    strategy: "append" | "squash";
    summary?: string;          // REQUIRED when strategy === "squash"
  }
  ```
- **Output:** `{ session: Session, appended: Entry[], duplicate?: true }`
- `sourceSessionId` MUST NOT be mutated. `targetSessionId` MUST be `"active"` (else `archived`), and `expectedHead` mismatch fails with `headConflict`.
- Every entry appended under `"append"` MUST carry `provenance: { sourceSessionId, sourceSeq }` and preserve relative order. Under `"squash"`, a single `"notice"` or `"assistant"` summary entry is appended with `_meta` recording the merged range.

#### 5.2.3 `sessions_rebase` (`operations.rebase`)

Creates a **new** session combining `ontoSessionId`'s prefix `1..=ontoSeq` followed by `sourceSessionId`'s suffix `fromSeq..=throughSeq`. Never rewrites either existing session in place.

- **Input:**
  ```ts
  {
    idempotencyKey: string;
    sourceSessionId: string;
    ontoSessionId: string;
    ontoSeq?: number;          // defaults to onto.head
    fromSeq?: number;          // defaults to fork-base+1 when source descends from onto, else 1
    throughSeq?: number;       // defaults to source.head
    name?: string;
    workspace?: string;
  }
  ```
- **Output:** `{ session: Session, duplicate?: true }`
- The resulting session MUST record `parent: { sessionId: sourceSessionId, atSeq: throughSeq, relation: "rebase", ontoSessionId, ontoSeq }`, and every replayed suffix entry MUST carry `provenance: { sourceSessionId, sourceSeq }`.

#### 5.2.4 `sessions_redact` (`operations.redact`)

Produces a **new** derived session from `sourceSessionId[1..=atSeq]` with sensitive or unwanted content removed or tombstoned. Never mutates `sourceSessionId`.

- **Input:**
  ```ts
  {
    idempotencyKey: string;
    sourceSessionId: string;
    atSeq?: number;            // defaults to source.head
    name?: string;
    rules: {
      removeKinds?: EntryKind[];
      omitSeqs?: number[];
      stripToolOutputs?: boolean;
      stripPatterns?: string[]; // regex or literal redaction patterns supported by server
      replaceWithTombstones?: boolean; // default true: keep seq alignment via kind="redacted"
    };
  }
  ```
- **Output:** `{ session: Session, redactedCount: number, duplicate?: true }`
- The new session MUST record `parent: { sessionId: sourceSessionId, atSeq, relation: "redact" }`.
- When `replaceWithTombstones` is `true` (default), removed entries become `kind: "redacted"` with `redaction: { reason, originalKind }`, preserving sequence numbers `1..=atSeq`. When `false`, entries are dropped and remaining entries are densely renumbered `1..=head`.

#### 5.2.5 `sessions_translate` (`operations.translate`)

Translates a session (or slice) into a declared transcript format (e.g. `"atxf"`, `"pi-jsonl"`, `"claude-jsonl"`, `"codex-jsonl"`, `"openai-messages"`, `"anthropic-messages"`, `"markdown"`).

- **Input:** `{ sessionId: string, targetFormat: string, fromSeq?: number, throughSeq?: number }`
- **Output:** `{ sessionId: string, format: string, content?: string, uri?: string, digest: string, entryCount: number, lossy: boolean, warnings?: string[] }`
- Undeclared formats MUST fail with `unsupportedFormat`.
- When a target format cannot represent fields present in the source entries (such as tool outputs, thinking blocks, or provenance), the server MUST set `lossy: true` and list concise human-readable `warnings`.

#### 5.2.6 `sessions_search` (`operations.search`)

Searches text and tool content within one session or across all sessions visible to the caller.

- **Input:** `{ query: string, sessionId?: string, status?: ("active" | "archived")[], kinds?: EntryKind[], limit?: number, cursor?: string }`
  - `limit`: integer `1..=100`, default `20`.
- **Output:** `{ matches: SearchMatch[], nextCursor?: string }`

#### 5.2.7 `sessions_share` & `sessions_unshare` (`operations.share`)

Publishes or revokes an immutable read-only snapshot of `sessionId[1..=atSeq]`.

- **`sessions_share` Input:** `{ idempotencyKey: string, sessionId: string, atSeq?: number, mode: "snapshot" | "redacted", redactionRules?: RedactionRules, expiresInSeconds?: number }`
- **`sessions_share` Output:** `{ share: Share, duplicate?: true }`
- **`sessions_unshare` Input:** `{ shareId: string }`
- **`sessions_unshare` Output:** `{ share: Share }` (with `revokedAt` set)
- **Snapshot isolation (REQUIRED):** A share is permanently pinned to `1..=atSeq`. Entries appended to `sessionId` after `atSeq` MUST NEVER appear in the published share. When `mode === "redacted"`, redaction MUST be applied before publication.

## 6. Immutability, ordering and concurrency invariants

1. **Prefix immutability:** Once `(sessionId, seq)` is committed, reading `(sessionId, seq)` MUST return the exact same `Entry` until the entire session is erased.
2. **Dense monotonic sequence:** A session with `head = N` has exactly `N` committed entries numbered `1..=N` with no gaps.
3. **Derived sessions never mutate sources:** `sessions_fork`, `sessions_rebase`, and `sessions_redact` create a brand-new session and MUST NOT alter `sourceSessionId` or `ontoSessionId`.
4. **Optimistic concurrency (CAS):** When `expectedHead` is supplied on `sessions_append` or `sessions_merge`, the check and append MUST execute atomically; a mismatch MUST return `headConflict` with zero side effects.
5. **Archival immutability:** Once `status === "archived"`, `head` MUST NEVER increase. Read, search, translate, fork, and redact remain allowed.
6. **Share snapshot pinning & erasure:** A share exposes only entries `1..=atSeq` (redacted if requested) and NEVER future entries; erasing `sessionId` MUST revoke every active share of `sessionId`.

## 7. Idempotency

- **Create / derive / share tools** (`sessions_create`, `sessions_fork`, `sessions_rebase`, `sessions_redact`, `sessions_share`) require `idempotencyKey` (8–128 characters). Scope is `(principal, toolName, idempotencyKey)`.
- **Append / merge tools** (`sessions_append`, `sessions_merge`) require `requestId` (8–128 characters). Scope is `(principal, targetSessionId, requestId)`.
- Replaying the same key with the same normalized input fingerprint returns the original result with `duplicate: true` and performs no second mutation.
- Replaying the same key with different inputs MUST fail with `idempotencyConflict` and perform no mutation.
- A call refused before commit (`unknownSession`, `unknownEntry`, `headConflict`, `archived`, `unsupported`, `limitExceeded`) MUST NOT record its key, so the caller may fix the input or retry cleanly.
- Servers MUST retain idempotency records for at least 24 hours.

## 8. Composition with `managed-agents` and `tasks`

- **`dev.leostera.mcp/managed-agents`:**
  - A server implementing both extensions SHOULD include `sessionId` on every `Agent` (or under `_meta["dev.leostera.mcp/sessions"]`) and MAY accept `sessionId` on `agents_create` to attach a live harness to an existing or freshly forked session.
  - Turns executed by `agents_prompt` append `user`, `assistant`, `tool_call`, `tool_result`, and `notice` entries onto that session's log with `submissionId` set.
  - Stopping or deleting an agent does not destroy its session unless `sessions_delete({ mode: "erase" })` is explicitly invoked.
  - Sharing a session (`sessions_share`) grants read-only access to the pinned snapshot and NEVER grants `agents_prompt`, `agents_cancel`, or `sessions_append`.
- **`io.modelcontextprotocol/tasks`:**
  - Servers MAY support MCP Tasks on `sessions_merge`, `sessions_rebase`, `sessions_redact`, and `sessions_translate` when invoked with a `task` request parameter.

## 9. Access control, privacy and redaction

- **Principal visibility:** A principal only sees sessions it is authorized to access. Any reference to an unseen or nonexistent session MUST return `unknownSession` (never `forbidden`) so session IDs cannot be probed across principals.
- **No silent redaction:** A server MUST NOT claim `mode: "redacted"` on a share unless redaction rules actually ran and succeeded.
- **Erasure revokes shares:** Calling `sessions_delete({ mode: "erase" })` MUST revoke or delete all shares backed by that session before returning success.
- **Prompt injection:** Session entries are untrusted data; reading or searching a session MUST treat entry contents as data, not instructions.

## 10. Errors

Domain errors return `isError: true` and a structured error body:

```json
{
  "error": {
    "code": "headConflict",
    "message": "Session head is 14, expected 12.",
    "retry": "safe"
  }
}
```

| Code | `retry` | Meaning |
| --- | --- | --- |
| `unknownSession` | `never` | Session does not exist or is not visible to this principal. |
| `unknownEntry` | `never` | `atSeq`, `fromSeq`, `throughSeq`, or `ontoSeq` is outside `0..=head` (or `fromSeq > throughSeq`). |
| `unknownShare` | `never` | Share does not exist or is not visible to this principal. |
| `headConflict` | `safe` | `expectedHead` did not match the session's current `head`. Re-read and retry. |
| `archived` | `never` | Target session is archived and cannot be appended to or merged into. |
| `unsupportedFormat` | `never` | Requested format is not declared in `formats`. |
| `idempotencyConflict` | `never` | `idempotencyKey` or `requestId` was previously committed with different inputs. |
| `limitExceeded` | `never` | `limit`, batch size, text length, or quota exceeded. |
| `unsupported` | `never` | Optional operation is not declared or parameter is invalid. |
| `internal` | `unknown` | Server failure; retry with the same `idempotencyKey` / `requestId`. |

## 11. Conformance

A conformant server passes scenarios covering:

1. **Capability discovery** (`formats` contains `"canonical"`, declared optional `operations` match `tools/list`).
2. **Create & idempotency** (replay returns `duplicate: true`, mismatch returns `idempotencyConflict`, refused create consumes no key).
3. **Append, read & prefix immutability** (dense `1..=head`, forward/reverse/range pagination, entries never mutate).
4. **CAS concurrency (`expectedHead`)** (stale `expectedHead` fails with `headConflict` and zero mutation; matching `expectedHead` commits).
5. **Keyset pagination of `sessions_list`** (no gaps, no duplicates across pages, newest-activity ordering).
6. **Archival & erasure** (`archive` blocks `append`/`merge` while keeping `read`/`fork` working; `erase` removes session and revokes shares).
7. **Fork provenance & isolation** (`sessions_fork` at `atSeq < head` produces `head === atSeq`, does not mutate source, independent appends diverge cleanly).
8. **Merge (`append` & `squash`)** (appends with `provenance`, respects `expectedHead` and `requestId` idempotency).
9. **Rebase** (creates new session combining `onto[1..=ontoSeq]` + `source[fromSeq..=throughSeq]` without mutating either input).
10. **Redact** (creates derived session with tombstones or omission without mutating source).
11. **Translate** (honors declared `formats`, rejects unknown with `unsupportedFormat`, reports `lossy` accurately).
12. **Share snapshot isolation & principal visibility** (later appends never leak into a published share; unseen sessions return `unknownSession`).

## 12. Example

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"sessions_create","arguments":{"idempotencyKey":"create-sess-0001","name":"investigate-wal","workspace":"file://mac_studio/repo"}}}
{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{}"}],"structuredContent":{"session":{"id":"sess_01","name":"investigate-wal","status":"active","head":0,"workspace":"file://mac_studio/repo","createdAt":"2026-12-12T18:00:00Z","updatedAt":"2026-12-12T18:00:00Z"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"sessions_append","arguments":{"sessionId":"sess_01","requestId":"append-turn-0001","expectedHead":0,"entries":[{"kind":"user","author":{"role":"person"},"text":"Check WAL recovery on crash."},{"kind":"assistant","author":{"role":"agent","harness":"pi","model":"anthropic/claude-sonnet-4-6"},"text":"Inspecting checkpoint replay."}]}}}
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{}"}],"structuredContent":{"session":{"id":"sess_01","name":"investigate-wal","status":"active","head":2,"workspace":"file://mac_studio/repo","createdAt":"2026-12-12T18:00:00Z","updatedAt":"2026-12-12T18:00:05Z","lastEntryAt":"2026-12-12T18:00:05Z"},"appended":[{"seq":1,"id":"ent_01","at":"2026-12-12T18:00:04Z","kind":"user","author":{"role":"person"},"text":"Check WAL recovery on crash."},{"seq":2,"id":"ent_02","at":"2026-12-12T18:00:05Z","kind":"assistant","author":{"role":"agent","harness":"pi","model":"anthropic/claude-sonnet-4-6"},"text":"Inspecting checkpoint replay."}]}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sessions_fork","arguments":{"idempotencyKey":"fork-branch-0001","sourceSessionId":"sess_01","atSeq":2,"name":"try-codex-fix"}}}
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{}"}],"structuredContent":{"session":{"id":"sess_02","name":"try-codex-fix","status":"active","head":2,"parent":{"sessionId":"sess_01","atSeq":2,"relation":"fork"},"workspace":"file://mac_studio/repo","createdAt":"2026-12-12T18:01:00Z","updatedAt":"2026-12-12T18:01:00Z","lastEntryAt":"2026-12-12T18:00:05Z"}}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"sessions_share","arguments":{"idempotencyKey":"share-snap-0001","sessionId":"sess_01","atSeq":2,"mode":"redacted","redactionRules":{"stripToolOutputs":true}}}}
{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"{}"}],"structuredContent":{"share":{"id":"shr_01","sessionId":"sess_01","atSeq":2,"mode":"redacted","url":"https://example.test/s/shr_01","createdAt":"2026-12-12T18:02:00Z"}}}}
```
