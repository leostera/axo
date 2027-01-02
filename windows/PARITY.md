# Windows parity worklist

Windows is an additional Axo host with a WPF desktop app, tray companion, bundled Pi and optional Codex CLI, not a replacement for macOS or Linux. Existing platform functionality, public contracts, data, security boundaries and release paths must remain supported. A Windows-only test pass is not a cross-platform release gate. There is no portable Windows `axo` CLI yet.

Compare against the macOS implementation in main. The scope includes the daemon, agent adapters, host capabilities and interoperability with existing iPhone/iPad/Watch/web clients. Keep the [Linux worklist](../linux/PARITY.md) independent.

- **Present:** an implementation exists; not a claim of complete platform or hardware acceptance.
- **Partial:** a useful subset exists; the remaining difference is named.
- **Missing:** no equivalent is exposed by the Windows implementation.
- **Unverified:** needs its own acceptance lane; do not label it supported or missing by guesswork.
- **P0:** preservation/security/shared-contract gate. **P1:** core product parity.
  **P2:** completeness and operating experience.

Historical RFDs can describe proposals rather than shipped features. Do not revive Workspaces, device enrollment or QR-bootstrap flows that current main has retired. Account access follows [RFD0079](../docs/rfds/RFD0079-account-based-client-access.md).

## Non-regression gates — P0

- [ ] Make macOS, Linux and Windows builds and shared Rust tests required for changes to shared crates, schemas, build configuration and dependency locks. Keep native desktop lanes separate from headless unit tests.
- [ ] Run the native Mac application/terminal tests and Linux headless/computer smoke lanes before integration. Retain Mac signing, deployment target, Ghostty and Cua dependencies; retain Linux X11/AT-SPI, Wayland/logind checks and sudo-input boundaries.
- [ ] Cover every host kind in shared serialization/schema tests. Adding `windows` must retain both `macos` and `linux`, including older clients' safe handling of unsupported capabilities.
- [ ] Run shared catalog/migration, immutable agent/conversation identity, prompt-delivery, cancellation, relay and credential-lifecycle contracts on every supported OS. Use adapters for process, terminal, credential and desktop differences rather than downgrading shared behavior.
- [ ] Treat each OS's application/agent/person distinction as a security contract, not a transport implementation detail. Unsupported operations must fail closed and must not be advertised.

## Feature inventory

### Sessions and agents

Windows reference: [backend](../crates/axo-server/src/windows.rs),
[agents](../crates/axo-server/src/windows/agents.rs),
[Codex controls](../crates/axo-server/src/windows/controls.rs),
[Pi sessions](../crates/axo-server/src/windows/pi.rs),
[conversation storage](../crates/axo-store/src/coding.rs).

