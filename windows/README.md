# Axo for Windows

Axo for Windows ships a native WPF desktop app, tray/status-bar companion, settings window and the Rust `axod` host daemon. It runs **bundled Pi (AxoPi)** out of the box and **Codex CLI** when installed, reusing `axo-protocol`, the folder-based Session SQLite catalog in `axo-store`, and `axo-agent`. The Windows `axo` CLI is not yet portable; the desktop app, web app, iPhone/iPad, account-wide MCP (`https://axo.leostera.dev/mcp`), installer helpers, and local named-pipe RPC cover day-to-day use.

## Set up

On Windows 11 x64, install:

```powershell
winget install --id Microsoft.PowerShell --exact
winget install --id Git.Git --exact
winget install --id Rustlang.Rustup --exact
winget install --id OpenJS.NodeJS.LTS --exact
winget install --id Microsoft.VisualStudio.2022.BuildTools --exact --override '--wait --quiet --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
git config --global core.longpaths true
```

Open a new **PowerShell 7** after installation. `node tools/rust/prepare.mjs` fetches and patches the pinned Cua checkout into `third_party/cua/checkout`.

The installer bundles Pi (AxoPi) so new Sessions run without a separate install; Pi keeps its own model/provider login in `%USERPROFILE%\.pi\agent`. Codex CLI is optional; install it (for example from the `openai/codex` project) and run `codex login`. Windows requires Codex 0.168 or newer. Pass a different executable with `--codex <path-to-codex.exe>`; credentials stay with Codex and Axo never copies them into its catalog. Claude Code and OpenCode are detected for status but Sessions for them are not supported by the Windows host yet.

## Build and test

From the repository root:

```powershell
./windows/build.ps1 -Test
```

This builds release `axod.exe` (and attempts the Unix-only `axo` CLI, whose Windows port is still pending) into `dist/Axo-Windows/` and runs the Windows Rust crate tests. CI and the published host ZIP build only the portable host runtime through `.github/scripts/package-target.ps1`:

```powershell
./.github/scripts/package-target.ps1 -Target x86_64-pc-windows-msvc -Test
```

The Windows build does not build Ghostty or Apple frameworks.

With `./windows/build.ps1 -Test -ForkCodex`, the local package also builds and bundles the workspace `crates/atxf` converter (`atxf.exe`) alongside `axod.exe` for the destination-only Pi-to-Codex fork test. The converter is admitted only when the configured Codex version matches; it never installs or replaces Codex.

The desktop app lives in `windows/Axo` (WPF, .NET 10). `windows/installer/build.ps1` publishes it self-contained, stages the pinned Pi runtime (`windows/tools/stage-pi.ps1`, Bun 1.4.5 + `@earendil-works/pi-coding-agent` 1.3.0), and builds the installer. The installer starts both `axod` and the tray app at logon; the tray app offers status, Open Axo, Settings, Pair this PC and Quit. The main window provides folder-based Sessions, chat, attachments, approvals, and ConPTY terminals; Settings has General, Harnesses (bundled Pi/Codex detection and default agent), Host, Appearance, Remote Access pairing, and About.

## Run the host

`axod.exe` keeps the catalog in `%LOCALAPPDATA%/Axo/server/axo.db` by default. It uses a local named pipe scoped to the current Windows SID (`\\.\pipe\Axo-<SID>`), with access restricted to that user and SYSTEM, and rejects remote pipe clients. Catalog directories use an inheritable user/SYSTEM-only ACL.

```powershell
./dist/Axo-Windows/axod.exe --server-dir C:/axo-test/server --pipe '\\.\pipe\Axo-test' --codex C:/tools/codex.exe --relay-url http://127.0.0.1:9
```

- `--server-dir` must be absolute; the default is `%LOCALAPPDATA%/Axo/server`.
- `--pipe` must be a local `\\.\pipe\...` name; pass `--pipe` and `--server-dir` to keep isolated test daemons separate from the normal catalog.
- `--relay-url` overrides `AXO_RELAY_URL`; remote relays must use TLS, and plain HTTP is accepted only for loopback relays.
- The Windows RPC method `axo.daemon.stop` shuts down the daemon and its agents.

## Sessions, agents and remote access

