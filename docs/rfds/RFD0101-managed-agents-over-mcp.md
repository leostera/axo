# RFD0101 - Axo: managed agents over MCP instead of AXP

- Feature Name: `managed-agents-over-mcp`
- Status: Draft
- Author: leostera
- Start Date: 2026-12-10
- Document Type: Proposal
- Related: [RFD0025](RFD0025-agent-xchange-protocol.md), [RFD0034](RFD0034-axod-as-an-axp-server.md), [RFD0043](RFD0043-axo-on-axp.md), [RFD0072](RFD0072-more-coding-agents.md), [RFD0073](RFD0073-agents-vs-the-person-on-the-local-socket.md), [RFD0077](RFD0077-root-of-trust-for-answers-and-secrets.md), [RFD0097](RFD0097-terminal-first-sessions.md)

## Summary

Axo's public contract for creating and steering agents becomes an MCP extension, [`dev.leostera.mcp/managed-agents`](../../mcp/managed-agents/specification/draft/managed-agents.md), instead of AXP. axod implements it as the reference server: eight tools with fixed names and schemas, messages delivered at most once by a `requestId`, completion observable by polling or as an MCP Task, ownership per principal, and an honest statement of what Axo confines its agents to. AXP's remaining rollout (RFD0025 steps 2, 4 and 5; RFD0043) is not pursued. `axp/` stays as the record of its design until this RFD is accepted, then is archived. Axo's internal wire between axod, the relay and its apps does not change with this RFD.

## Motivation

- **AXP has no implementer and is not converging on one.** RFD0043 measured it: "AXP is specified beside them with no user", and its `sessions` extension already disagrees with Axo (Workspaces, which RFD0038 removed). Moving Axo onto it is a five-phase migration of every peer.
- **Everyone who would call Axo already speaks MCP.** Coding agents, MCP hosts, code-mode runners and mcpfs all call MCP tools. An AXP client would be written for Axo alone. An MCP extension is callable from every one of them the day it ships.
- **The useful core of AXP is small and portable.** At-most-once commands, explicit prompt delivery, statuses, "a stop never ends a turn the client has not seen", and the person as the only one who answers questions are the parts others need. They are a page of semantics, not a transport.
- **MCP now has the pieces AXP had to invent.** Capability negotiation and extensions (SEP-2133), durable task handles (the Tasks extension), OAuth for remote callers, Streamable HTTP. What it lacks is the agent: the MCP Agents Interest Group lists durable execution, delegation and multi-turn interaction as ad hoc conventions today.
- **Axo is closer than it looks.** `axod mcp` already offers `session_create`, `session_prompt` with `followUp`/`steer`/`turn`, `session_catalog` and typed structured output. The gaps are a contract, retries, turn completion, portable history and ownership (Reference).

## Goals

- A specification any server can implement, written as the official MCP extensions are, with conformance scenarios and a model of its delivery and idempotency rules.
- axod passes it, locally (stdio and the local socket) and remotely (through the relay, for controllers such as mcpfs).
- A second, independent server (a Worker-hosted Pi) passes it before the draft is called stable.
- Nothing changes for people using Axo through its terminals, apps or phone.

## Non-goals

- Replacing Axo's internal wire (protocol 3) or the relay. Those can move later if the extension covers them; this RFD decides only the public contract.
- Terminals over MCP. Terminals stay local (RFD0097); the extension has none.
- Credentials for agents' tools. Binding an agent to delegated capabilities (for example mcpfs grants) is a separate extension.
- Sandboxing. Axo declares `isolation: "none"` honestly; confining agents is its own RFD.

## Guide-level explanation

### From a script

```ts
import axo from "/Users/Shared/mcpfs/servers/axo"; // or any MCP client

const { agent } = await axo.agents_create({
  idempotencyKey: crypto.randomUUID(),
  harness: "pi",
  name: "triage",
  workspace: "/Users/leostera/Developer/github.com/leostera/axo/main",
});
const { submission } = await axo.agents_prompt({
  agentId: agent.id,
  requestId: crypto.randomUUID(),
  text: "Find yesterday's failing builds and summarize them.",
});
let done = submission;
while (done.state === "queued" || done.state === "running") {
  ({ submission: done } = await axo.agents_submission({
    agentId: agent.id, submissionId: done.id, waitMs: 25_000,
  }));
}
console.log(done.reply?.text);
```

On the Mac, that agent is an ordinary Axo Session: it shows in the Sessions panel and on the phone, and `axo attach` opens its terminal. Its questions to the person arrive on the person's devices as they do today; the script sees only that the agent is `input_required`.

### From another agent

An agent in an Axo Session that calls `agents_create` creates a Session it owns. It cannot give that Session a folder outside its own, see Sessions it did not create, or answer the person's questions on anyone's behalf.

## Reference-level explanation

### Mapping

