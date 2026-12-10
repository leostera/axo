# RFD0098 - Axo: CLI resume and transcript import

- Feature Name: `cli-resume-and-transcript-import`
- Status: Implemented (released in 0.109; attachment approval superseded by RFD0100)
- Author: leostera
- Start Date: 2026-12-08
- Document Type: Implementation snapshot
- Related: [RFD0097](RFD0097-terminal-first-sessions.md), [RFD0077](RFD0077-root-of-trust-for-answers-and-secrets.md)

## Summary

Extend the terminal-first CLI with folder-local resume, an open-Session fuzzy
picker and source-preserving Pi JSONL import. An in-Session `/axo-import` hands an
already attached external terminal to its imported successor without replacing
its original history or stopping either agent. Existing terminal, daemon and
human-approval ownership remain unchanged.

## Motivation and guide

Knowing a UUID should not be necessary to return to work. Importing an existing
Pi transcript should display the imported conversation, not leave the terminal
showing its original Session while only a native window receives the focus event.

```sh
cd ~/project
axo resume                          # Latest open Session created exactly here
axo attach                          # Search open Sessions, then request permission
axo attach <session-id>              # Existing exact-ID behavior
axo session import './old chat.jsonl' # Copy into a new Session here and attach
axo --json session import ./old.jsonl # Import and print the record; do not attach
```

The picker searches manual names, Pi titles, IDs and folders using case-insensitive
subsequence matching. Arrows change selection, Enter selects, Escape/Ctrl-C cancels.
Cancellation creates and attaches nothing. Restoring the shell includes discarding
unread raw typeahead rather than letting agent/picker-intended bytes execute there.

`resume` means the latest **created open local Session** in the canonical current
folder, not the last-focused or last-active Session, a descendant folder, a remote
Session or an archived conversation. No match is a visible error, never fallback
creation. Resume and picker selection still require scoped attachment approval.

Import copies history into an Axo-owned transcript before starting the new Pi.
Relative source paths, symlinks and paths with spaces work. The original file and
original Session remain intact. This does not adopt a standalone Pi process or
continuously copy its future activity. Closing this terminal still only detaches.

## Reference contract

### Folder selection

`axo.terminal.latest {folder}` returns `SessionRecord | null` and is read-only.
The daemon canonicalizes the local directory, selects open records by exact folder,
and orders them by `created_at DESC, rowid DESC`. Creation timestamps have second
precision; a random UUID cannot break same-second ties chronologically. Closed
records are excluded. The returned record must still be present in the live
registry/catalog. Merely resolving a record never wakes or grants access to it.

### Owned import

`axo.terminal.import {sourcePath, folder}` returns the new `SessionRecord`.
Only an authenticated external process identity can use this local endpoint;
managed callers are rejected before mutation. It reuses the daemon's import
machinery, not another Pi owner or transcript database. Invalid paths, folders or
transcripts fail without creating a Session. The client validates the returned
folder, Pi agent and separate absolute transcript path.

Interactive import grants its exact creator attachment to only its new Session,
as terminal creation does. Background `--json` or redirected imports print the
record without entering a terminal UI. Lost/cancelled/timed-out import receipts
are uncertain, never automatically retried: inspect the catalog before retrying.
This does not change the permissions of ordinary `axo.session.create`.

### In-terminal import handoff

A successful Pi-originated import associates the old and imported Session with
existing terminal grants for the original. The grant **moves**, rather than
accumulating another entry, within the existing 256-entry bound. The original
Session keeps running; moving the grant does not revoke an already-open PTY FD.

`axo.terminal.follow {sessionId}` returns an imported successor or `null` only for
the exact external PID and kernel birth identity enrolled for that transition.
An unrelated process, child, reused PID or arbitrary GUI focus cannot obtain a
successor grant. This endpoint cannot authorize human answers, other RPC input,
arbitrary Sessions or descendants. It is not exposed as a managed-agent privilege.

The CLI subscribes to catalog events before checking its scoped successor, so an
import between subscription and inspection cannot be lost. Focus/lag notices
prompt a scoped read; their Session IDs alone never select the terminal's target.
Negotiation and subscription connections both authenticate the daemon before
sending bytes. On handoff the CLI restores/releases its old viewer, validates and
attaches the imported Session using the existing checked PTY transport, and
continues following subsequent imports. Input is never replayed between agents.

The original attachment lifecycle, queue bounds, geometry acknowledgement,
listener authentication and terminal cleanup remain those of RFD0097. No daemon
start/restart, account mutation, archival, history replacement or permission
bypass is introduced. Existing clients can ignore the new local-only endpoints;
new commands fail clearly against daemons that do not advertise their contract.

## Validation and rollout

Private real CLI/daemon/fake-Pi tests cover exact-folder resume without creation,
same-second creation order, picker search/approval/cancellation/restoration, relative
imports with spaced paths, source/history preservation, slash-import handoff and
both agents surviving detach. Store/server/protocol tests cover ordering, malformed
imports, managed-caller rejection, exact process scope and bounded grant transfer.
Client tests fence invalid or lost receipts and authenticate both event sockets.
`specs/sessions/terminal-import.spock` models scoped handoff, lifetime and grant
bounds, with intentionally unsafe negative controls. These do not establish
physical acceptance in every external terminal application.

Release only tested integrated source through the affected platform's official
channels. Mac and Unix daemon/CLI deliverables change; Windows daemon eligibility
must be determined from its actual compiled dependency closure. Do not republish
unchanged mobile, Watch or web clients. Signing, installer approvals, per-device
idle gates and existing full Linux runtime/legal constraints still apply.

## Drawbacks and alternatives

- A picker adds small terminal input/rendering machinery and requires Unicode,
  signal, paste, backpressure and cleanup tests. An external `fzf` dependency would
  simplify code but create a new machine prerequisite; this picker is bounded and
  dependency-free.
- Handoff adds a read-only event connection and scoped transient transition state.
  Following global GUI focus is simpler but would let unrelated UI activity redirect
  a terminal and its input. Blind periodic polling also misses the authority issue.
- Replacing the current Session's transcript in place would retain its UUID but
  overwrite working context and require a different live-runtime/history contract.
  A preserved successor is reversible and keeps existing import semantics.
- Doing nothing keeps imports native-focus-only and requires UUID lookup for every
  return to work. Reopening archived Sessions or changing daemon lifetime is a
  separate feature, not an implicit resume fallback.

## Limits and future possibilities

No remote-terminal picker, standalone Pi adoption, Windows console transport,
archived-ID reopen or persistent viewer lease is added. Native companion redesign,
inference extraction and build-system migration remain independent discussions.
