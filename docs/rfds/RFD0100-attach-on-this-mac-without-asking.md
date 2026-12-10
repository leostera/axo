# RFD0100 - Axo: attach on this Mac without asking

- Feature Name: `attach-on-this-mac-without-asking`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-10
- Document Type: Implementation snapshot
- Related: [RFD0097](RFD0097-terminal-first-sessions.md), [RFD0098](RFD0098-cli-resume-and-transcript-import.md), [RFD0099](RFD0099-mac-menu-bar-companion.md), [RFD0073](RFD0073-agents-vs-the-person-on-the-local-socket.md), [RFD0077](RFD0077-root-of-trust-for-answers-and-secrets.md)

## Summary

`axo attach`, `axo resume` and opening a Session from Quick Open, Spotlight or the Sessions
window attach immediately. axod no longer asks the person on an Axo device before an existing
Session's PTY is handed to a terminal on the same Mac. This replaces the "Terminal authority"
approval in RFD0097 for existing Sessions; everything else in that section stands.

## Motivation

With the terminal window gone (RFD0099), opening a Session from the Mac app means a Ghostty
window that says *Waiting for permission to attach … answer on an Axo device*, and an approval
the person must give to themselves, every time. It protects nothing a process in that position
cannot already reach:

- axod accepts only connections from the person's own user (`getpeereid`/`SO_PEERCRED`).
- Any such process may already run bare `axo` (or `axo.terminal.create`/`import`), which creates
  a Session and attaches to it without asking, with the same agent, tools and account.
- It can read the Pi transcripts on disk and run Pi itself.

So the question bought friction, not a boundary.

## What stays narrow

The boundaries that do mean something are unchanged:

- **Agents stay in their Session (RFD0073).** A caller that runs under a Session's pane may
  attach only to that Session. It cannot attach to another, and creating a Session does not give
  it one. Recognized as before, by process ancestry while the pane is still axod's child.
- **A grant is exact.** It names one process (pid and kernel birth time) and one open local
  Session, held in the bounded in-memory table until the process exits. PID reuse, children and
  other Sessions inherit nothing. `/axo-import` still moves the grant to the imported Session.
- **A grant is attachment only.** It is not `axo.terminal.input` or other RPC authority, relay
  identity, or agent impersonation.
- **Questions are still the person's.** Nothing a terminal can do answers an elicitation;
  risky computer actions, secrets and tool approvals ask on an Axo device as before (RFD0077).
- **Same Mac only.** Only Sessions open in this axod. Other Macs' Sessions are not attachable
  here.

What changes is accepted on purpose: a process of the person's user outside every Session (a
script, another tool, an agent that left its pane's process tree) may attach to and type into
an existing Session without anyone being asked. It could already create one of its own with the
same powers.

## Reference

- `axo.terminal.authorize`: for an unmanaged caller and an open local Session, register the
  exact-process grant and answer `accepted: true`, with no elicitation. Managed callers: own
  Session accepted, others `NOT_THAT_SESSION`. Unknown Session: invalid params. Full grant
  table: refused, as before.
- The CLI no longer prints a permission notice before attaching. If authorization takes longer
  than 750 ms (an older axod that still asks), it says it is waiting.
- `specs/sessions/terminal-cli.spock`: the `terminal_authority` model replaces the consent
  path with a grant to callers outside every Session. Negative controls: an inexact identity
  (`pid_or_session_only_grant`), a grant answering questions
  (`terminal_grant_answers_human_questions`) and a managed caller gaining another Session
  (`managed_session_attaches_elsewhere`) each violate an invariant.
- Tests: the daemon conformance test checks that an outside caller is granted every open
  Session without a question while a managed caller is refused and the grant is not input
  authority; the CLI tests attach, resume and pick with a linked account and assert nothing was
  asked.

## Rollout

Ships in axod and the bundled `axo` of the Mac app. Linux shares the code but is not
republished by this change.
