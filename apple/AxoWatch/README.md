# Axo Watch companion

The Watch is a companion client, not a host: it does not run Sessions or enroll as a host. The full iPhone companion artifact embeds the Watch app. Sign in on the iPhone and open Axo on the Watch; WatchConnectivity synchronizes that same native sign-in automatically. There is no Watch login, pairing code, or separate account enrollment.

The companion verifies the account with the existing `/api/auth/me` endpoint on foreground and periodically while active. A signed-in Watch uses an acknowledged HTTPS mailbox for its account/session stream, with the same native client and conversation models as the iPhone. watchOS blocks ordinary apps from opening WebSockets (Apple TN3135); Mac/iPhone clients retain their existing WebSocket transport. It never runs an agent locally.

## Talk into one Session

1. Sign in on the iPhone if needed, then open Axo on the Watch.
2. Choose an existing agent Session from the account-wide **Active** and **Earlier** groups, using the shared iPhone/web rules. Machines are secondary row labels, never groups. The account-bound selection and title survive relaunches; the in-memory catalog and conversation survive foreground changes. The same Session can reopen after its host restarts, but an old recording cannot cross that host-generation boundary. A disappeared Session never silently reroutes.
3. Tap the **microphone** and allow microphone access on the Watch. A fixed 44-point bottom row shows small Cancel/Send icons and a 10-point metered waveform—no system dictation sheet, keyboard, or live transcript. The conversation scrolls beneath a transparent glass overlay, with bottom content spacing to keep the newest line unobscured, and stays scrollable with the Digital Crown throughout preparation, recording, and transcription; its Session title sits in a quiet, single-line label at the very bottom. Your messages—including pending and queued prompts—use right-aligned blue bubbles like iPhone, with agent replies on the left. Tools, reasoning, and empty messages are filtered before layout, rather than leaving blank rows. Recording is capped at 90 seconds.
4. Tap **↑ Send** to stop the microphone, transcribe on the paired iPhone, and send directly to that Session. There is no review sheet. **× Cancel** discards the attempt, including during transcription. An unsent message remains explicitly retryable without displaying a transcript preview.
5. Read the streamed conversation. Tools and reasoning remain hidden. Scroll with the Digital Crown; there is no Latest/down-scroll button.

Audio is recorded as bounded mono AAC and leaves the Watch **only after Send**, through WatchConnectivity to the paired iPhone. The iPhone copies incoming temporary files before the delegate returns, transcribes locally with [English Parakeet v2](../AxoMobile/PARAKEET.md), and returns a request-bound result. Audio is not uploaded. To set up the speech model, open Axo on the iPhone and tap the microphone once; if the cache is missing, the Watch reports that setup is needed and sends nothing. Keep the paired iPhone nearby. Phone activation occurs at application launch, including background wakes. Locked-Keychain unavailability is not mistaken for sign-out; non-secret metadata can recognize the already published Watch identity for local transcription only, never grant API access. Temporary recordings are removed on completion/cancellation.

Requests/results are bound to the account, exact sign-in fingerprint, request ID, and expiry. Cancellation fences late callbacks. Audio/file size, duration, reply size, cached replies, and outstanding work are bounded.

Prompts use the shared command-ID/retry logic and follow-up delivery, so they do not interrupt an agent already working on the host. Uncertain delivery is shown instead of inviting a duplicate send. Offline hosts remain readable but cannot receive a prompt. Elicitation answers, voice playback, and a routing agent are not implemented; questions currently direct you to the iPhone.

Agent replies use the same parsed Markdown blocks and inline styles as iPhone: headings, paragraphs, bullets/numbered lists, quotes, rules, code fences, and tables. Code wraps for the small screen; tables become labeled row cards rather than requiring sideways scrolling. Bold, italics, inline code, and web links retain their styles. Links do not fetch anything automatically, and only HTTP(S) URLs may open from the renderer.

Message text uses Dynamic Type-scaled sizes. On watchOS 26 the voice controls use clear Liquid Glass (translucent material on older systems), with no solid rectangular backing. Scrolling towards the top loads older pages through the same history API as iPhone. Stable message IDs retain the reading anchor. Loading requires a reader gesture, is single-flight, and scans at most three automatic pages per gesture when pages contain only hidden tools. A failed window is not retried in a loop; a fresh gesture or the Earlier messages button can retry it. No paging runs automatically just from opening a chat at its newest messages.

## Brand and watch-face mascot

The Watch uses Axo's existing app-icon artwork, Fredoka wordmark, and actual Rive mascot frames. The mascot lives in the app header; tapping it gets a small happy reaction, respecting Reduce Motion. It is not a separate drawing or a bundled Rive runtime.

A lightweight WidgetKit extension provides the mascot for **circular** and **corner** complication slots. On the Watch, edit a compatible face → Complications → select a small circular/corner slot → **Axo**. Tapping the mascot opens the app and its remembered session; it never starts recording. The complication is a static launcher, not a live status indicator: no polling, shared credentials, account details, or microphone access. The complication draws native SwiftUI vector paths from the same geometry that generates the Rive Mark artboard, with no bitmap/template-image mask. The mascot stays in WidgetKit's default foreground group (normally white), not the personal watch-face accent group. No user-selected accent is hard-coded. Public artwork is unredacted for Always On, and installing a new build/renderer requests a single timeline refresh (not one per wrist raise).

