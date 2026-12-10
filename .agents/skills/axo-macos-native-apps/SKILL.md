---
name: axo-macos-native-apps
description: Design, implement, or review Axo's native macOS scenes, windows, sidebar/detail UI, commands, settings, AppKit boundaries, and build/validation workflows.
---

# Axo native macOS app

Resolve paths from the Axo root (`../../..`). Deliver with [packaging](../axo-macos-packaging/SKILL.md): once a change is committed and validated, publish it and deploy it without waiting to be asked, whenever packaging's "Always publish and deploy safe changes" conditions hold. Architecture rationale and the latest audit are in `docs/axo-app-architecture-audit.md`.

## Ownership

- **Axod owns processes; Pi owns transcripts; the person's terminal renders.** Axod (`crates/axod`, `crates/axo-server`) owns PTYs, Sessions (each in its own folder, RFD0038), layouts and Pi lifecycle. People work in their own terminal with `axo`, `axo attach` and `axo resume` (RFD0097, RFD0098). Axo.app is a menu bar companion (RFD0099): approvals, setup and permissions, settings, Remote Access pairing, updates, and finding or starting Sessions. It draws no terminal and never spawns, adopts or signals Session processes; it opens Ghostty running the bundled `axo` (`TerminalLauncher`).
- `SessionID`/`ShellID` (`apple/AxoProtocol/Sources/AxoProtocol/Identifiers.swift`) are the only identities. After an `await`, revalidate by looking the ID up again.
- Closing windows or the app never stops daemon work.

## Source layout (`apple/AxoMac/Sources/AxoMac`)

| Folder | Contents |
| --- | --- |
| `App/` | `AxoApp<Launch>` (scenes, menus), `AxoAppEnvironment` + `AxoLaunchMode`, `AxoCompanion` (app-lifetime coordination: catalog sync, Remote Access, Spotlight), `QuickOpen` (the Spotlight-like Sessions panel: ⌥Space, Dock click, menu), `SpotlightSessions`, `TerminalLauncher`, `QuestionsPanel`, setup, updates, the floating Axo, `ObservationLoop`, `AxoPreferenceKey`, pairing/URL routing, sleep prevention. |
| `Sessions/` | `SessionsModel` (the catalog, most recent first; starting and opening Sessions in the terminal), `SessionCatalog` (open Sessions, sorted and unique by ID), `ElicitationsModel`, `AxodClient` protocol and socket implementation, `TerminalCatalogSync` (event subscription). |
| `Settings/` | Settings views, `RemoteAccessModel` (fed by `relay.status` events) and `DaemonCommandSettingSection`. Settings talk to Axod only through `AxodSettingsClient`. |

The `AxoMac` library has no `@main`; the shipped app's entry is `Sources/AxoMacMain` (`ProductionLaunch`).

`apple/AxoProtocol` holds the wire models (typed: `PaneRole`, `PaneAvailability`), events, layouts, `AxodMethodName` (the only place a method name is spelled) and the protocol version, with no I/O; `apple/AxoClient` holds the client for hosts: a pluggable `AxoTransport` (`UnixSocketTransport` to the local axod; a relay WebSocket next), `JSONRPCConnection` (one persistent connection, many calls in flight; a timeout retires the connection, so a wedged one is replaced without failing calls still on it), `AxodConnection` (axod's typed API; its methods are one table, `AxodMethods`, pairing each name with its params and result types; the app's `AxodClient` protocol is a conformance of it), and `TerminalAttachment`. Probes that must test a fresh connection (health) use `AxodConnection.withFreshConnection`; `apple/AxoDaemonManager` holds `DaemonController` (LaunchAgent registration and health); `apple/AxoSearch` holds client-side ranking (`SearchIndex` over `SearchDocument`s, on FuzzyMatch's Smith-Waterman mode), shared with iOS.

Remote Swift packages are listed once in `apple/Package.swift` and pinned in `apple/Package.resolved` (the only manifest `swift_deps` reads); add a dependency there, `swift package resolve` in `apple/`, then depend on it from the using target's `BUILD.bazel`. There are no per-package manifests: Bazel is the only build.

## State and data flow

- Models are `@Observable` and `@MainActor`. Assign observed properties only when the value changes (`SessionsModel.assign`): Observation notifies on every write. Mark internal bookkeeping `@ObservationIgnored`.
- `TerminalCatalogSync` keeps the catalog current through one `axo.session.subscribe` subscription with `includeTerminalOutput: false`. It subscribes before listing, publishes `catalogConnection = .live` once Axod has finished starting, applies events through `SessionsModel.apply(_:)` (and `relay.status` to `RemoteAccessModel`), and on lag, reconnect or failure resubscribes and calls `resynchronize()`. After `unreachableThreshold` failures it asks `DaemonController.checkHealth()` once per outage. Never add periodic polling.
- `AxoCompanion` is created once in `AxoApp.init` and owns catalog sync, Remote Access, Quick Open's hot key and Spotlight indexing via `ObservationLoop`. Views render state and forward intent; do not start lifecycle loops in view `.task`s.
- Focus events never move anything in the app: a terminal follows only its own import (RFD0098).
- Spotlight holds names and folders only, never transcript content; acting on a result re-reads the catalog first.
- `DaemonController` never restarts axod on a slow health check (it may be recovering Sessions); only a build mismatch or the explicit, confirmed **Restart axod** action restarts the LaunchAgent.
- Preference keys live only in `AxoPreferenceKey` (app) and `DaemonPreferenceKey` (daemon registration); `PreferenceKeyTests` keeps them disjoint.

## Validation

| Target | Scope |
| --- | --- |
| `bazel test //apple/AxoMac:AxoMacTests` | Unit tests: catalog, Sessions model, Quick Open, approvals, setup, updates, settings. |
| `bazel test //apple/AxoMac:package_test` | The signed bundle: versions, helpers, signatures, terminfo, no inference helpers. |
| `bazel test //apple/AxoProtocol:AxoProtocolTests //apple/AxoClient:AxoClientTests //apple/AxoClient:AxoClientDaemonInteropTests //apple/AxoDaemonManager:AxoDaemonManagerTests //apple/AxoSearch:AxoSearchTests` | Wire models and event decoding, connection guarantees, live-daemon decoding, registration decisions, ranking. |

- Test fixtures must not depend on ambient Pi configuration, the user's login shell or the user's database: use `//crates/axo-server:pi_extension_fixture` and `//crates/axod:testdata/pi-fixture.sh`, and a private `HOME`.
- A daemon fixture is ready when its socket accepts a `connect()`, not when the socket file exists (the file appears at `bind()`, before `listen()`). Give every fixture its own directory; never derive one from a timestamp alone.
- Component tests do not prove real AppKit, IME, VoiceOver or physical-device behavior. Match claims to the lane that ran.
- Keep Axo's own code free of compiler warnings (`bazel build //apple/...`); remaining warnings come from external dependencies.