Sessions are folder-based and support bundled **Pi** and **Codex** (`axo.agents.list` reports Pi ready from `AxoPi`, Codex when its CLI is available, and OpenCode/Claude Code as detected but unsupported). Windows supports session create/list/rename/close/reopen, prompts, queued messages, interrupt-and-send, steering, attachments, transcript reads, approval responses, and nested ConPTY terminal layouts. Pi runs in its stdio RPC mode with the authoritative `pi/3` transcript stored under the server directory; Codex uses `codex app-server`. Closing the daemon stops its agent and terminal jobs; Session metadata and native conversation identities survive daemon restarts.

Codex defaults to workspace-write with approval requests routed to the user. The Windows daemon setting `codexFullAccess` selects `never` / `dangerFullAccess` on the next turn, including already-connected sessions. This permits commands with your Windows account's access; it does not require or request Administrator rights and never changes the global Codex configuration. Managed Codex requirements still apply.

The daemon links to the account's relay with the standard service at `https://axo.leostera.dev`. `axo.relay.link` redeems a one-time pairing code over the local pipe; enter the code in **Axo Settings → Remote Access** (or use the tray **Pair this PC…** item, the installer `--pair-code XXXX-YYYY`, or `axo-host.ps1 pair`). `axo.relay.status` reports connection state and `axo.relay.connect` requests an immediate reconnect. Windows host credentials are protected by per-user DPAPI in the daemon's private directory. No credential is saved in UI preferences or application files.

Codex's native rollout is converted with the shared ATXF converter into `pi/3` tool calls, tool results and exposed reasoning summaries. Pi writes its own `pi/3` transcript directly. Relay sync and transcript reads share the `pi/3` presentation; opaque encrypted reasoning is not presented as readable thinking. Native agent history is never rewritten, and the last materialized activity is retained if its source path is temporarily missing. The host reports `windows` and only capabilities recognised by the existing production service.

Remote clients can create/list/rename/close Sessions, send prompts (with steering, interrupt-and-send, follow-ups, attachments, model/reasoning selection), resolve supported permission requests by exact elicitation ID, stop a turn, and use nested terminal layouts. Follow-ups are stored in SQLite before acknowledgement, then sent when the turn finishes or after restart. An uncertain delivery is shown as unconfirmed and is never automatically replayed. `axo.relay.unlink` is not implemented on Windows yet; see [Windows parity](PARITY.md).

## Computer use and private input

Computer use is disabled by default. The stored choice (`computerUseEnabled`) lives in `windows-settings.json` in the daemon's private directory and applies to local calls and the paired account; `axo.windows.settings` reads it. Enable it in **Axo Settings → General → Agent permissions**; changing settings over the local pipe requires the adjacent `Axo.exe` desktop client shipped by the installer. Disabling it revokes subsequent calls immediately and cancels pending permission requests.

Windows computer use embeds the pinned Cua UI Automation / Win32 runtime in the Rust daemon. The allowlist is enforced inside the registry. `run_steps` supports up to 32 sequential operations with a shared deadline and per-operation gate; `run_script` remains unavailable on Windows. Every call rechecks desktop lock state and fails closed when locked, disconnected or unverifiable. Filled values are masked in later computer text reads, and screenshots are suppressed for that daemon lifetime after an input request because Windows does not yet have pixel-level secret redaction. This protects computer-tool results, not arbitrary shell commands allowed by full access.

`request_input` presents fields read from a retained UI Automation form. Answers are sealed to the host key (protected by DPAPI) and delivered through the account-authenticated relay from an existing client; local permission changes and local approval resolution require the bundled `Axo.exe` desktop client shipped by the installer. Axo checks the window, field identities and browser document origin again before filling through ValuePattern; it refuses forms that cannot be verified and uses no clipboard or keyboard fallback. The agent receives a receipt, not the entered values. Computer tools cannot act on Axo's own UI, use desktop-scope input, unlock the PC, dismiss UAC, or bypass Windows integrity boundaries.

The shared word-based action gate asks about flagged actions and honors `confirm: true`; Windows has no local risk-inference judge, so flagged actions require the person's answer. A question expires, cancels when its call disconnects, and cannot authorize a different or later call. Local permission changes and local approval resolution require the adjacent `Axo.exe` desktop client shipped by the installer; remote answers go through the account relay. An agent never approves itself. The peer check is not isolation from arbitrary code running as the same Windows user, which can already modify the user's application files.

## Install and update

