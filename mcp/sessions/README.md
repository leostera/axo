# `dev.leostera.mcp/sessions`

An unofficial [MCP](https://modelcontextprotocol.io) extension for durable, append-only **agent session logs**: listing, reading, appending, searching, forking, merging, rebasing, redacting, translating, archiving, and sharing conversation transcripts.

- **Status:** Draft (`dev.leostera.mcp/sessions`, [SEP-2133](https://modelcontextprotocol.io/seps/2133-extensions)).
- **Separates data from compute:** A **session** is the durable, immutable-prefix log of turns, tool calls, tool results, artifacts, and notices. Live execution (starting, stopping, steering, configuring harnesses/models) belongs to [`dev.leostera.mcp/managed-agents`](../managed-agents/), which attaches an agent to a `sessionId`.
- **Works with zero running agents:** Any transcript archive, coding harness, evaluation suite, memory/compaction tool, or managed-agents server can implement or consume `sessions`.

## Files

- `specification/draft/sessions.md` — normative RFC 2119 specification.
- `schema/draft/schema.ts` — executable Zod v4 schemas and TypeScript types.
- `schema/draft/sessions.schema.json` — generated JSON Schema 2020-12 bundle.
- `schema/draft/generate.ts` — regenerates `sessions.schema.json` from `schema.ts`.
- `tests/schema.test.ts` — verifies JSON Schema sync and validates every JSON example in the specification.
- `../../specs/sessions/mcp-sessions.spock` — machine-checked Spock model of log immutability, CAS append/merge, fork/rebase/redact provenance, archival, and share snapshot isolation.

## Testing

```sh
node --import tsx --test mcp/sessions/tests/schema.test.ts
node specs/check-spock.mjs specs/sessions/mcp-sessions.spock
```
