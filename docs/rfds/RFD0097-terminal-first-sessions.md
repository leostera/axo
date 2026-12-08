# RFD0097 - Axo: terminal-first Sessions

- Feature Name: `terminal-first-sessions`
- Status: Implemented (release qualification)
- Author: leostera
- Start Date: 2026-12-07
- Document Type: Implementation design
- Amends: [RFD0051](RFD0051-generated-axo-cli.md)
- Related: [RFD0077](RFD0077-root-of-trust-for-answers-and-secrets.md), [RFD0096](RFD0096-terminal-and-peer-read-responsiveness.md)

## Summary

Bare `axo` in an interactive external terminal creates exactly one daemon-owned Pi
Session in the current directory and immediately attaches to its existing PTY.
`axo attach <session-id>` attaches to a known open Session without creating another.
The terminal renders; Axo retains process ownership, history, account tools and
cross-device visibility. No native window or competing daemon is launched.

## Guide-level explanation

```sh
cd ~/project
axo
# Ctrl-] then d detaches, returning to this shell.
axo attach <session-id>
axo session list
```

Closing the terminal detaches; it does not archive the Session or stop its agent.
Ctrl-C and other ordinary keys reach the agent. Session IDs and detach instructions
appear in the terminal before entering its UI. Existing noninteractive commands
and JSON contracts remain available. Bare `axo` with redirected input/output, or
with `--json`, fails before creating anything. Inside a managed Session, bare
creation is refused rather than silently creating a nested agent; existing explicit
commands retain their server-enforced caller scope.

The installed registered daemon must already be available. Missing setup produces
an actionable error, never another daemon, automatic restart, account change or
Login Items bypass. Pairing and platform permissions keep their existing ownership.

## Reference contract

The CLI uses the shared local client for negotiation, typed Session creation,
passive catalog lookup, unavailable-only dormant Pi wake and geometry updates.
Creation is never retried after a lost/uncertain receipt. After receiving an ID,
any attach failure reports that ID so the person can recover without creating a
duplicate. An attach selects the exact Session and its agent pane, not a similarly
named or most-recent Session. Archived and unavailable non-dormant panes fail visibly.

Before sending requests or accepting keyboard input, signed Mac clients authenticate
the listener with its kernel audit token and the `axod` identifier under their own
certificate requirement. Same-user checks apply on Unix; ad-hoc development retains
the existing native client's explicitly weaker, unsigned behavior. This confers no
signed-app/daemon authority on the CLI and adds no insecure flag. Attach uses the
existing checked v3 transport, not another wire implementation.

The daemon remains the only PTY reader. CLI output is snapshot replay followed by
live attach-socket bytes; input uses only the passed master. New Linux masters join
macOS in establishing O_NONBLOCK before sharing, with blocking slave streams and
unchanged descriptor flags. The CLI rejects an old blocking master rather than
mutating a shared descriptor. Input/output queues are bounded and backpressure
pauses reads. Signals remain serviceable while writes are blocked; five seconds
without input-write progress detaches with an explicit unsent-input error. A detach
chord behind a full input queue is not out of band: closing the terminal/signaling
still detaches immediately, or the bounded stall ends the client. No uncertain
bytes are automatically replayed.

A new independently opened nonblocking descriptor for the controlling terminal
avoids changing the shell's shared file-status flags. Its identity and foreground group must match the
interactive standard streams. Original termios configuration is restored on normal exit, error, hangup and
catchable termination while the device remains accessible. Display cleanup is
best-effort nonblocking output; a stopped renderer cannot delay termination. Ctrl-] escapes
only the documented detach chord; a doubled prefix sends a literal prefix.
Suspend restores the terminal before stopping this client, then re-enters on resume.
No process other than this CLI is signaled by its job-control handling. Before
restoring canonical mode, input-only TCIFLUSH discards unread raw typeahead so
agent-intended commands cannot execute in the parent shell. Pending/discarded input
is reported without its contents. This never waits for output to drain.

