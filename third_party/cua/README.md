# Embedded native computer runtime

Axo embeds Cua Driver's MIT-licensed `platform-macos`, `platform-linux` and `platform-windows`
runtime and core at the revision pinned in `tools/rust/prepare.mjs`. Run
`node tools/rust/prepare.mjs` to fetch, patch, and link `third_party/cua/checkout` before running
`cargo`. Axo does not run Cua's daemon or MCP server; `axod` owns the allowlist, permissions and
approval gate. Windows excludes `run_script`; it supports gated `run_steps` and retained UI
Automation private-input forms.

`tools/rust/prepare.mjs` applies these tracked patches to the pinned checkout:

- `cua-driver-core-host-boundary.patch`
- `cua-driver-core-launch-command.patch`
- `platform-linux-launch-command.patch`

The older Bazel-era patches (`cua-driver-core-skills.patch`, `msvc-spectre-path.patch`,
`windows-import-libraries.patch`) remain in `third_party/cua/` for provenance but are not applied
by the current native prepare script.
