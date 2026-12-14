//! Runs the smoke profile against an isolated axod: every request succeeds and nothing stalls.

use std::process::Command;

#[test]
fn smoke_profile_passes() {
    let binary = std::env::var_os("AXOD_LOADTEST_BINARY")
        .or_else(|| option_env!("CARGO_BIN_EXE_axod-loadtest").map(Into::into))
        .expect("Cargo should provide the load-test binary");
    let exe = std::env::current_exe().unwrap();
    let find_bin = |name: &str| {
        exe.ancestors()
            .skip(1)
            .map(|d| d.join(name))
            .find(|p| p.is_file())
            .unwrap_or_else(|| panic!("missing {name} in ancestors of {}", exe.display()))
    };
    let workspace = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..");
    let axod = std::env::var_os("AXOD_BINARY")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| find_bin("axod"));
    let fake_pi = std::env::var_os("AXO_TEST_FAKE_PI")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| find_bin("fake_pi"));
    let pi_ext = std::env::var_os("AXO_PI_EXTENSION_PATH")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| workspace.join("crates/axo-server/testdata/pi-extension.js"));
    let output = Command::new(binary)
        .args(["--profile", "smoke"])
        .env("AXOD_BINARY", axod)
        .env("AXO_TEST_FAKE_PI", fake_pi)
        .env("AXO_PI_EXTENSION_PATH", pi_ext)
        .output()
        .unwrap();
    let report = String::from_utf8_lossy(&output.stdout);
    let errors = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{report}\n{errors}");
    assert!(report.contains("axo.session.list"), "{report}");
}
