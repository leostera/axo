# Transcript and persistence follow-ups

The supplied read-only audit inspected baseline `160878daf17f805683c6c9648c3b50f79fa40b9a`; its line numbers are historical. Findings below are reconciled with release source `05b5ecac01d67f1f67434a4866cbe9f350f7fc80`. This checklist does **not** claim these remaining changes are implemented or measured.

Keep the scale dimensions separate: S = account sessions; P = projects; M = rows held in one conversation; R = raw records; D = nonempty drafts; B = total draft bytes; L = live-reply characters. A large session directory does not eagerly populate every conversation. History pages contain 50 records.

## Fixed in build 106

- `ConversationFeed.keep` removes rejected `byID` entries inside the existing filter decision. The previous identity scan was analytically M(M+1)/2 comparisons for unchanged rows, not a measured latency. Its removal preserves the keep/stays predicate, order, surviving Item identity, cut/reset lookup pruning and reused-ID behavior.
- Focused tests and development feed measurements are retained in `results/feed-*.json`. They identify exact source/harness blobs and preserve noisy repeats. The remaining complete feed rebuild is still linear in held rows; the development runs are not device-frame or release-commit timing evidence.
- Read counters now account for marks evicted by `ChatSeen.trim`, including host-qualified duplicates. This fixes counter drift only: **the read-retention policy itself is unchanged**.

## Remaining work

### 1. Preserve read state beyond the mark cap

`ChatGroups.swift` still caps explicit marks at 1,024 and evicts oldest marks. Falling back to an older baseline can make a previously read conversation unread without new activity; clock-ahead marks can also be lost immediately after Mark all read.

- Persist necessary post-baseline marks in a keyed store. Do not merely raise the cap while retaining whole-dictionary writes/sorts.
- Define safe deletion: marks at/before the baseline, authoritative deletion, or an explicit retention policy—not silent resurrection.
- Test more than the current capacity, increasing read times, future-clock activity, Mark all read and persistence round trips.
- Current bounded UserDefaults persistence remains synchronous. Mark all read is one batched operation, not one defaults write per session.

### 2. Move draft persistence off the UI executor without weakening durability

`DraftTextStore.swift` still reads/decodes its archive synchronously and encodes/atomically writes the complete account archive. `PhoneWorkbench.saveDraftTexts` maps all drafts on actual edits/voice checkpoints. Cost depends on D and B, not automatically on S.

- Skip equal persistence snapshots only when they match the **last successfully written** archive, including destination mapping and voice state independent of dictionary iteration order. Failed writes must remain retryable; never skip `setDraft` composer side effects.
- Avoid repeated directory/backup-metadata setup only with first-failure and directory-recreation retry handling. These small changes do not eliminate full-archive work on real edits.
- A serialized versioned writer or destination-keyed storage needs explicit completion/error semantics: an old write must never overtake a newer snapshot.
- Keep base text and voice checkpoint atomic together. Preserve protection flags, unreadable-file non-overwrite behavior, account/sign-out fences, failure reporting and a final lifecycle flush.
- Do not debounce away existing write-before-return/process-crash guarantees without an explicit replacement contract. A lifecycle flush cannot save an immediately killed process. The current `.atomic` option establishes replacement atomicity; it is not evidence of fsync or power-loss durability.
- Vary draft count and byte size independently; measure UI-thread time and actual serialization/write bytes for typing, voice checkpoints, background and restore. Device filesystem stall magnitude is not established by the source audit.

### 3. Separate structural list changes from content/size changes

`ConversationList.swift` still walks feed rows and IDs before its early return, including content-only reveal callbacks. Reusable cells do not eliminate this bookkeeping.

Verified ranges (the file is unchanged between the audited baseline and build 106): `apply` 188–209; full `feed.items.compactMap` 192; snapshot 193; full ID extraction 194; early equality return 195; `rowsChanged` 214–219. The preserved `layoutSubviews` anchoring/gesture handling is 410–450, and visible-cell sizing is 457–464. These replace the earlier report's inaccurate line references; the findings and complexity analysis are unchanged.

- Introduce a rendered-membership/order change signal distinct from content-only sizing.
- A queued shelf row becoming a visible message under the **same ID** must count as a structural change; unchanged IDs/counts or an empty touched set are insufficient.
- Preserve visible-only sizing, gesture gates and reader anchoring.
- Test unchanged/reveal-only updates, same-ID queued-to-message transitions, prepend, cut and reset. Measure callback counts and list work separately from feed/model equality.

### 4. Index transcript tool/share lookups

`ChatTranscript.swift` still uses `messages.firstIndex` for tool progress/results and share replacement.

- Maintain call-ID/message-ID lookup positions or stable keys across append, prepend, cut/reset and share replacement.
- Preserve result-before-call and results whose call predates the current page.
- Measure tool progress/result, older-page and cut operations while varying M and R independently. Front insertion and cut reparsing remain separate costs; ordinary append is not proven quadratic merely because these paths exist.

### 5. Profile and improve growing-reply parsing/reveal work

Live progress still rebuilds/parses growing Markdown; reveal still performs grapheme traversals. Source establishes repeated work, not parser/layout milliseconds.

- Consider snapshot coalescing and off-main parsing with generation checks. Cache unchanged pieces; incremental tail parsing needs block-boundary correctness tests.
- Preserve Unicode-safe reveal indexes/word boundaries and invalidate them when the snapshot changes.
- Measure parser, Unicode traversal, layout and callback costs separately at increasing L; do not equate them with session-count scaling.

### 6. Measure and bound inactive conversation/image caches

Visited Chat objects retain history, parsed messages, feed rows and snapshots without an explicit inactive-history budget. Sharing snapshots may add copy-on-write costs; allocations traces are needed to quantify them.

- Profile retained memory after visiting many conversations and paging deeply before selecting a budget/eviction policy.
- Never evict selected/open/request-in-flight conversations or pending/uncertain send, voice or composer state. A cache is not durable delivery authority.
- If needed, reopen inactive history safely using epoch/cursor state.
- The image cache already uses NSCache and detached downsampling. It has no explicit cost budget; account for decoded bytes and transcript-owned inline Data before asserting pressure behavior.

### 7. Remove redundant grouping dependencies

The sidebar still passes read marks into grouping even though group selection does not use them. Build 106 bounds the directory projection, but this does not prove absent invalidation fan-out.

- Separate unread-row observation from grouping/cache inputs.
- Measure body counts and grouping/sort work before publishing redraw reductions.

## Validation boundaries

Preserve the existing reusable UICollectionView cells, UIHostingConfiguration, per-row observable Item identities, visible-cell sizing, anchoring/gesture gates, isolated end watcher and off-main initial/older-page parsing. This is not a missing-virtualization/eager-transcript-VStack finding. No session/project JSON disk cache was found in the audited paths.

Keep S/P fixed while varying M independently for unchanged feed updates, tool results, reply ticks, paging and cut. Separately vary D/B for persistence. On a Release iPhone collect Time Profiler, SwiftUI body counts, Allocations/COW stacks, File Activity, hitches and retained memory. Analytical counts and static ownership findings must not be presented as measured device latency.

This follow-up document is archived under tag `bench-ios-scale-results-106`. It does not advance primary main, alter the signed build, trigger a new release or authorize another installation attempt.
