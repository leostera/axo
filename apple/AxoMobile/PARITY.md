# iOS parity audit — December 2026

Base audited: `origin/main` at `5f63e8b1` (latest 30 commits), plus subsequent managed-agent session-bridge changes through `160878da`.

| Shipped Web/Worker changes | Native iOS response |
| --- | --- |
| `dcbb2abf`, `fa261a0c`: account providers | Native Settings → Providers; typed owner-authenticated HTTPS client; independent per-provider login state; device-code polling, server-owned OAuth PKCE/code exchange, API keys, test/disconnect and default model/thinking. Existing ChatGPT App reuse is reported by the server as `appOAuth`; credentials never move through the app. |
| `e5714107`, `ae319b6d`: always-online cloud Ask Axo | Authenticated directory selects the `cloud` host, never an editable label or physical-Mac availability. Account assistant get/claim/bind/release and changed notices; create only after an explicit Send, and prompt only after binding. Server migrations change the binding without deleting the former conversation. |
| `3297d795`: dynamic cloud model discovery | Existing host/session model RPCs populate the native model picker. Empty catalogs or cloud-only `-32010` show an inline provider CTA; Settings dismissal and foreground return refresh models. |
| `47b6e052`: managed-agent purpose/current status | Optional metadata survives decoding, live replacement and clearing, and is displayed compactly in session rows, search, project lists, headers and session info. |
| `51816e98`: right-side activity | iOS already uses trailing row markers; retained. |
| `b39bbafc`: premature idle | A metadata Ready hint cannot end a turn while current live progress still establishes work. |
| `f4875b47`, `564057c1`: thinking/scroll stability | Retain native scroll-follow ownership; obsolete thinking reveals stop growing after the next block supersedes them. |
| `1a649563`: coordinator protection | Existing native close/archive path refuses an active coordinator until handoff. Server remains authoritative. |
| `7895e1f7`, `ca755d36`: Ask Axo/voice | Logo and explicit Ask Axo entry open the shared native cloud conversation. Existing native dictation/draft ownership and explicit send admission remain intact. No Mac voice or companion lifecycle changes. |
| `752120e2`, `5f3e5c84`, `160878da`: managed-agent conversation bridge | Worker/MCP tools changed, not native directory/provider/assistant wire contracts. No new native transport needed. |

## Boundaries

- No Worker or Web source changes and no Worker deployment required for this change.
- `hostKind` stays the protocol's open string vocabulary; `isCloud` is the explicit native semantic predicate. Unknown physical host kinds continue to decode.
- Provider snapshots contain only status/account labels/redacted hints. API keys and authorization codes are transient form inputs, never persisted, logged, or shown after connecting.
- The Worker owns OAuth verifiers, provider grants, account-wide defaults and assistant migration. iOS never implements provider token exchange or invents a cloud host ID.
- No macOS UI or daemon behavior changes. iOS opts into the new default assistant route explicitly; the Watch keeps its existing remembered-session routing. Shared transcript/activity fixes also feed the bundled Watch companion, whose separate installation/idle/approval gates remain in force. Shared protocol additions are additive; SwiftPM covers existing consumers.

## Validation lanes

- `swift test --package-path apple` (whole Apple package). Daemon interop requires `cargo build -p axod --bin axod --bin fake_pi` first, or explicit `AXOD_BINARY` / `AXO_TEST_FAKE_PI` paths to the unchanged fixture binaries. This suite uses isolated daemon state, never the running personal daemon.
- `xcodegen generate --spec apple/project.yml --project apple`.
- `xcodebuild -project apple/Axo.xcodeproj -scheme AxoMobile -configuration Debug -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`.
- Exact clean integrated release commit: signed device graph via `tools/apple/build_mobile_app.py`; identity-preserving installation via `tools/apple/install_mobile.py` only after installed identity, provisioning and lock gates pass.

Unit tests exercise cloud-only targeting, claim/bind ordering and conflicts, live migration/history preservation, provider setup recovery, provider wire shapes and authentication state machines, and nullable agent metadata/live activity. Simulator compilation is not physical sign-in, provider billing, or device-install evidence.