The Windows installer is `axo-setup-<version>-<sha12>-x86_64-pc-windows-gnu.exe`.
It is a one-click per-user installer and never requires Administrator: it installs the desktop app
`Axo.exe` (self-contained .NET WPF), `axod.exe`, bundled Pi under `AxoPi/`, `axo-host.ps1`,
`Axo.ico`, `README.md` and `licenses/` under `%LOCALAPPDATA%\Programs\Axo`. It registers the
per-user scheduled task `Axo Host` to start `axod.exe` at logon and `Axo Host Tray` to start the
tray app at logon, adds the `Axo` Start menu shortcut and an Add/Remove Programs entry. The daemon
task runs hidden through a per-process PowerShell wrapper (no machine-wide execution-policy or
trust changes) and restarts on failure. The standard per-user server directory is
`%LOCALAPPDATA%\Axo\server` and the pipe is `\\.\pipe\Axo-<SID>`. Data, preferences,
conversations, Pi configuration/credentials and host credentials are never deleted by install,
upgrade or uninstall.

Interactive installs run the setup exe normally. Unattended and scripting use:

```powershell
# Install silently (per-user, no UAC). /quiet is an alias for /VERYSILENT /SUPPRESSMSGBOXES /NORESTART.
.\axo-setup-0.133-<sha12>-x86_64-pc-windows-gnu.exe /quiet

# Link this PC immediately with a one-time code from a signed-in Axo client.
.\axo-setup-0.133-<sha12>-x86_64-pc-windows-gnu.exe /quiet --pair-code ABCD-EFGH

# Interactive --pair asks for the XXXX-YYYY code in the wizard. Pair later in Axo Settings ->
# Remote Access (or the tray Pair this PC... item), or:
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Programs\Axo\axo-host.ps1" pair

# Uninstall silently (the interactive /uninstall opens the standard uninstaller UI).
.\axo-setup-0.133-<sha12>-x86_64-pc-windows-gnu.exe /uninstall /quiet
```

`/DIR=<path>`, `/LOG=<path>`, `/TASKNAME=<name>`, `/SERVERDIR=<absolute path>`, `/PIPE=<pipe>`,
`/CODEX=<path>` and `/RELAYURL=<url>` are available for development and isolated test installs.
Installing over an existing install stops only the daemon and tray app launched from the target
install directory (matched by executable path), replaces the files, re-registers both tasks,
starts the new daemon and tray app, and preserves the server directory, preferences and pairing.
The uninstaller stops the owned daemon/tray app and tasks, removes the Start menu shortcut, files,
install profile, registry configuration and Add/Remove Programs entry, and leaves the server
directory and `%LOCALAPPDATA%\Axo` preferences intact. `axo-host.ps1` also exposes `run`,
`register`, `start`, `stop`, `pair`, `status` and `uninstall` for operators.

### Build the installer

Inno Setup 6.3 or newer, the .NET 10 SDK, Rust/Cargo, and Bun 1.4.5 (for staging the pinned Pi runtime) are required. Build it on Windows with:

```powershell
# From a prebuilt host payload directory containing axod.exe, README.md and licenses/:
./windows/installer/build.ps1 -PayloadDir <dir> -Version 0.133 -Commit <full-sha> -Bun <bun.exe>
# Or pass -PiBundle <staged AxoPi dir> and -DesktopDir <published WPF dir> to reuse builds.
```

`windows/build.ps1 -Installer` remains available for full native host builds. The installer build
publishes `windows/Axo/Axo.csproj` self-contained for win-x64 into the staging payload and stages
`AxoPi/` with `windows/tools/stage-pi.ps1` when `-Bun` is given (or uses `-DesktopDir`/`-PiBundle`
when supplied).

`build.ps1` finds `ISCC.exe` on `PATH`, under `%LOCALAPPDATA%\Programs\Inno Setup 6`, or under
Program Files; pass `-InnoCompiler <path>` to override. `-ArtifactTarget` defaults to
`x86_64-pc-windows-gnu` (the public host target) and may be set to `x86_64-pc-windows-msvc`. The
output is `windows/installer/dist/axo-setup-<version>-<sha12>-<artifact-target>.exe`. On a Windows
machine with no existing Axo Host installer entry, `windows/installer/smoke.ps1 -Installer <exe>`
runs an isolated install/reinstall/uninstall cycle with unique task, pipe and directories and
refuses to overwrite an existing install. The public exe is
a small Rust launcher with the Inno setup appended as a payload (`AXOSETU1` footer), so it can
accept `/quiet` and `/uninstall` on the same artifact as standard Inno flags. Inno Setup has no
native `/quiet` or `/uninstall` switch and cannot re-exec itself before installation starts.

