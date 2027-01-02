# Linux host (initial bring-up)

The shared Rust daemon stays in `crates/`; Linux distribution, service and desktop integration live here. This is an initial x86-64 GNU/Linux build, not a Linux desktop-app release.

## Build

Requirements: Linux 5.11 or newer with `/proc` and devpts, Rust/Cargo, Node.js/pnpm, Zig `0.16.0`, a C/C++ compiler, OpenSSL development headers and pkg-config. Computer use also needs X11, Xi, Xtst and xkbcommon runtime/development libraries (Ubuntu: `libx11-dev libxi-dev libxtst-dev libxkbcommon-dev`). No display server is required for terminal-only daemon operation.

```sh
./linux/build_runtime.sh
```

- Daemon: `target/release/axod`
- Runtime archive: `dist/axo-linux.tar.gz`

The archive contains the `axo` CLI, `axod`, `axo-askpass` for sudo input, and the compiled Pi extension under `AxoPi/`. Keep that layout when extracting it. Keep the executables beside one another: the daemon discovers its helpers relative to its own executable.

### Headless archive contract

```sh
./linux/check.sh
```

This uses private HOME/XDG directories, sockets and an owned Pi fixture. It checks
CLI-to-daemon health, unlinked status, non-overwriting/idempotent `axo cli install`,
and catalog/host-identity/settings preservation after a graceful stop and restart
from a relocated candidate directory. It neither registers a service nor touches
the installed runtime. Relocation of the same build is not cross-version migration,
signed-update or rollback acceptance. No native terminal or display server is needed.

`node specs/check-spock.mjs specs/recovery/` checks the shared restart/pinned-process
admission models with the pinned Spock checker on Linux or Mac. It requires
exhaustive exploration of the bounded models, not just passing sampled walks,
and has unsafe-model negative controls. This is not an exactly-once delivery
claim across process or network crashes.

After extraction, `./axo --socket /absolute/path/to/axod.sock daemon status` checks
a running host. `./axo cli install` adds a non-overwriting link in `~/.local/bin`;
it does not install/update a daemon service. An existing different command/link
is refused. A supported Linux service installer and authenticated update/rollback
flow remain separate work; do not treat CLI link installation as an updater.

### Linux packages and one-line installer

`linux/packaging/` builds `.deb` (Debian/Ubuntu) and `.rpm` (Fedora/RHEL) from
the same runtime archive, plus the self-contained `install.sh` one-line installer
with `--pair CODE`, `--unpair`, `--uninstall`, `--version`, per-user or
`--system` installs, SHA-256/size verification against `latest.json`, and a
systemd **user** unit. Packages have no maintainer scripts, root daemon,
automatic activation, user-state cleanup, repository or signing keys. Stop an
existing daemon before updating a package; manual user units and `~/.local/bin`
overrides are retained. The installer manages and migrates its own per-user
files and unit; `~/.axo` state and pairings are preserved.

```sh
./linux/build_runtime.sh
python3 linux/packaging/build_packages.py --source . --runtime dist/axo-linux.tar.gz \
  --cli target/release/axo --output /absolute/path/to/artifacts --format all
```

Local development must add `--candidate`; filenames and JSON provenance remain
explicitly non-release-eligible. Release mode requires clean primary main matching
freshly fetched origin/main, the transcript-retention/reopen ancestors and automatic
transcript eviction disabled. See [linux/packaging/README.md](packaging/README.md)
for layouts, trade-offs, tests, signing/repository hooks and the coordinator's CI/site
wiring. The previous `.deb`-only candidate path (`linux/build_deb.py`) remains in place
for existing CI compatibility.

```sh
python3 -m unittest linux/build_deb_test.py
python3 linux/packaging/check.sh
python3 linux/deb_smoke.py /absolute/path/to/installer.deb \
  --old-runtime /absolute/path/to/prior/runtime \
  --pi-fixture crates/axod/testdata/pi-fixture.sh --output /tmp/axo-deb-smoke.json
```

Debian smoke requires `fakeroot`, `dpkg`, `dpkg-deb` and Python, and only changes a
temporary package database/sysroot. It executes the installed native binaries on the
host ABI with private HOME/state, tests reinstall and upgrade from the older real
runtime, and preserves Session/pane IDs, identity, settings and a user-state sentinel.
See [RFD0090](../docs/rfds/RFD0090-linux-native-debian-installer.md) and
[RFD0107](../docs/rfds/RFD0107-linux-host-packages-and-installer.md).

### Local inference note

Local `axod-infer` / `llama.cpp` helpers were retired from the default Linux runtime; `./linux/build_runtime.sh` builds the headless `axod`, `axo`, `axo-askpass`, and `AxoPi/` bundle.

## Isolated bring-up

Do not point an experimental build at a real Axo state directory. To start without production relay access:

```sh
run=$(mktemp -d)
target/release/axod \
  --server-dir "$run/server" \
  --socket "$run/axod.sock" \
  --relay-url http://127.0.0.1:9
```

For a self-contained smoke test with a sleeping Pi fixture and no real account or user state:

