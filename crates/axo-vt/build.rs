use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const GHOSTTY_COMMIT: &str = "81598385d608dda4946093d6d6a234d204a2f225";
const GHOSTTY_SHA256: &str = "1bb165d1e9458c8694370039cc1a8f2a2958929760bb80f6251499158ad6b694";

fn zig_spec() -> (&'static str, &'static str, &'static str) {
    match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => (
            "https://ziglang.org/download/0.16.0/zig-aarch64-macos-0.16.0.tar.xz",
            "b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489",
            "zig-aarch64-macos-0.16.0",
        ),
        ("macos", "x86_64") => (
            "https://ziglang.org/download/0.16.0/zig-x86_64-macos-0.16.0.tar.xz",
            "0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7",
            "zig-x86_64-macos-0.16.0",
        ),
        ("linux", "x86_64") => (
            "https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz",
            "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00",
            "zig-x86_64-linux-0.16.0",
        ),
        ("linux", "aarch64") => (
            "https://ziglang.org/download/0.16.0/zig-aarch64-linux-0.16.0.tar.xz",
            "5454911d3616c563689592200a3f904c9223a291a588e1320b56d84550d44bc0",
            "zig-aarch64-linux-0.16.0",
        ),
        (os, arch) => panic!("Unsupported host for libghostty-vt: {os}/{arch}"),
    }
}

fn cache_root() -> PathBuf {
    if let Ok(dir) = env::var("AXO_CACHE_DIR") {
        return PathBuf::from(dir);
    }
    let home = env::var("HOME").expect("HOME must be set");
    PathBuf::from(home).join(".cache").join("axo")
}

fn run(cmd: &mut Command, label: &str) {
    let status = cmd
        .status()
        .unwrap_or_else(|e| panic!("failed to execute {label}: {e}"));
    assert!(status.success(), "{label} failed with {status}");
}

fn verify_sha256(path: &Path, expected: &str) {
    let output = if cfg!(target_os = "macos") {
        Command::new("shasum")
            .args(["-a", "256"])
            .arg(path)
            .output()
    } else {
        Command::new("sha256sum").arg(path).output()
    }
    .expect("sha256 command failed");
    assert!(output.status.success(), "sha256 check failed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let actual = stdout.split_whitespace().next().unwrap_or("");
    assert_eq!(
        actual, expected,
        "SHA-256 mismatch for {}: got {actual}, expected {expected}",
        path.display()
    );
}

fn download(url: &str, dest: &Path, expected_sha256: &str) {
    if dest.is_file() {
        verify_sha256(dest, expected_sha256);
        return;
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    let tmp = dest.with_extension("part");
    run(
        Command::new("curl")
            .args(["-fsSL", "--retry", "3", "-o"])
            .arg(&tmp)
            .arg(url),
        &format!("curl {url}"),
    );
    verify_sha256(&tmp, expected_sha256);
    fs::rename(&tmp, dest).unwrap();
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=AXO_GHOSTTY_VT_LIB_DIR");
    println!("cargo:rerun-if-env-changed=AXO_CACHE_DIR");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "windows" {
        return;
    }

    if let Ok(prebuilt_dir) = env::var("AXO_GHOSTTY_VT_LIB_DIR") {
        println!("cargo:rustc-link-search=native={prebuilt_dir}");
        println!("cargo:rustc-link-lib=static=ghostty-vt");
        return;
    }

    let target = env::var("TARGET").unwrap();
    let cache = cache_root();
    // For Linux we always build with -Dcpu=baseline so the cached .a is portable
    // across CI runners that share the cache but may have different native CPUs.
    // The "-baseline" suffix in the dir name ensures any pre-existing native-CPU
    // entry at the old path is never silently used as a substitute.
    let cpu_qualifier = if target_os == "linux" { "-baseline" } else { "" };
    let out_dir = cache
        .join("ghostty-vt")
        .join(format!("{}-{target}{cpu_qualifier}", &GHOSTTY_COMMIT[..12]));
    let lib_file = out_dir.join("libghostty-vt.a");

    if !lib_file.is_file() {
        let dl_dir = cache.join("downloads");
        let (zig_url, zig_sha, zig_prefix) = zig_spec();
        let zig_tar = dl_dir.join(format!("{zig_prefix}.tar.xz"));
        let zig_dir = cache.join("zig").join(zig_prefix);
        let zig_bin = zig_dir.join("zig");

        if !zig_bin.is_file() {
            download(zig_url, &zig_tar, zig_sha);
            let tmp = cache.join("zig").join(format!(".tmp-{}", std::process::id()));
            let _ = fs::remove_dir_all(&tmp);
            fs::create_dir_all(&tmp).unwrap();
            run(
                Command::new("tar")
                    .args(["-xf"])
                    .arg(&zig_tar)
                    .args(["-C"])
                    .arg(&tmp),
                "extract zig",
            );
            let _ = fs::remove_dir_all(&zig_dir);
            fs::rename(tmp.join(zig_prefix), &zig_dir).unwrap();
            let _ = fs::remove_dir_all(&tmp);
        }

        let ghostty_tar = dl_dir.join(format!("ghostty-{}.tar.gz", &GHOSTTY_COMMIT[..12]));
        download(
            &format!("https://github.com/ghostty-org/ghostty/archive/{GHOSTTY_COMMIT}.tar.gz"),
            &ghostty_tar,
            GHOSTTY_SHA256,
        );

        let build_tmp = cache
            .join("ghostty-vt")
            .join(format!(".build-{}", std::process::id()));
        let _ = fs::remove_dir_all(&build_tmp);
        fs::create_dir_all(&build_tmp).unwrap();
        run(
            Command::new("tar")
                .args(["-xzf"])
                .arg(&ghostty_tar)
                .args(["-C"])
                .arg(&build_tmp),
            "extract ghostty",
        );

        let src_dir = build_tmp.join(format!("ghostty-{GHOSTTY_COMMIT}"));
        let zig_cache = cache.join("zig-global-cache");
        fs::create_dir_all(&zig_cache).unwrap();

        let mut zig_cmd = Command::new(&zig_bin);
        zig_cmd
            .current_dir(&src_dir)
            .env("ZIG_GLOBAL_CACHE_DIR", &zig_cache)
            .args([
                "build",
                "-Doptimize=ReleaseFast",
                "-Demit-lib-vt=true",
                "-Demit-xcframework=false",
            ]);
        if target_os == "linux" {
            // Cross-compile for a portable baseline CPU. Zig's triple drops the
            // Cargo "unknown" tier: x86_64-unknown-linux-gnu → x86_64-linux-gnu.
            let zig_triple = target.replace("-unknown-", "-");
            // Log the zig target args so builds are verifiably baseline.
            println!("cargo:warning=libghostty-vt: zig target={zig_triple} cpu=baseline");
            zig_cmd.args(["-Dtarget", &zig_triple, "-Dcpu=baseline"]);
        }
        run(&mut zig_cmd, "zig build libghostty-vt");

        fs::create_dir_all(&out_dir).unwrap();
        let built_lib = src_dir.join("zig-out/lib/libghostty-vt.a");
        let tmp_lib = out_dir.join(format!(".libghostty-vt.a.{}", std::process::id()));
        fs::copy(&built_lib, &tmp_lib).expect("copy libghostty-vt.a");
        fs::rename(&tmp_lib, &lib_file).expect("install libghostty-vt.a");
        let _ = fs::remove_dir_all(&build_tmp);
    }

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=ghostty-vt");
}