| Extension | axod today | Change |
| --- | --- | --- |
| Capability declaration | `axod mcp` speaks MCP `2025-06-18` (`crates/axo-mcp/src/lib.rs`) | Speak `2026-07-28` and declare the extension with harnesses (from the agents axod can run, RFD0072), `isolation: "none"`, `workspaces: "path"`, `delete: ["archive"]`, `history: ["messages"]`. |
| `agents_list` / `agents_get` | `session_catalog`, `whoami` | New tools over the same catalog, filtered by ownership. |
| `agents_create` | `session_create({name, folder, like})`, `axo.session.create` with an agent kind | Add `idempotencyKey`, `harness`, `model`, `instructions`; record the creating principal. |
| `agents_prompt` | `session_prompt` with `PromptDelivery::{Steer, FollowUp, Turn, Interrupt}` (`crates/axo-protocol/src/rpc.rs`) | Add a durable `requestId` ledger in axod, recorded before delivery; answer a `Submission`. |
| `agents_submission` / Tasks | `session_prompt` answers delivered or queued, with no handle on the turn | Track each submission to the end of its turn from Pi's turn events; answer with `waitMs`; offer Tasks when the client declares them. |
| `agents_history` | `session_catalog` gives the Pi transcript's path | Serve `messages` pages from the transcript, with `submissionId` on the user entry each prompt produced. |
| `agents_cancel` | Interrupt as a prompt delivery | Stop only the named submission's turn. |
| `agents_delete` | Close and archive | `archive` maps to archive; `erase` is not offered until Axo can say what it removes. |
| Ownership | RFD0073: a Session acts only as itself; any local caller sees every Session | Record the creating principal per Session; the person (signed Axo.app, the account through the relay) sees all; an agent sees what it created. |
| Questions | Only the person answers (RFD0077) | Unchanged. `input_required` is reported, never answerable by a controller. |
| Remote controllers | None: the cloud Worker is an MCP client of third-party servers, not a server | A Streamable HTTP endpoint per host through the relay, with OAuth, so mcpfs can mount `servers/axo`. |

### Order

1. The specification, its scenarios, and a Spock model of §6–§8 (delivery, idempotency, Tasks), each with an unsafe variant that must fail.
2. axod over stdio and the local socket: protocol revision, the eight tools, the `requestId` ledger, turn tracking, history, ownership.
3. The remote endpoint through the relay, with OAuth.
4. The second server, then a dated snapshot of the specification.
5. Archive `axp/` and `sites/axp.leostera.dev`.

### What AXP specified, and where it goes

| AXP | Here |
| --- | --- |
| Hosts, hubs, clients | Servers and controllers. A hub is an implementation choice (Axo's relay, mcpfs). |
| Transports, fragments, priority classes | MCP's transports. |
| `axp.hello`, negotiated extensions | `server/discover` and SEP-2133 extensions. |
| Pairing codes, device keys | Each server's own authentication: OAuth remotely, process identity locally. Axo keeps its pairing inside Axo. |
| Commands at most once by `commandId` | `requestId` and `idempotencyKey` (§7). |
| Records carrying the command id | The `user` history item carrying `submissionId` (§9). |
| `agent.stop` naming the turn | `agents_cancel` naming the submission (§5.7). |
| `sessions` create, archive | `agents_create`, `agents_delete`. |
| Statuses | `AgentStatus` (§4.1). |
| ATXF logs, verified replication, divergence | Not public. `agents_history` is a lossy view; a server MAY offer `atxf`. |
| Slots (streaming replies, tool progress) | Not in the draft. |
| `terminal`, `apps`, `assets`, `share`, `upgrade`, `local` | Out of scope, or Axo's own. |

## Drawbacks

- **The integrity guarantee is gone from the public contract.** AXP let any reader prove a hub had not forged or dropped records. A controller of this extension trusts the server for history.
- **Tools, not methods.** Fixed tool names in a server's namespace can collide with a server's other tools, and a model can call them like any other tool. The extension's schemas and Tasks binding are only as good as clients' support for them.
- **Lossy history.** The `messages` format drops what a harness stores beyond messages and tool calls.
- **MCP moves.** The extension targets `2026-07-28` and will track MCP's revisions, as AXP would not have needed to.
- **One more contract for Axo to keep.** Until the internal wire moves, Axo maintains protocol 3 and this extension side by side.

## Alternatives

- **Finish AXP (RFD0043).** Keeps verified replication and device trust public, at the cost of a five-phase migration and a protocol no one else speaks.
- **Agent Client Protocol.** Connects an editor to the agent it draws, one session per editor; it does not define who may create agents, idempotent prompts or ownership across controllers (RFD0072 rejected it as the common denominator for agents).
- **A2A.** Agent-to-agent tasks between peers; no model of a party that hosts agents and the parties that direct them, nor of the person behind them.
- **Untyped tools only.** Axo's existing `session_*` tools, documented. Cheaper now, but every controller would be written for Axo alone and retries would stay unsafe.
- **Protocol methods (`agents/create`) instead of tools.** Cleaner namespacing, but models and code-mode clients could not call them without host support.

## Unresolved questions

Before acceptance:

- Should `erase` be required, given what Axo can and cannot remove (transcripts synced to the cloud, backups)?
- Is `instructions` part of the core, or a harness capability only?
- Does `agents_history` need a `sinceSubmissionId` shortcut for "what happened in my turn"?

During implementation:

- How a principal is identified on the relay endpoint, and how the person is recognized there (RFD0077).
- Whether turn tracking for Codex, OpenCode and Claude Code (RFD0072) is precise enough to declare `steer` for them.

Out of scope:

- Streaming replies and tool progress.
- Delegated capabilities for agents (a separate extension, with mcpfs).

## Future possibilities

- A `dev.leostera.mcp/capability-grants` extension binding agents to delegated, attenuated grants from a capability broker such as mcpfs.
- An `atxf` history format with verifiable hashes, recovering part of what AXP guaranteed.
- Proposing the extension to the MCP Agents Interest Group once two independent servers pass it.