```sh
python3 linux/smoke.py target/release/axod
# After extracting the runtime archive:
python3 linux/smoke.py --bundled-resources /path/to/extracted/axod
```

This checks health RPC, Session creation, refusal of terminal input from the outside driver, PTY input/output from an owned Session process, Session close, and clean SIGTERM shutdown. It uses the production caller-ancestry guard, not a test authorization override. It does not validate a real Pi model turn or account linking.

Logs go into the specified server directory. The daemon defaults to private file-based host credentials on Linux; it does not use or emulate Apple's Keychain.

## Computer use

The daemon embeds the pinned Cua Linux runtime and exposes Axo's allowlisted computer tools plus Linux secure-input target discovery. The allowlist is enforced inside the registry, including nested scripts/batches. Every dispatch rechecks desktop lock state; a missing, inactive, ambiguous or unverifiable logind graphical session fails closed. This does not grant a same-UID client permission to answer an Axo confirmation.

Start from the graphical user's session or its systemd user manager so the daemon inherits `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `DISPLAY`/`XAUTHORITY` and/or `WAYLAND_DISPLAY`. For native Wayland, explicitly set `CUA_DRIVER_RS_ENABLE_WAYLAND=1` in that daemon's environment. A reachable XWayland display does not prove native Wayland capture/input support. The adapter never starts a nested compositor or installs a GNOME extension implicitly.

**GNOME 50 limitation:** the pinned WinRects helper is deliberately disabled because of session-ending native crashes. Do not bypass that guard or enable an older helper on GNOME 50. An active helper on an unsupported/unverifiable GNOME version is refused before desktop dispatch. Without it, Cua can return an AT-SPI tree with a typed `screenshot_error`; per-window capture and verified focus-bound input remain unavailable. Compositor-specific behavior beyond the tested X11 path needs separate acceptance. Linux capture/input may require portal consent. The `screenRecording` status field is an observed capture capability on Linux, not an Apple TCC grant.

**Sudo input:** Linux `request_input` runs an explicitly approved noninteractive command with `args: { target: { kind: "sudo", argv: ["/absolute/program", ...] } }`. The calling Session selects the directory. The person first approves the exact command and, if sudo asks, enters one password on their own device. `axo-askpass` hands it to sudo’s private pipe, never a terminal or tool result. Only an exit receipt returns; command stdout/stderr are discarded. Cancellation after authorization cannot roll back a command—never retry an uncertain invocation automatically. Sudo policy is unchanged; this does not enable passwordless sudo. See [RFD0059](../docs/rfds/RFD0059-linux-sudo-input.md).

**GUI input (in progress):** native Linux form binding is being implemented through exact AT-SPI objects, numeric password roles, process/window/document checks and direct accessibility edits. The isolated GTK fixture exercises real email/password delivery, submit and stale-field refusal. Browser acceptance is not complete: the Firefox fixture currently rejects edits that it cannot confirm. Do not substitute keyboard/clipboard typing or claim all browsers work. The conservative privacy path withholds screenshots after GUI input and persists salted substring fingerprints before any fill, so restart cannot discard protection. See [RFD0080](../docs/rfds/RFD0080-linux-gui-input.md). Existing terminal prompts remain unsupported.

Use `computer({tool:"input_targets",args:{pid}})` to discover an application\'s 64-bit AT-SPI window handles, then `input_targets` with `{pid,window_id}` to inspect its executable, title, document origin, field labels, secure roles and buttons. Discovery is read-only, available in nested scripts, and does not collect or return field values. `binding_available` describes the inspected fields, not a promise that the application will accept a write; each requested fill must still confirm delivery. Unsupported bindings return errors before any person-input request. Compositor IDs are not interchangeable with these handles, and discovery IDs can become stale. Standard observation is promptless; permission modes requiring scoped observation grants fail closed until exact AT-SPI grant scopes are implemented.

For an isolated desktop acceptance test, install Xvfb, Openbox, xauth, D-Bus, system Python GI and GTK 4 introspection data (`xvfb openbox xauth dbus-x11 python3-gi gir1.2-gtk-4.0` on Ubuntu). Then:

```sh
cargo test -p axo-computer --no-run --test linux_desktop_smoke
```

Pass the same CUDA repository options if testing a CUDA build. The launcher owns a private X11/D-Bus session and harmless GTK window; it never unlocks or reads the real desktop. It checks enumeration, accessibility, screenshot capture, edit/readback, a button action, stale-token rejection and lock changes during a script. Its test-only guard models that owned virtual session, not the host's logind session. This is **X11 evidence, not GNOME Wayland parity**. A separate ignored test verifies the actual locked-session refusal without capturing user content.

`linux/check.sh` builds the runtime archive and checks the focused shared Rust, packager, and Spock suites, including computer-use gates. The serialized relay conformance suite has a separate 300-second budget because it includes a real heartbeat interval; the other shared suites retain their 120-second budget. It does not run interactive desktop/model acceptance or restart/install the paired daemon.

## Blocked-input hardening gate