Before snapshot attachment, publish the actual terminal grid. A v3 snapshot's
captured grid must match that grid; a bounded read-only reattach reconciles a race
with another view, never repeated Session creation. SIGWINCH publishes updated
geometry while byte forwarding remains live. Existing multi-view last-resize
semantics remain; this is not a new input/viewport lease protocol. A lost output
stream is not silently labeled agent exit: reconcile the passive catalog and report
an explicit reattach instruction when the pane remains alive.

## Terminal authority (implementation refinement)

An external CLI is not the person or a managed pane. A trusted listener check alone
cannot authorize its attachment. Never treat its signature, a fabricated PTY or
self-reported context as signed-app/human authority.

Explicit `axo.terminal.create` reuses daemon Session creation and gives its external
caller a narrow in-memory attachment grant for only that new Session, bound to
kernel PID and birth time. Ordinary `axo.session.create` remains background creation
and grants no attachment authority; existing unsigned-outsider regressions stay intact. A known
managed caller never gains a foreign grant through creation. Bare `axo` therefore
still creates and attaches without a chooser or approval dialog.

A new `axo attach` process requests `axo.terminal.authorize` and waits for the
person's explicit Axo-device approval. That answer authorizes this process and
Session only. Managed callers retain own-Session attachment and cannot enroll for
foreign Sessions. Grants do not authorize other RPC input, agent impersonation,
relay identity, human answers or grants to descendants. PID reuse never inherits a
grant. The bounded grant table prunes dead processes outside its lock on the
blocking pool. No token is put in transcripts, environment or storage.

Explicit `axo.terminal.import` (`{sourcePath, folder}`, both absolute) is
`axo.terminal.create` for an existing Pi transcript: it refuses a managed caller
before reading anything, copies the whole JSONL through the same import path as
pi-axo's `/axo-import` (source left unchanged, only the header's `cwd` rewritten),
fails a missing, empty or non-Pi source without creating a Session or a transcript,
and grants its external caller attachment to only the new Session.

When an open Session's current Pi runs `/axo-import`, axod hands each external
process already granted that Session a grant for the imported one, recorded as
imported from it, before publishing `session.focus`. The process keeps its old
grant. `axo.terminal.follow` (`{sessionId}`) answers the open Session most recently
imported from that Session while this exact process birth held it, else `null`.
Global focus, another Session's import, a managed caller or another process never
moves a terminal; a CLI checks follow on its own Session when focus arrives and
once when it starts watching. Chained imports follow from each current Session.

`axo.terminal.latest` (`{folder}`, absolute; axod canonicalizes it) answers the
open local Session created last in exactly that folder, or `null`. It orders by
`created_at` (whole seconds) then insertion `rowid`, never by Session ID or recent
messages, and reads only: no grant, wake or mutation. Resume then authorizes as
`axo attach` does.

## Validation and rollout

Model lifecycle, uncertain creation and detach ownership in
`specs/sessions/terminal-cli.spock`, with unsafe negative controls. Real private PTY
fixtures drive the actual CLI and daemon/fake Pi: current directory, exactly one
Session, input including control/non-UTF8 bytes, replay/live output, resize, detach,
hangup, raw-mode restoration, backpressure and reattachment to the same process.
Also cover non-TTY/JSON rejection and missing-daemon failure before mutation.

Ship only exact tested integrated code. Changed deliverables are the Mac bundle/CLI
and Linux full GTK/Ghostty/CUDA runtime/CLI; Windows ConPTY is a separate transport,
not falsely advertised as supported by this Unix executable. Native GUI remains
available. No mobile/Watch/web update is required. Source publication is not device
readiness; preserve installed identities/data and honor signing, confirmations and
per-device idle/interruption scope. The earlier emergency restart approval covers
only its old exact release, never this update.

## Alternatives and limits

Running `pi` as a shell alias leaves ownership with Ghostty and does not establish
an Axo-managed Session. Launching a second CLI daemon splits profiles and runtime
ownership. Reading the PTY master steals output; changing flags after attachment
changes the daemon's open file description. A new terminal renderer is unnecessary.

This first slice does not introduce remote-host attachment, Windows console
transport, arbitrary archived-session reopen, daemon setup/repair, per-terminal
TERM negotiation or multi-writer leases. It does not promise restoration after
uncatchable SIGKILL or an OS crash. Those limits are not disguised as success.
