# Embedded native computer runtime

Axo embeds Cua Driver's MIT-licensed `platform-macos` / `platform-windows` runtime
and core at the revision pinned in `tools/rust/prepare.mjs`. Run `node tools/rust/prepare.mjs`
to fetch, patch, and link `third_party/cua/checkout` before running `cargo`. Axo does not run
Cua's daemon or MCP server; `axod` owns the allowlist, permissions and approval gate. Windows
omits composite scripts and secret input forms until those paths can be gated end to end.

`cua-driver-core-skills.patch` carries the pinned runtime's out-of-crate guides into the fetched
crate. `msvc-spectre-path.patch` lets the Rust Spectre-library locator accept an explicit
`AXO_MSVC_SPECTRE_LIB_DIR` runtime input; the default locator remains unchanged when unset and
missing libraries still fail the build. No mitigation is disabled.

`windows-import-libraries.patch` copies the Windows bindings' import libraries into the build
script's declared `OUT_DIR`.

On Windows x64, `windows/build.ps1` uses Microsoft's Visual Studio 2022 17.14 Spectre CRT
libraries (`Microsoft.VC.14.44.17.14.CRT.x64.Desktop.spectre.base`, version 14.44.35226, MSVC
directory 14.44.35207) as compiler link inputs, not files copied into the application.
See Microsoft's [Spectre library documentation](https://learn.microsoft.com/en-us/cpp/build/reference/qspectre).