Trade-offs: Inno Setup gives the standard per-user Windows installer, Add/Remove Programs entry,
uninstaller and `/VERYSILENT` behavior used by Cinex without an MSI toolchain or custom action
framework. A scheduled task (rather than Cinex's `HKCU\...\Run`) keeps the headless `axod.exe`
console hidden and restarts it on failure. The build is unsigned by default; `build.ps1 -SignTool
<signtool command>` configures Inno Setup's `SignTool=axo` and signs the inner setup/uninstaller,
and `-SignOuter <command using $f>` signs the final public launcher after the payload is appended
(the launcher still finds its footer before an Authenticode signature). Obtaining or using a
certificate and changing trust settings remain a separate human approval gate.

### Host download artifact

The public host download for Windows x64 is a ZIP named
`axo-<version>-<sha12>-x86_64-pc-windows-gnu.zip` containing `axod.exe`, `README.md`, and
`licenses/` (a full `windows/build.ps1` output also has `build-manifest.json`, which the
publisher accepts). It is listed by `https://axo.leostera.dev/download` and
`https://axo.leostera.dev/api/downloads` with its size and SHA-256 (and `/cdn/SHA256SUMS.txt`
lists every advertised artifact), and is published into the same
`latest.json` release as the Mac and Linux artifacts with `tools/release/publish_host.sh
--target x86_64-pc-windows-gnu --file <zip> --commit <full-sha>`.

The per-user installer is built as
`axo-setup-<version>-<sha12>-x86_64-pc-windows-gnu.exe` (see above). `latest.json` supports an
optional `installers.x86_64-pc-windows-gnu.exe` entry with `{filename, sha256, size}` alongside the
signed macOS `pkg`/`dmg` entries; `/api/downloads`, `/cdn/SHA256SUMS.txt` and `/download` advertise
it only when present. Publish a signed installer after the ZIP release creates `latest.json` with
`tools/release/publish_installers.sh --commit <sha> --target x86_64-pc-windows-gnu --exe <exe>`.
The publisher refuses unsigned artifacts: configure the approved signer certificate SHA-256
thumbprint in `config.json` as `windows.authenticode_sha256`, and its verifier requires a valid
Authenticode signature, that signer identity, a timestamp, the `AXOSETU1` launcher payload and PE
headers (`osslsigncode` on macOS/Linux or `Get-AuthenticodeSignature` on Windows). Unsigned local
installers are never advertised publicly.

`axod.exe` is a genuine Windows PE32+ Rust host daemon (named-pipe transport, Codex app-server
adapter, computer use). Cross-building `axod.exe` from macOS uses the stable Rust toolchain's
`x86_64-pc-windows-gnu` target and mingw-w64
(`CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc`); the native Windows
`./windows/build.ps1` remains the native build and currently also attempts `axo-cli`, which needs
the Windows CLI port described above. CI's GitHub Release artifact uses the native
`x86_64-pc-windows-msvc` target. The Windows `axo.exe` CLI is not yet portable in this release:
`axo-cli` still links Unix PTY/attach code and `axo-client` uses Unix sockets, so published
downloads ship only the portable `axod.exe` host runtime.

## Scope and limits

Implemented: WPF desktop app with tray/status companion, Start menu shortcut, logon autostart, Settings (General, Harnesses, Host, Appearance, Remote Access pairing, About), bundled Pi Sessions, Codex Sessions when installed, folder-based Sessions, names/archiving, streamed output, interrupts, approvals/questions, attachments, model/reasoning selection, follow-ups, catalog persistence, agent reconnection, ConPTY terminals, nested layouts, relay/account linking, and gated computer use with UI Automation private input.

Not included: Claude Code/OpenCode Sessions (detected but unsupported), raw computer scripts, local inference, voice, full Ghostty terminal features, automatic updates, Authenticode signing, Windows CLI port, or local unlink/peer UI. Tool history is reconstructed from native agent history on reconnect. In-flight output not yet recorded by the agent cannot be recovered after a crash. Terminal replay is bounded and the native terminal is basic. Mac, physical IME and real-device relay interoperability need their own validation lanes. This is a development preview, not full Mac parity.