| ID | macOS capability | Windows | Remaining work | Priority |
| --- | --- | --- | --- | --- |
| S01 | Pi, Codex, Claude Code and OpenCode adapters | Partial: bundled Pi over stdio RPC and Codex (0.168+); Claude Code and OpenCode are detected but refused | Port the Claude Code and OpenCode adapters with their actual capabilities, transports, lifecycle and caller identity. Never silently substitute Codex. | P1 |
| S02 | Shared Session actors, agent interface and AXP operations | Partial: separate stdio/JSON-RPC backend with named-pipe polling | Bring Windows onto the common Session/agent contracts through Windows process/PTY/IPC adapters; eliminate semantic drift without replacing Unix implementations. | P0 |
| S03 | Folder-based create, name, rename, archive and restore | Present, with API differences | Conform catalog/reopen/result semantics to the shared contract; Windows polling methods are not a drop-in AXP stream. | P1 |
| S04 | Agent TUI inside the terminal workbench | Missing: the desktop app renders chat; it is not an agent TUI | Decide whether a native agent pane is needed; do not claim client rendering is a local TUI. | P2 |
| S05 | Model/reasoning selection, steering, follow-up queue, interrupt and stop | Present for Codex. Partial for Pi: steer, follow-up and interrupt are implemented; the model list is empty, a saved model/effort is not applied, and the queue cannot be listed or cancelled | Apply Pi model/effort and expose its queue. Publish effective model/effort on Session listings and updates consistently with shared contract. | P1 |
| S06 | Agent runtime command/slash-command discovery | Missing equivalent catalog | Expose supported commands; an empty placeholder is not command parity. | P1 |
| S07 | Durable conversation identity and reconnect | Present for Codex; Pi reopens the same transcript file, with limited recovery coverage | Retain the same conversation on every adapter's recovery path; expand failure/recovery coverage. | P1 |
| S08 | Canonical transcript/history pipeline and ATXF integration | Present for Codex: shared ATXF native activity and relay projection. Pi's own `pi/3` transcript is read directly | Extend to other agent adapters; preserve tool/reasoning history, prompt receipts and reply timestamps across replay, source moves and restart. Only provider-exposed reasoning is displayable. | P1 |
| S09 | Cloud-backed archived history, eviction and restoration | Partial: uploads; local projections retained | Restore cloud-only archives and implement safe retention/eviction without losing the authoritative agent conversation. | P1 |
| S10 | Idle Pi limits, dormant panes and foreground-only wake | Missing | Port idle/dormant lifecycle, wake admission and pin exemptions for bundled Pi. | P2 |
| S11 | Session brief/capability discovery | Missing shared brief | Expose the actual reachable Windows capabilities and actionable unsupported/offline states. | P1 |

### Terminals and workbench

Windows reference: [ConPTY terminal](../crates/axo-server/src/windows/terminal.rs), [panes](../crates/axo-server/src/windows/panes.rs), [attachments](../crates/axo-server/src/windows/attachments.rs).

| ID | macOS capability | Windows | Remaining work | Priority |
| --- | --- | --- | --- | --- |
| T01 | Nested splits, persisted layout, independent shells, detach/reconnect | Present via ConPTY | Match focus/navigation, close/busy semantics and shared attachment contracts, not just layout shape. | P1 |
| T02 | Full Ghostty terminal behavior/configuration | Partial: native Windows VT subset | Close renderer/escape-sequence, Unicode cell-width, rich output and terminal configuration gaps against explicit terminal fixtures. | P2 |
| T03 | Selection, copy/paste, bracketed paste and scrollback | Present basic subset | Match selection behavior, large/Unicode paste, scroll sensitivity and bounded-history/reconnect expectations. | P2 |
| T04 | Terminal find, link handling and pointer/mouse integration | Missing or incomplete equivalents | Add find/navigation, guarded URL opening and application mouse reporting; preserve untrusted-link warnings. | P2 |
| T05 | Native accessibility and physical keyboard/IME behavior | Unverified beyond basic input | Exercise screen readers, composition, CJK/emoji, keyboard layouts and native shortcuts on real Windows hardware/RDP. | P1 |
| T06 | Shared viewport metrics, captured terminal grid and screen/write APIs | Partial: local resize and bounded byte replay | Implement shared viewport/attachment/grid semantics and agent-facing terminal screen/write operations. | P1 |
| T07 | Busy-aware shell close and Session archive | Partial | Add authoritative Windows busy-state queries and captured-target decisions, including unknown-busy refusal. | P1 |
| T08 | Custom shell/agent commands and shared daemon settings | Partial: Windows-specific settings/default shell | Implement supported shared config keys and validation without inventing global preferences or rewriting user shell profiles. | P2 |

### Accounts, other hosts and agent-facing tools

Windows reference: [relay adapters](../crates/axo-server/src/windows/relay/adapters.rs), [remote dispatch](../crates/axo-server/src/windows/relay/remote.rs), [forks](../crates/axo-server/src/windows/relay/forks.rs), [computer use](../crates/axo-server/src/windows/computer.rs).

