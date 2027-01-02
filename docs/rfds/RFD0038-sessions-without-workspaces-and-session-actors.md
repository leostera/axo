# RFD0038 - Axo: Sessions without Workspaces, and a task per Session

- Feature Name: `session-actors`
- Status: Part 1 implemented. Part 2 superseded by [RFD0041](RFD0041-axod-session-tasks.md)
- Author: leostera
- Start Date: 2026-11-09
- Updated: 2026-11-15
- Document Type: Proposal
- Supersedes: [RFD0014](RFD0014-workspaces-and-agent-led-sessions.md) (Workspaces)
- Amends: [RFD0022](RFD0022-sessions-across-macs.md) (transcript paths), [RFD0034](RFD0034-axod-as-an-axp-server.md) (split by owner), [RFD0037](RFD0037-axod-reactive-core.md) (step 5)

## Summary

Workspaces go, from axod and every client. A Session has a folder, its own, chosen when it is made and the home directory by default; nothing groups Sessions or keeps one open. Then the Session manager, today one object behind one lock, becomes a task per Session that owns everything about it, a registry that finds and starts them, and one task that writes SQLite.

**Status (2026-11-10).** Part 1 shipped: Workspaces are gone from axod, the Worker and every client. Part 2's goal shipped too, but by [RFD0041](RFD0041-axod-session-tasks.md), in one change rather than the operation-by-operation migration below, and with every Pi as axod's child rather than taken over. Part 2 is kept for its reasoning. RFD0041 is the contract.

## Motivation

- **`SessionManager` does everything.** It holds the SQLite connection and every pane behind one `std` mutex, the Pis' state behind a second, and about twenty more fields, a third of them nothing to do with Sessions (questions, assets, the input key, computer use). It is 13,000 lines across 26 files. Every handler gets the whole of it.
- **It cannot be made async as it is.** Every change to the state writes SQLite while the lock is held; an async write would hold a lock across an await. RFD0037 stopped every wait polling, but only by adding `StateChanges`, `wait_for_state` and `Interrupt`, which exist because everything waits on one lock.
- **Workspaces are the only thing that spans Sessions.** "Keep one Session open in each Workspace", the home Workspace that can't be archived, archiving a Workspace's Sessions together, and the replacement Session made when the last one closes are the only operations that need more than one Session at once. Without them every invariant is about one Session.
- **Workspaces no longer earn their place.** The Mac's sidebar stopped grouping by them; a title's first word says what a Session is about. What is left is a name for a folder, a creation sheet, a confirmation when the last Session closes, and two remote methods.

## Guide-level explanation

You start a Session in a folder: "New Session in Folder…" (⌘N, and the sidebar's +) searches the folders under your home directory and offers to pick any other; the palette also lists "New Session in <folder>" for the folders of your open Sessions. "New Session" (⌘T) starts one beside the selected Session, or in your home directory. Cloning a GitHub repository starts a Session in the clone, or shows the one already open there. Closing a Session closes it, without asking; nothing opens in its place. axod opens none by itself: with none open, the sidebar says so and offers a new one.

On the phone and the web, a new chat starts in the Mac's home directory; the remote API can also start one beside another (`like`). Chats show their folder's name where they showed their Workspace's, and the phone's grouped menu groups them by it.

Later, Pi will be able to move its Session to another folder (`/axo-set-cwd` in pi-axo); the folder is the Session's, so that is one more method, not a model change.

## Reference-level explanation

### Part 1: Sessions without Workspaces

- **A Session's folder** is `sessions.initial_pwd`, which every Session already has (a Workspace Session's is its Workspace's directory). `SessionRecord.folder` carries it to the Mac. The remote snapshot and the sync metadata carry `folderName`, its last component: remote clients never see a path from them.
- **Creating:** `axo.session.create { name?, folder? | like? }` makes a Session with Pi and a terminal in `folder` (absolute, an existing directory), in the folder of the open Session `like`, or in the home directory; both at once, a relative or missing folder, or a `like` that is not open are invalid params. A Session whose Pi cannot start is not made. `axo.remote.session.create { target, name?, like? }` accepts an optional name and `like`, but no folder path: the phone and the web never send a path. axod's MCP tool `session_create` takes `folder` or `like`, as the local method does, where `"self"` is the agent's own Session (`crates/axo-mcp/src/lib.rs`).
- **Explicit creation names (unreleased):** both creation methods accept optional `name`; MCP accepts `session_create({name,folder?,like?})`, and the CLI accepts `--name`. The name is parsed before effects (1–80 UTF-16 units, no controls or surrounding whitespace) and inserted as `manual_name` in the same transaction as the Session and panes, before the first snapshot or Pi startup. Automatic titles still update `name`, never the explicit override. Omission keeps default numbering and automatic naming; no database migration is needed.
- **Removed outright** (the app and axod ship together; the Worker first):
  - local: `axo.workspace.list`, `.create`, `.rename`, `.archive`, `.session.create`, and the `workspaceChanged` event;
  - remote: `axo.remote.workspace.list` and `axo.remote.workspace.session.create`;
  - `WorkspaceRecord`, `RemoteWorkspace`, `workspaceId` and `workspaceName` in records, snapshots and sync metadata;
  - the home Workspace, `ensure_open_workspace_sessions` and its retry timer, the replacement Session, and security-scoped bookmarks (the app is not sandboxed; a bookmark the app makes cannot give axod anything).
- **Stored data stays where it is.** axo.db keeps its `workspaces` table and `sessions.workspace_id`, unread and unwritten; no migration. The cloud's stored metadata named `workspaceId` and `workspaceName`; a HostDO schema step rewrites each stored row without them, naming its folder from `workspaceState.path` where the Mac had read it, and the Worker keeps rejecting them from a Mac. `workspaceState` (a Session's git state, RFD0022) keeps its name: it is stored in the cloud and was always the Session's.
- **Transcript paths.** A new Session's transcript is `<sessions>/<hostId>/<sessionId>.jsonl`, not under a Workspace directory; an existing one stays where `pi_session_file` says. Another Mac's copies are `<sessions>/<peerHostId>/<sessionId>.jsonl`, fetched again on first follow.
- **Importing a Pi transcript** (pi-axo) makes a Session in the importing Session's folder.

