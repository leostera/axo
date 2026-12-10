# Checking Axo's protocols

Run `bazel test //specs:spock_test //specs:conformance_test` (or `pnpm test:spock`). Bazel downloads the checksum-pinned **Spock 0.15.0** binary for the host; the Vitest target uses the same binary through **vitest-spock 0.15.0**. No globally installed checker, account, daemon or cloud resources are required. For a quick check, the platform gates `:push_test`, `:recovery_test`, `:linux_sudo_input` and `:tools_ask_test` run just their named specs. The full suite is substantially heavier. On macOS the tools-ask platform gate additionally runs the original separately scheduled handoff using Bun.

- **Models** are in `<suite>/<protocol>.spock`. Read the model configuration as well as the state machine: it identifies finite bounds, rules and fairness assumptions. An `expect = invariant(...)` model is usually a negative control: removing the rule must produce that counterexample. A few check reachability by requiring a counterexample to the inverse property.
- **Traces** in `conformance/` replay scenarios or observations. Most are model witnesses, not production instrumentation. The run-limits test also drives Axo's actual dispatcher and scope in-process. A valid trace says *this behavior is allowed*, not *all executions are safe*. That is why both gates run.
- **Debug one model:** `bazel build //specs:spock_binary`, then `bazel-bin/specs/bin/spock.exe check specs/setup/session-timers.spock --model timer --json`. On a safe, finite model, look for an OK outcome and an empty `unchecked` array. To inspect raw counterexample exit codes rather than grading the model's expectation, add `--ignore-expect`. The `--json` output contains one full verdict per line.

## Reading the migration

The [pre-migration specs](https://github.com/leostera/axo/tree/f14893c2/specs) are the reference for the original actor definitions, scenarios and source annotations. Older RFD measurements describe those runs; their state counts do not apply to Spock. `docs/explainers/remote-access` is a separate interactive application, not the formal checker.

The ports check protocol obligations, not identity of the two engines' transition graphs. For example:

- **Sessions/setup:** weak fairness for cleanup means an operation continuously able to finish eventually does; it is not an OS or network guarantee.
- **Apps/assets:** script workloads, OAuth flows, cache isolation and delete/prompt races use separate finite configurations. Grants, cookies, object hashes and timers are symbolic. These checks do not exercise provider cryptography or Cloudflare.
- **Relay:** pairing and two-account access use separate starting configurations. A two-account trace can start with prepaired rows; it does not explore two concurrent pairing flows in full. Planned restart and unplanned crash are separate workloads. Leases, expiry and deadlines are logical events, not wall-clock scheduling; not every per-hop packet loss is independent.
- **Elicitations:** some handoffs and fanout are atomic, including parts of card publication and gate submission. The models check consent and binding under the modeled interleavings; they are not proofs of transport behavior or of a platform's authentication UI.

### Known counterexamples and comparison specs

- In `sessions/client-delivery.spock`, `legacy_cutback` can strand a tab that opened on a tail window: the sender clamps to a cursor the tab never received. The record remains available by paging older history; it is not lost. `proposed_cutback_replay` checks replaying the missing prefix; it is a design alternative, not a shipped fix.
- In `sessions/session-sync.spock`, the `legacy_unordered_*` models admit stale replies across handshakes. An old acknowledgement can clear a new append's in-flight count; losing that append can leave the two copies different with no pending retry. A delayed cut can also invalidate an acknowledged prefix. The archive-only safe configuration does **not** prove upload progress. The stale-ack sequence also violates `syncedOnceQuiet` in a 16-step replay against the original Feynman model: one message loss and no timer firings. This is not evidence that an ordered production socket admits that sequence.

Every original protocol has a Spock file. Fifteen originals remain directly runnable for comparisons whose fault schedules or bounds differ: `apps/{apps,connection-sign-in}`, `assets/assets`, `elicitations/{ask-rules,ask-the-person,tools-ask}`, `relay/{account-gateway,host-lease,planned-restart,relay-fragments,remote-access}`, and `sessions/{client-delivery,push-delivery,remote-sessions,session-sync}`. For example, `pnpm exec feynman check specs/relay/planned-restart.ts --walks 0 --brief`. The old remote-access playground still consumes that spec. Retire each comparison once its combined workloads, fairness and independently scheduled failures are covered or shown irrelevant to its properties; don't retire it merely because a narrower model passes.

When changing a protocol, change its spec and add an observable trace. For a safety rule, also demonstrate that an unsafe variant actually violates the intended property. Do not treat a timeout, state limit, disabled property or missing checker as a pass.