| ID | macOS capability | Windows | Remaining work | Priority |
| --- | --- | --- | --- | --- |
| R01 | Short-code host linking, reconnect and account-authorized answers | Present: `axo.relay.link/status/connect` over the pipe, desktop Settings and the installer | Keep local operation account-independent and preserve human-versus-machine admission under RFD0079. | P0 |
| R02 | Unlink/disconnect account lifecycle | Missing Windows local unlink method/UI | Port shared unlink and retired-credential cleanup, including uncertain network outcomes and restart. | P1 |
| R03 | Browse account hosts/Sessions and open remote panes | Missing Windows peer UI/operations | Add peer catalog/following, remote panes, host labels and local-view versus remote-Session close distinctions. | P1 |
| R04 | Incoming account Session/prompt/terminal/model commands | Partial: Windows/Codex subset | Exercise every advertised remote operation against real existing clients, including capability-specific refusals and stale generations. | P1 |
| R05 | Full Axo MCP/SDK tool surface | Missing local MCP bridge (local stdio `axod mcp` was retired) | Use account-wide `https://axo.leostera.dev/mcp` or add caller-scoped local operations through shared contracts; keep caller scope intact. | P1 |
| R06 | Apps discovery, tool search, account selection, cloud codemode and remote MCP connections | Missing Windows daemon extension | Reuse the shared apps/mcpfs routes and run limits; do not bake provider-specific catalogs into Windows code. | P1 |
| R07 | Cross-Session prompts and runtime timers | Missing tool surface; agent-to-agent prompts to Pi are refused | Add bounded timers and caller-scoped messaging/list/cancel semantics without automatic uncertain-write replay. | P1 |
| R08 | Bounded account host shell execution (`axo.apps.bash`) | Missing: Windows route refuses it | Design the Windows shell equivalent with deadline, cancellation, process-tree cleanup and bounded output. A terminal pane or Codex shell tool is not this API. | P1 |
| R09 | Asset save/webviews and redacted conversation sharing | Partial: prompt attachments and captured-image relay uploads | Add agent-created assets/webview publication and explicit redacted sharing, with account/hash/size/path checks. | P2 |
| R10 | Portable local inference operations and model lifecycle | Not applicable: local inference is retired across Axo; hosts use Axo Cloud `/inference/v1/*` | Do not reintroduce host-side model runtimes just for Windows parity. | P2 |
| R11 | iPhone/iPad/browser/Watch interoperability | Unverified on real signed-in clients | Exercise Windows-host discovery, conversations, prompts, approvals, private input, notifications and reconnect using existing clients. | P1 |

### Permissions, computer use and private input

Windows reference: [pipe security](../crates/axo-server/src/windows/security.rs),
[computer boundary](../crates/axo-server/src/windows/computer.rs),
[UIA form binding](../crates/axo-computer/src/form_windows.rs),
[Windows UIA driver](../crates/axo-computer/src/windows.rs).

| ID | macOS capability | Windows | Remaining work | Priority |
| --- | --- | --- | --- | --- |
| P01 | Local caller identity, agent scope and privileged person/app operations | Partial: SID ACLs and adjacent-image checks | Review/enforce the full caller/own-Session contract on Windows. Current unsigned same-user image checks are not equivalent to signed-app identity or sandbox isolation. | P0 |
| P02 | Agent-authored general elicitation requests and global requests UI | Partial: protected computer input/approvals and Codex questions | Expose general ask-the-person with verified asker identity, cross-Session visibility, settlement and cancellation; keep agent-authored tool-role impersonation impossible. | P1 |
| P03 | Native window reads/capture and element-targeted actions | Present native subset | Keep the allowlist capability-driven; add per-tool acceptance for every advertised action rather than infer complete Cua parity. | P1 |
| P04 | Observed-target gates, explicit confirmation, bounded sequences and revocation | Present | Preserve per-operation checks and cancellation across new tools/transports. | P0 |
| P05 | Gated in-process computer scripts | Missing: `run_script` excluded; bounded `run_steps` exists | Port script execution only when every nested action uses the same gate and redaction boundary. Never enable raw scripts as a shortcut. | P2 |
| P06 | Local risk inference for flagged actions | Not applicable: no local judge in current Axo; flagged actions always ask the person | Keep conservative person confirmation as the fallback. | P2 |
| P07 | Sealed, request/origin-bound private forms | Present through UIA/DPAPI | Expand browser/form acceptance while retaining changed-target refusal, no clipboard/typing fallback, single settlement and secret-free receipts. | P1 |
| P08 | Useful capture after private input | Partial: all screenshots suppressed for daemon lifetime after input | Design a safe policy before relaxing suppression; do not claim macOS masks arbitrary plain-text secrets in screenshots either. | P2 |
| P09 | Native credential protection and private cache access | Present Windows equivalents: DPAPI and protected ACLs | Expand Windows rotation/revocation/repair acceptance; preserve existing credentials and opaque data. Keychain/Secure Enclave APIs themselves are macOS-specific. | P1 |
| P10 | Locked/inactive desktop and OS permission handling | Present fail-closed probes; broader matrix unverified | Exercise lock, disconnect, UAC, integrity levels and multiple sessions/displays. No unlocking, privilege escalation or guard bypass for parity. | P0 |
| P11 | Accurate tool discovery and agent instructions | Present for the current Windows computer surface | Keep the tool catalog and initialization guidance aligned as capabilities expand. | P1 |

