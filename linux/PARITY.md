# Linux parity worklist

Linux ships as a headless host (`axod`, `axo`, `axo-askpass`, `AxoPi/`) and a manual systemd user `.deb`; there is no native Linux desktop UI. Clients reach a Linux host through the CLI, web, iPhone/iPad, or account-wide MCP at `https://axo.leostera.dev/mcp`. See [linux/README.md](README.md) for build, packaging, computer-use and host-download contracts.

## Implemented

- [x] Shared Rust daemon, SQLite catalog, agent adapters, relay host and local IPC (`crates/`).
- [x] Headless runtime archive and smoke/runtime contracts (`linux/build_runtime.sh`, `linux/smoke.py`, `linux/runtime_test.py`).
- [x] Native Debian/Ubuntu user-unit package with source/binary provenance and install/upgrade smoke (`linux/build_deb.py`, `linux/deb_smoke.py`).
- [x] Non-overwriting `axo cli install` and headless daemon status checks.
- [x] Pinned Cua computer use for X11/AT-SPI with logind lock checks, GNOME 50 helper refusal, and explicit native-Wayland opt-in.
- [x] Sudo input through `axo-askpass` and sealed, receipt-only `request_input` (`RFD0059`).
- [x] Blocked-input pane/daemon teardown on Linux using `TIOCSETD(N_NULL)` after confirmed child exit.

## Remaining work

- [ ] Linux GUI secure form binding acceptance (in progress; `RFD0080`) beyond the isolated AT-SPI/GTK computer-use test fixture, including browser coverage.
- [ ] Native Wayland/GPU/scaling/keyboard/IME/clipboard/accessibility acceptance; X11 fixture results are not desktop parity.
- [ ] Real GNOME/Wayland capture and focus-bound input without the disabled GNOME 50 WinRects helper.
- [ ] Broader supported kernel/distribution matrix and full cold-restart/process-failure matrix.
- [ ] Consented in-place update/rollback workflow for installed runtimes; `.deb` installation remains manual.
- [ ] Linux-native acceptance lanes beyond the current CI Rust/JS/Spock gates and packaging tests.

## Acceptance gates

- [ ] Native macOS regression/behavior comparison for changed shared contracts.
- [ ] Isolated Xvfb/D-Bus tests and real-hardware desktop acceptance kept separate; never count software X11 rendering as physical desktop acceptance.
- [ ] Preserve host identity, Sessions, panes and user settings across approved runtime updates.

## Deliberate blockers

Local signed-app authority is macOS-only, so privileged local IPC stays fail-closed on Linux; person answers arrive through the authenticated relay. GNOME 50 capture/focus/input guards stay enabled; missing safe upstream support is a blocker, not permission to bypass. Authentication secrets, real transcripts/screenshots, private logs and backups do not belong in commits. Use private HOME/Xvfb/D-Bus/sockets/fixture daemons for tests.
