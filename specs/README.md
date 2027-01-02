# Checking Axo's protocols

Run `pnpm run test:spock`. It runs `specs/check-spock.mjs` (four Spock gates) and then
`vitest run --config specs/vitest.config.mts` for the trace conformance suite.
`tools/spock/ensure-spock.mjs` downloads the checksum-pinned **Spock 0.22.0** binary into
`~/.cache/axo/spock/v0.22.0/<platform-arch>/` for the host; Vitest uses the same binary through **vitest-spock 0.22.0**.
No globally installed checker, account, daemon or cloud resources are required.

The gates in `specs/check-spock.mjs`:

1. `spock check --workers 2 --cache-dir <cache> --json .` — every model, including negative
   controls whose `expect` names the property/invariant they must violate.
2. `spock prove --workers 2 --cache-dir <cache> --json ...` — unbounded proof models under
   `specs/proof/` and the inductive invariants of the new safety models (the script lists
   them explicitly).
3. `spock test --local --mode dst --json .` — deterministic simulation tests against real Axo
   code in `specs/drivers/` (model-token storage/rotation and MCPFS event dedup/framing).
4. `spock test --local --mode drive --json .` — closed-loop model-driven tests with `ddmin`
   shrinking against the real `ProjectStore` and MCPFS subscription store.

For a quick check, run
`"$(node tools/spock/ensure-spock.mjs)" check specs/cloud/model-tokens.spock --model safe --json`.
The `--json` output contains one full verdict per line (plus cache note lines, which the gate
filters).

- **Models** are in `<suite>/<protocol>.spock`. Read the model configuration as well as the
  state machine: it identifies finite bounds, rules and fairness assumptions. An
  `expect = invariant(...)` model is usually a negative control: removing the rule must produce
  that counterexample. A few check reachability by requiring a counterexample to the inverse
  property.
- **Latest Spock features:** concurrent protocols use `actor` declarations, structural
  `receive`/`send`, and configured mailboxes (`Ordered`/`Unordered`/`Durable`/`Cap` plus
  `drop`/`duplicate`/`reorder` faults) in `api/host-pairing.spock`, `mcp/mcpfs-events.spock`,
  and `relay/host-socket.spock`. New safety models declare `inductive` invariants for
  `spock prove`. `specs/proof/` contains abstract unbounded models (tokens, auth leases,
  storage fences, MCPFS dedup) proved for arbitrary types/sizes.
- **Traces** in `conformance/` replay scenarios or observations. Most are model witnesses, not
  production instrumentation. The run-limits test also drives Axo's actual dispatcher and scope
  in-process. A valid trace says *this behavior is allowed*, not *all executions are safe*. That
  is why both gates run.
- **Debug one model:** `"$(node tools/spock/ensure-spock.mjs)" check specs/setup/session-timers.spock --model timer --json`.
  On a safe, finite model, look for an OK outcome and an empty `unchecked` array. To inspect raw
  counterexample exit codes rather than grading the model's expectation, add `--ignore-expect`.

## Coverage inventory

Existing suites cover agents, apps, assets, cancellation, elicitations, inference, relay,
sessions, setup and shares. The exhaustive pass adds:

- `cloud/`: model tokens, model gateway, provider OAuth, provider accounts/catalog, cloud agent runtime.
- `api/`: auth sessions/leases, host pairing, HTTP routes, projects, key rotation, push registration.
- `mcp/`: MCP OAuth, tool dispatch/safety, MCPFS connection, MCPFS event delivery, prompt framing.
- `cli/`: command catalog/confirmation/output contract and `axo cloud setup`.
- `storage/`: SessionDO schema/fence/cuts and Durable Object lifecycle/eviction/row bounds.
- `relay/host-socket.spock`, `shares/share-media.spock`, `agents/supervision.spock`.
- `proof/`: unbounded inductive proof models.
- `dst/` + `drivers/`: `mode = dst` and `mode = drive` tests against real TypeScript modules.

## Reading the migration

The [pre-migration specs](https://github.com/leostera/axo/tree/f14893c2/specs) are the reference for the original actor definitions, scenarios and source annotations. Older RFD measurements describe those runs; their state counts do not apply to Spock.

The ports check protocol obligations, not identity of the two engines' transition graphs. For example:

- **Sessions/setup:** weak fairness for cleanup means an operation continuously able to finish eventually does; it is not an OS or network guarantee.
- **Apps/assets:** script workloads, OAuth flows, cache isolation and delete/prompt races use separate finite configurations. Grants, cookies, object hashes and timers are symbolic. These checks do not exercise provider cryptography or Cloudflare.
- **Relay:** pairing and two-account access use separate starting configurations. A two-account trace can start with prepaired rows; it does not explore two concurrent pairing flows in full. Planned restart and unplanned crash are separate workloads. Leases, expiry and deadlines are logical events, not wall-clock scheduling; not every per-hop packet loss is independent.
- **Elicitations:** some handoffs and fanout are atomic, including parts of card publication and gate submission. The models check consent and binding under the modeled interleavings; they are not proofs of transport behavior or of a platform's authentication UI.

### Known counterexamples and comparison specs

- In `sessions/client-delivery.spock`, `legacy_cutback` can strand a tab that opened on a tail window: the sender clamps to a cursor the tab never received. The record remains available by paging older history; it is not lost. `proposed_cutback_replay` checks replaying the missing prefix; it is a design alternative, not a shipped fix.
- In `sessions/session-sync.spock`, the `legacy_unordered_*` models admit stale replies across handshakes. An old acknowledgement can clear a new append's in-flight count; losing that append can leave the two copies different with no pending retry. A delayed cut can also invalidate an acknowledged prefix. The archive-only safe configuration does **not** prove upload progress. The stale-ack sequence also violates `syncedOnceQuiet` in a 16-step replay with one message loss and no timer firings. This is not evidence that an ordered production socket admits that sequence.

Every original protocol has a Spock model. Keep each model's fault schedules, bounds and fairness assumptions aligned with the production protocol it covers; do not treat a narrower model as a substitute for a missing workload.

When changing a protocol, change its spec and add an observable trace. For a safety rule, also demonstrate that an unsafe variant actually violates the intended property. Do not treat a timeout, state limit, disabled property or missing checker as a pass.
