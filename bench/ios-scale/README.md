# iOS directory scale benchmark

## Question and decision

Can Axo ingest and interact with 10,000 sessions on four hosts and 1,000 projects without directory-sized work on ordinary UI updates? The target is <2 ms for a session delta, a 50-session workspace and the 1,000-project badge projection; <150 ms for initial hydration; <25 ms for a background search. Wall-clock regression limits have CI headroom; functional tests also protect host qualification, maintained counters, observation boundaries, cancellation and ordered-index correctness.

## Reproduce

From a clean checkout of the implementation being measured:

```sh
AXO_SCALE_COMMIT="$(git rev-parse HEAD)" \
AXO_SCALE_OUTPUT="$PWD/bench/ios-scale/results/candidate.json" \
swift test --package-path apple -c release --filter AxoMobileScalePerformanceTests

python3 bench/ios-scale/compare.py \
  bench/ios-scale/results/baseline.json \
  bench/ios-scale/results/candidate.json \
  --svg bench/ios-scale/comparison.svg
```

The baseline implementation is `160878daf17f805683c6c9648c3b50f79fa40b9a`. Its executable harness and recorded run are preserved at `4e39a5ac4cde20894c507611829951d2c8e95004` on the archival `bench/ios-scale-baseline` branch; the baseline has the production tick reconciliation, directory sorting, membership filtering and fuzzy-search paths from that implementation. The candidate calls their actual indexed/background replacements. Fixture generation, model transport setup, and collection of the equality-test inputs are outside measured operations. The tests do not access an account or modify real device preferences.

Each JSON run preserves absolute samples, configuration and implementation provenance. Development runs explicitly marked `+working-tree` are not release-commit verification. Five samples provide useful regression signals, not statistically credible production p99 estimates. Repeat runs on the same machine, without overlapping builds, before publishing comparisons. `compare.py` computes nearest-rank p95/p99 and median p50 from the files; do not edit generated numbers by hand.

## What is measured

- Hydration ingests the full host/session and project snapshots. Candidate subpoints separate session and project ingestion. Remote JSON decoding already runs in the RPC/router actors; these are model-ingestion timings, not a network round trip.
- A session tick follows the same phone path as an account event, including the open host model. A retained previous row snapshot intentionally exercises copy-on-write hazards.
- Sidebar/badges include the bounded directory window and reading all 1,000 maintained project counters. A project workspace resolves its own 50 members, not the whole directory.
- `project_snapshot_update` measures the existing full-snapshot project response: candidate comparison runs in an actor and the main actor applies only affected projects. Its `_main_apply` subpoint isolates the UI-executor cost. Additional candidate operations exercise actual single-project metadata and single-session filing responses, rather than just a primitive index update. `single_project_index_update` measures that primitive separately. The current wire protocol returns full snapshots; none of these includes a network round trip.
- Search runs over the actual actor-owned corpus, preserving the shared Smith-Waterman matcher and publishing a bounded top-K result window without computing unused highlights. `first_search_with_corpus_ingestion` explicitly records one-time preparation plus its first query before repeated-query measurements. SwiftPM latency is not a measurement of main-thread scheduling or frame hitches.
- Row equality compares 10,000 retained/new value snapshots, including lookup-map construction. It is a model diff-cost test, **not** a SwiftUI frame-time benchmark. Production lists use lazy/reusable rows and bounded result windows.
- Read persistence exercises a real UserDefaults suite after marking 10,000 sessions read. The existing read-mark store is capped at 1,024 entries; there is no 10,000-session JSON directory cache to serialize on a session tick. Full draft-archive persistence is a separate composition path and must not be represented by this read-mark timing.

## Functional and Apple validation

```sh
# If Rust interop fixtures are built in another worktree, pass their absolute paths:
# AXOD_BINARY=/path/to/target/debug/axod AXO_TEST_FAKE_PI=/path/to/target/debug/fake_pi
swift test --package-path apple
swift test --package-path apple -c release --filter AxoMobileScalePerformanceTests
xcodegen generate --spec apple/project.yml --project apple
xcodebuild -project apple/Axo.xcodeproj -scheme AxoMobile \
  -configuration Debug -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath /tmp/axo-ios-scale-derived CODE_SIGNING_ALLOWED=NO build
```

`SessionDirectoryTests` exercises AVL bulk-build/insert/remove/window behavior against a reference set, host-qualified duplicate IDs, moves, archives, presence, pending requests, read counters, retained value snapshots, summary identity across reloads, search cancellation, shared fuzzy-ranking equivalence, cold bulk snapshots and out-of-order project-delta continuations. The existing mobile tests continue to cover local creations before the server listing catches up, transcript paging, queued prompts, voice drafts and account/credential fences.

Actual scrolling/typing frame timing, visible-cell counts, relative-age formatting and SwiftUI invalidation require simulator/device instrumentation. Static verification of `List`, `LazyVStack`, stable host-qualified IDs, lightweight Equatable row content and `UICollectionView` reuse is not a claim of a measured 60/120 Hz frame rate. Preserve user data and never load the synthetic directory into a real signed-in account.