### Part 2: a task per Session

*Superseded by [RFD0041](RFD0041-axod-session-tasks.md), which built the registry, the Session tasks and the store writer (`tokio-rusqlite`) in one change, and rejected this part's step-by-step order. `specs/sessions/session-task.spock` was never written. Kept as history.*

Started once part 1 has shipped. It gets its own Spock spec, `specs/sessions/session-task.spock`, before any code moves: create, close, a pane's exit, restore, a Pi's restart and takeover, and shutdown, with races and crashes.

- **One task per Session** owns its panes, its layout, its Pi (the bridge on `AsyncFd`, takeover as a state machine, queued prompts, activity) and its rows. Everything that happens to a Session is a message in its mailbox, handled one at a time: a close, a pane's exit and a restart cannot interleave, and whichever comes second sees what the first did. A child's exit is a message to its Session, so the reaper goes; a close or shutdown is the next message, so `Interrupt` and `wait_for_state` go.
- **A Pi axod does not control is stopped.** A Pi still holding a Session's transcript when that Session's task starts its own (after an axod restart, or a Pi pane restarted by hand or by the app) is asked to shut down, then SIGTERM and SIGKILL go to its verified process group, and a new Pi starts on the same transcript. Busy or idle makes no difference: the Pi is Axo's to run, and one with no PTY axod owns has no one watching it. A holder that cannot be verified as the Session's Pi is never signalled. Built ahead of part 2 (`5a7e2a6`, 0.45): there was an idle-only takeover (`shutdownIfIdle`) for restarts nobody asked for, which left a busy survivor running; it is gone. Since RFD0041 (0.46) there is no takeover at all: every Pi holds axod's lifeline and exits with it, and a survivor still holding the transcript's lock, whose stored pid and start time match, is killed when axod next starts that Session's Pi.
- **A registry task** keeps the index of open Sessions and each one's summary (updated by its task), settings and the viewport; it lists, creates, restores at startup, and restarts a Session's task if it panics.
- **A writer task** owns the SQLite connection; everyone writes through it, matching SQLite's one writer. Reads that need no ordering use their own read-only connections.
- **Shared, not owned:** the event bus, as it is. Peer views move out of the Session state to their own owner beside the relay.
- **Not the Session manager's:** questions, assets, the input key, computer use, devices and each Session's git state become services the server owns; handlers take what they need.
- **Order:** the services move out; the 30 RPC handlers become async, still calling the old code; peer views get their owner; the writer task; Session tasks and the registry, operation by operation, while the lock shrinks; then the Pi's side (`pi_recovery`, `pi_bridge`, takeover) moves into the Session task.

## Drawbacks

- A group of Sessions can no longer have a name other than its folder's.
- An empty project no longer stays in the sidebar; recent folders in "New Session in…" are how you get back to it.
- Part 2 trades one lock for about 120 small tasks and a protocol between a Session's task and the registry; the spec is what keeps that honest.

## Rationale and alternatives

- **Split by concern** (a catalog actor, a panes actor, a Pis actor). Each is small, but every Session operation becomes a conversation between them with undo steps, and today's races come back as message races. Splitting by Session puts each invariant inside one task, as one Erlang process would own one Session's lifecycle.
- **Keep Workspaces, split by Session anyway.** Leaves the registry with the only multi-Session operations, and keeps a concept the app has stopped showing.
- **Group by git root.** Unneeded: the sidebar no longer groups at all.
- **Drop the stored columns now.** `sessions.workspace_id` is a foreign key, which SQLite can only drop by rebuilding the table under `foreign_keys = OFF`; nothing gains from it yet.

## Unresolved questions

- ~~Whether a Session's task should also own its libghostty-vt terminal state, or keep reaching it through a channel.~~ Settled by RFD0041 as built: neither. Each PTY's output pump in `axo-pty` owns its headless terminal and feeds it inline (`crates/axo-pty/src/output.rs`). The Session task holds the pane, and attachments subscribe to the pump.
