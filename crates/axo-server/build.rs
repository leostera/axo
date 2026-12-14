use std::fs;
use std::path::Path;

fn main() {
    let config_path = Path::new("../../config.json");
    println!("cargo:rerun-if-changed={}", config_path.display());
    let raw = fs::read_to_string(config_path).expect("read config.json");
    // Minimal parse without adding a build-dependency: extract "axod": <int>.
    let axod_build = extract_int(&raw, "\"axod\"")
        .expect("builds.axod missing in config.json");
    println!("cargo:rustc-env=AXO_BUILD_NUMBER={axod_build}");
}

fn extract_int(json: &str, key: &str) -> Option<u64> {
    let idx = json.find(key)?;
    let rest = &json[idx + key.len()..];
    let colon = rest.find(':')?;
    let digits: String = rest[colon + 1..]
        .chars()
        .skip_while(|c| c.is_whitespace())
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok()
}
