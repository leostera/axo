# axo-computer

Native computer use embedded in `axod`, for local tools and remote account scripts. Cua's macOS platform uses Axo's Accessibility/Screen Recording grants; its Linux platform uses X11, AT-SPI and compositor-dependent Wayland capabilities; its Windows platform uses UI Automation and Win32.

- `TOOLS` is the allowlist (25 tools, plus Linux-only `input_targets`). Excluded tools are removed from the registry, not just hidden from schemas, so scripts and batches cannot reach them. `run_script` is available on macOS and Linux but excluded on Windows; Windows supports gated `run_steps`.
- `tool_definitions()` returns MCP definitions; `call(gate, tool, args)` returns the tool's JSON result. Every read carries its elements to the gate, and filled values (`filled`) are hidden from every result.
- `run_script` runs in its own registry (`scripts`), behind the same lock guard, where the gate checks each action the script takes; one it would ask about fails in the script (RFD0070).
- A dedicated two-worker runtime starts lazily and stays off axod's socket/session runtime.
- Every driver dispatch, including nested script/batch calls, checks the desktop lock. Linux requires one active, explicitly unlocked graphical logind session for the current user; unknown state refuses.
- Registry initialization never starts a nested compositor, overlay or telemetry. Linux Wayland requires explicit opt-in and the graphical session's environment.
- `request_input` is handled by `axo-computer-use`: macOS/Windows fill verified forms, and Linux supports private sudo askpass input plus in-progress AT-SPI GUI form binding (RFD0059, RFD0080). Unsupported platforms have no tools.

`gate` determines which actions need the person's agreement (RFD0029, RFD0070): a word filter over what the action does (key names read as Cua reads them); flagged actions and elements it never read go to the person. Current Axo has no local risk-inference judge, so flagged actions always require the person's answer. The caller asks the person; the agent cannot approve itself. The native lock/allowlist checks are additional boundaries, not a substitute for the gate or authorization.

See [`linux/README.md`](../../linux/README.md) and [RFD0053](../../docs/rfds/RFD0053-linux-computer-use.md) for compositor limitations and acceptance tests. GNOME 50's unsafe WinRects helper is deliberately refused, not patched around.

## Build

```sh
cargo test -p axo-computer
```