`scenarios::prompts::a_pane_that_takes_no_input_holds_up_only_its_own_writers`
now passes on this branch, together with `stopping_axod_ends_a_blocked_input_writer`.
Both run in owned subprocesses with 25-second parent watchdogs: a stranded Tokio
blocking-pool thread becomes a named test failure rather than hanging the suite.
The parent kills/reaps only its own worker; each fixture owns its database,
directory and PTYs. This fix has **not** replaced/restarted the installed runtime.
Run the focused prompt stall test with:

```sh
cargo test -p axo-server scenarios::prompts::a_pane_that_takes_no_input_holds_up_only_its_own_writers -- --exact --nocapture
```

Investigation on starbase2 found a blocking 48,000-byte master write returning
15,872 bytes as the fixture pane closed, then blocking again on the remaining
32,128 bytes. The per-pane Condvar deadline works for a waiting writer; it cannot
interrupt the active libc write. An async timeout likewise cannot stop that
blocking task, so runtime destruction can hang after the scenario panics.

A zero-time `poll` hangup check before each write was tried and **discarded**:
it passed one complete server/PTY run but still timed out in one of ten isolated
reruns. A separate raw-writer probe could remain in its first write after child
exit. Polling before a blocking syscall does not establish a cancellation contract.
Input flushing likewise did not release a first blocked write in an owned probe.

The Linux pane owner now stops its child, stops the output pump and retires the
**exited** terminal using `TIOCSETD(N_NULL)`, off the async thread. This irreversible
kernel error-handling line discipline wakes existing I/O and refuses subsequent
reads/writes, including through retained attachment copies. The helper verifies
child exit and refuses a live/unconfirmed child. It never runs on widget detach,
selection change, resize or live input. The worker owns the pane/descriptors until
retirement completes, with correlated failure logs and no unsafe fallback.

Linux can report `EAGAIN` on a blocking master while its line discipline changes.
The writer now returns that error rather than polling a retired terminal for
`POLLOUT`. Readiness waiting remains supported for already-nonblocking descriptors;
production never sets shared master `O_NONBLOCK`. CLOEXEC/ownership, v2/v3 framing,
normal live input and Mac's existing runtime path are unchanged. This does **not**
make an active write to a live, non-reading child deadline-bound; the fix is for
pane/daemon teardown, not arbitrary request cancellation or automatic write retry.

On starbase2/Linux 7.0, all 90 server and 54 PTY cases pass in ten complete repeated
runs, with no skipped regression. Tests cover daemon shutdown, another pane staying
responsive, live-retirement refusal, retained master copies/late writes and unchanged
status/CLOEXEC flags. Native Mac tests and a broader Linux kernel/distribution matrix
have not been rerun. All eight focused suites (server, PTY, IPC, protocol,
client, CLI unit/e2e and desktop units) pass, as do all five isolated GTK drivers.
Those drivers validate real Ghostty rendering/detach behavior under Xvfb and a
simulated tray host, not native GNOME/Wayland or hardware-panel acceptance.
No installed daemon or real Session was used as a fixture.

## Boundaries

- PTY creation uses Linux grantpt/unlockpt/ptsname_r. Child descriptor inheritance uses `close_range(CLOSE_RANGE_CLOEXEC)` and fails closed if unsupported.
- Process identities include the kernel's start time; a matching PID alone is not sufficient for cleanup after daemon restarts.
- Computer use is compositor-dependent as described above. GNOME 50 window capture/focus-bound input and Linux secure form input are not implemented/validated parity.
- Privileged local IPC calls still fail closed outside macOS. A Linux tray must not bypass those checks or treat a matching Unix UID as equivalent to an Apple code signature. Linux client authorization needs a separate design before enabling question answers or other privileged app actions.
- Apple model metadata is omitted. Pairing, registration and daemon status identify Linux explicitly on the wire; some account clients may still present a macOS label. General Linux model/OS identification, browser launching, XDG model/cache paths, persistent systemd user-service installation, and Linux CI remain follow-up work.
Linux hosts run the headless `axod` daemon and `axo` CLI (plus `axo-askpass` and `AxoPi/`); the GTK desktop prototype has been removed.


## Host download artifact

For a published host download, build the runtime from the release commit and pass a target-qualified output path:

```sh
./linux/build_runtime.sh dist/axo-<version>-<sha12>-x86_64-unknown-linux-gnu.tar.gz
```

The archive contains `axo`, `axod`, `axo-askpass`, and `AxoPi/`. Verify the published size and SHA-256 from `https://axo.leostera.dev/api/downloads` (or `/cdn/latest.json`), or check the archive against `https://axo.leostera.dev/cdn/SHA256SUMS.txt`, then extract and keep the files beside each other. Add it to an existing release with `tools/release/publish_host.sh --commit <full-sha> --target x86_64-unknown-linux-gnu --file <archive>`; the publisher preserves the Mac entry and uploads the immutable archive before updating `latest.json`. The `/download` page and `/api/downloads` expose Linux alongside macOS and Windows.