### Client experience and lifecycle

Windows reference: [desktop app](Axo), [installer](installer). Existing web/iPhone/iPad clients and account-wide MCP also work with a Windows host.

| ID | macOS capability | Windows | Remaining work | Priority |
| --- | --- | --- | --- | --- |
| D01 | Native sidebar/terminal workbench, palette and shortcuts | Partial: WPF Sessions, chat, attachments, approvals, nested ConPTY terminals, tray and Settings | Compare palette, shortcuts and navigation with the Mac app; add automated UI coverage. | P2 |
| D02 | OS notifications, request actions and settlement/retraction | Partial: tray icon and in-app requests; no OS notifications | Add Windows notifications with request settlement and retraction. | P2 |
| D03 | Managed single daemon, login/startup registration and recovery | Partial: the installer registers per-user logon tasks for `axod` (restart on failure) and the tray app | Add version coordination and updates that do not lose running work; an upgrade stops the daemon. | P1 |
| D04 | Immutable releases, publisher trust and safe handover/downgrade refusal | Partial: per-user installer with in-place upgrade and uninstall that keep server data; unsigned, no downgrade refusal | Add Authenticode/trust and deliberate update/downgrade/data-preservation gates. Hash integrity is not publisher identity. | P1 |
| D05 | Published-release discovery and automatic update flow | Missing equivalent feed/check/download flow | Implement identity-pinned downloads, archive checks, progress, consent and restart policy; do not replace a running release in place. | P2 |
| D06 | User CLI installation and stable command routing | Missing: Windows `axo` CLI port pending | Port `axo-client`/`axo-cli` off Unix sockets and PTYs or provide an explicit Windows launcher; do not advertise unimplemented commands. | P2 |
| D07 | Real-device display scaling, touch, IME and accessibility acceptance | Unverified beyond fixture coverage | Add real-device, display-scaling and assistive-technology acceptance, separately from RDP/headless fixture lanes. | P1 |

## Ordered delivery checklist

- [ ] **P0 — keep every existing OS working.** Establish the non-regression gates above; complete shared-contract and caller/security review before calling Windows a supported release.
- [ ] **P1 — unify the product core.** Address S01–S03/S06–S09, shared terminal/viewport contracts, R02–R08, P01/P02/P11, and managed/version-safe lifecycle. Keep each adapter cutover independently reviewable; do not replace working Mac/Linux paths with Windows-specific implementations.
- [ ] **P1 — real interoperability and hardware acceptance.** Cover existing account clients, Windows desktop/security states and physical input/accessibility. Unsupported capabilities remain explicit rather than silently successful.
- [ ] **P2 — complete the tooling experience.** Finish history/terminal polish, assets/sharing, notifications, setup, updates, CLI integration and app-owned power policy.

For each gap, completion means a supported implementation, accurate capability advertisement, behavioral regression tests, and the relevant native acceptance lane—not a hidden control, placeholder response, or removal of the feature on macOS/Linux. New capabilities should update this inventory and the platform's actual discovery surface together.
