# RFD0096 - Axo: terminal and peer read responsiveness

- Feature Name: `terminal-and-peer-read-responsiveness`
- Status: Implemented (unreleased)
- Author: leostera
- Start Date: 2026-12-07
- Document Type: Implementation design
- Amends: [RFD0041](RFD0041-axod-session-tasks.md), [RFD0089](RFD0089-independent-catalog-reads.md)

## Summary

Create macOS PTY masters nonblocking while Axod is their sole owner, before a
surface or output pump receives a duplicate. Keep the program's independent slave
blocking. List remote workspace metadata without inspecting that foreign path on
the local filesystem, and run peer-list snapshots on the blocking pool rather than
on the shared async workers. These are two independent fixes for observed hangs,
not a replacement terminal renderer or a larger RPC timeout.

## Motivation and guide

A production Mac's frontend was sampled waiting in
`ghostty_surface_free -> pthread_join`, while Ghostty's I/O thread waited inside
`write`. Pi itself could run normally. Separately, peer-list RPCs stalled for many
seconds, and unrelated agent brief requests missed their five-second deadline.
A frontend-only relaunch removed the surface join but did not cure the daemon's
peer-listing stall. Neither observation establishes a general CPU/rendering cost.

Closing or replacing a terminal surface must not wait for the shell to consume
input. Listing another host's `/home/...` workspace must not ask this Mac to mount
or inspect that path. While a peer snapshot waits for a filesystem or view lock,
local health/catalog and relay tasks must remain schedulable.

## Reference contract

### PTY ownership and input backpressure

`crates/axo-pty/src/process.rs` owns a new master/slave pair. On macOS it adds
`O_NONBLOCK` to the master's existing status flags after allocation/configuration
and before returning the pair. Close-on-exec and the slave's blocking flags stay
intact. Failure to establish this policy fails that launch; a blocking master is
not silently handed to an asynchronous embedded writer.

`SCM_RIGHTS` and Ghostty's duplicate share the master's open file description.
Neither the Swift attachment client nor Ghostty changes its flags. This differs
from setting flags on an already-shared or live production descriptor. The daemon
output pump already handles `WouldBlock`; input `write_all` waits for readiness
under its existing timeout when a queue fills. Timeout remains an explicit error;
this change adds no automatic replay and no second reader of terminal output.

Ghostty's normal PTY uses one descriptor for reading and writing, so its read-side
nonblocking setup also covers writes. Axo's external-I/O split instead reads an
independent attach socket. libxev's generic `Stream.initFd` only retains the write
FD; it does not set its status flags. Preparing the master at its ownership
boundary restores the nonblocking assumption without a client-side flag mutation,
unsafe thread cancellation, background AppKit destruction or leaked surfaces.
Linux's PTY flag and exited-terminal retirement behavior are unchanged. Windows
ConPTY is outside this Unix path.

### Peer listing

A peer's advertised absolute workspace path is listing metadata. Materializing
that record does not call `is_dir` on the foreign path. Starting a local remote-view
process still validates its local working directory and falls back to the host
home when unusable. Sessions, archived filtering, identities and status are not
omitted to make the listing faster.

The `axo.peer.sessions.list` IPC handler delegates the complete synchronous
snapshot to `spawn_blocking`. Its filesystem reads and view mutex therefore cannot
occupy the daemon's shared async worker threads. Local mirror-file checks retain
their existing meaning; no new cache, mutation, protocol or authorization exception
is introduced. Snapshot-worker failure is an explicit RPC error.

## Validation and rollout

Use private real PTYs to prove a macOS master begins nonblocking, its slave remains
blocking, duplicates preserve the policy, and a full unread input queue returns
backpressure with the existing bounded writer behavior. Low-level regressions
refuse an old blocking descriptor before writing, so they cannot strand the runner.
The embedded Ghostty regression deliberately fills unread raw input, then requires
surface freeing to finish below one second in a private worker with a 25-second
outer guard. The original blocking policy hits that guard; the nonblocking policy
passes. Both controls use the same fixture and leave production processes alone.

Preserve a nonexistent foreign workspace in a real peer-list fixture. With the
peer view mutex held by a bounded external fixture thread, poll the real RPC once
on a single-worker runtime: it must yield promptly, and an independent local
catalog request must complete before the mutex is released. Follow with the actual
embedded-surface teardown fixture and native packaging/daemon tests; isolated
success is not production UI acceptance.

Publish only exact tested integrated source. Existing macOS PTYs keep their old
policy until the daemon is gracefully updated, so installation is disruptive and
requires fresh Session/terminal interruption scope; do not modify live shared
flags as an emergency workaround. Preserve account identity, profiles, credentials,
histories and prior releases. Verify the loaded frontend as well as the installed
bundle and actual daemon readiness. The Unix peer-list fix also affects Linux;
its unchanged CUDA backend/full desktop shape must be preserved during its own
qualified delivery. Do not republish unchanged Windows/mobile/web deliverables.

## Alternatives and limits

A longer brief timeout hides stalled async workers. Moving surface freeing off
main violates AppKit/Ghostty ownership; abandoning a join leaks workers and state.
Setting `O_NONBLOCK` in an attached client changes shared daemon state after the
fact. Forcibly cancelling an I/O thread can leave locks or resources owned. A new
input proxy/protocol is unnecessary when the PTY owner can establish the correct
master policy before sharing.

This does not make arbitrary filesystem access instantaneous, bound every existing
input call end-to-end, or prove all future UI lag has the same cause. Persistent
local flight-recorder telemetry remains a separate requested feature; existing
OSLog/signposts and rotated daemon logs remain available.