**No continuous blinking/head animation:** Apple explicitly says complications show snapshots and do not support animation. Live mascot animation belongs inside the app, not a watch-face timeline loop. See [Apple's complication design constraints](https://developer.apple.com/documentation/widgetkit/converting-a-clockkit-app#Design-the-complication-using-SwiftUI).

## Sign-in behavior

- Keep the phone and Watch apps open for the first sync. Apple may wake the phone app for later Watch requests, but reachability and background delivery are controlled by watchOS/iOS.
- A live request establishes the phone's identity. Subsequent contexts use monotonic revisions; a delayed old sign-in cannot undo a newer sign-out.
- The Watch stores the sign-in in its own unlocked-only, this-device-only Keychain item. No credentials are logged or stored in defaults.
- Signing out on the iPhone revokes the shared server credential and sends a signed-out context to the Watch. A Watch without connectivity detects server revocation when it next reconnects; instantaneous offline revocation is not possible.
- Network failure shows **Not connected**, rather than pretending the account has signed out. A server authorization refusal clears the Watch's cached credential.
- Both apps must use the configured companion bundle relationship. An older standalone installation may already use `dev.leostera.axo.watch`; matching that identifier does not prove compatible companion metadata or preservation of its signed Keychain scope. Inspect the existing installation before replacing it.

## Build and test

From the repository root:

```sh
swift test --package-path apple --filter 'AxoCompanionTests|AxoWatchModelTests|AxoMobileModelTests'
xcodegen generate --spec apple/project.yml --project apple
xcodebuild -project apple/Axo.xcodeproj -scheme AxoMobile \
  -destination 'generic/platform=iOS Simulator' build  # simulator iPhone bundle with embedded Watch app
open apple/Axo.xcodeproj
```

All Apple app targets (`Axo`, `AxoMobile`, `AxoWatch`, `AxoWatchComplication`) are declared in `apple/project.yml` and generated into `apple/Axo.xcodeproj`.

`apple/AxoCompanion` contains shared authentication, ordered snapshots, bounded voice messages, phone file transcription, and WatchConnectivity adapters. `apple/AxoWatchModel` binds drafts to one remembered target and adapts `PhoneWorkbench`. `apple/AxoVoiceUI` shares the metered waveform with the phone. `Sources/AxoWatch/` contains the Watch UI and recording engine. `AxoMobileLifecycle` starts the shared phone environment before window creation; credential changes publish new snapshots.

## Run on devices

Xcode must already trust both devices, Developer Mode must be enabled, and the development profiles named by `apple.phone_profile`, `apple.watch_profile`, and `apple.watch_complication_profile` in `config.json` must be installed. Profile creation/registration is an explicit Apple-account operation; build and install scripts never do it automatically. Signing credentials and profiles stay outside Git. The canonical identifiers are `dev.leostera.axo` (phone), `dev.leostera.axo.watch` (watch), and `dev.leostera.axo.watch.complications` (WidgetKit). Old `.phone` profiles do not authorize these targets.

Build the signed companion IPA with `tools/apple/build_mobile_app.py`, then use `tools/apple/install_mobile.py` for read-only checking and approved in-place installation (including the Watch after a matching phone build). See [tools/apple/README.md](../../tools/apple/README.md). The legacy `apple/AxoWatch/run_device.sh` script still references removed Bazel targets and is not part of the native flow.

**Do not run an installer against an unresolved existing Watch identity.** The installer checks bundle signatures, versions and existing installed identity, not preservation of the installed app's credentials. First follow [the distribution preservation gates](../DISTRIBUTION.md#preservation-probes-before-migration). A bundle-ID change is a separate identity migration, not a display-name cleanup; never uninstall or reset the existing app to make installation pass.

The Watch shares the iPhone build/version because Apple requires companion bundle versions to match. Its bundle ID is `dev.leostera.axo.watch`; the companion iPhone is `dev.leostera.axo`.

## HTTPS relay

`AccountConnection` defaults to `RelayHTTPTransport` on watchOS and retains WebSockets elsewhere. The Watch uses protocol 2 over authenticated `POST /api/v1/account/client/http?clientId=…` requests. The ClientDO routes the same hello, Session, prompt, and record frames; no agent or new device registration runs on the Watch. Cursor acknowledgments retire mailbox frames, replayed pages are deduplicated, and connection IDs fence replaced requests. Queues are bounded and a 45-second lease releases abandoned clients. Every request rechecks the phone's shared sign-in.

```sh
pnpm --dir packages/axo-api-worker run test:core
(cd sites/axo.leostera.dev && npx cf build)
```

A small `Library/Application Support/watch-connection.json` report in the Watch app container contains only build, transport, connection state, and timestamps—never tokens, account IDs, Session names, transcripts, or arbitrary errors. `lastConnectedAt` records a completed account hello, not merely process launch. It can be retrieved with `devicectl device copy from` for physical-device verification.

## Verification

Automated tests cover authentication, account/host fencing, cached selection/title, suspend retention, stale voice requests/replies, audio message budgets, no speech, oversized input, and locked-phone identity/sign-out behavior. The opt-in speech fixture is described in [Parakeet verification](../AxoMobile/PARAKEET.md#verification). Device installation and launch are verified separately through `tools/apple/install_mobile.py` receipts; launch alone is not connectivity evidence.
