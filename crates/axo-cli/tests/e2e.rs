//! Real CLI -> isolated real daemon -> fake Pi. Never uses the person's socket or service.
mod interactive;
#[path = "../../axod/tests/support/mod.rs"]
mod support;
use serde_json::{Value, json};
use std::process::{Command, Output, Stdio};
use support::{Axod, runfile};
fn cli_binary() -> std::path::PathBuf {
    std::env::var_os("AXO_CLI_BINARY_OVERRIDE")
        .filter(|p| !p.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| runfile("AXO_CLI_BINARY"))
}
fn cli(daemon: &Axod, args: &[&str]) -> Output {
    Command::new(cli_binary())
        .arg("--socket")
        .arg(daemon.socket())
        .arg("--json")
        .args(args)
        .env_remove("AXO_SESSION_ID")
        .env_remove("AXO_SOCKET")
        .stdin(Stdio::null())
        .output()
        .unwrap()
}
fn ok(daemon: &Axod, args: &[&str]) -> Value {
    let result = cli(daemon, args);
    assert!(
        result.status.success(),
        "{args:?}: {}\n{}",
        String::from_utf8_lossy(&result.stderr),
        daemon.log()
    );
    serde_json::from_slice(&result.stdout).unwrap()
}
#[test]
fn provider_use_enables_axo_cloud_on_an_isolated_host_and_restores_default() {
    let daemon = Axod::start();
    let agent_dir = daemon.home().join("pi-agent");
    let run = |args: &[&str]| {
        Command::new(cli_binary())
            .arg("--socket")
            .arg(daemon.socket())
            .arg("--json")
            .args(args)
            .env("HOME", daemon.home())
            .env("PI_CODING_AGENT_DIR", &agent_dir)
            .env("AXO_CLOUD_MODEL_TOKEN", "axo_mp_deadbeef.0123456789abcdef0123456789abcdef.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
            .env("AXO_CLOUD_BASE_URL", "http://127.0.0.1:9/inference/v1")
            .env_remove("AXO_RELAY_URL")
            .env_remove("AXO_SESSION_TOKEN")
            .env_remove("AXO_CLOUD_PINNED_PROVIDERS")
            .stdin(Stdio::null())
            .output()
            .unwrap()
    };
    let enabled = run(&["provider", "use", "axo-cloud"]);
    assert!(
        enabled.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&enabled.stdout),
        String::from_utf8_lossy(&enabled.stderr)
    );
    let answer: Value = serde_json::from_slice(&enabled.stdout).unwrap();
    assert_eq!(answer["provider"], "axo-cloud");
    assert_eq!(answer["model"], "axo-auto/automodel");
    assert!(answer["verifyWarning"].is_string(), "unreachable gateway warns but still configures");
    assert_eq!(
        ok(&daemon, &["config", "get", "model.provider"])["value"],
        "axo-cloud"
    );
    let settings: Value = serde_json::from_str(
        &std::fs::read_to_string(agent_dir.join("settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(settings["defaultProvider"], "axo-cloud");
    assert_eq!(settings["defaultModel"], "axo-auto/automodel");
    let auth: Value =
        serde_json::from_str(&std::fs::read_to_string(agent_dir.join("auth.json")).unwrap()).unwrap();
    assert_eq!(auth["axo-cloud"]["key"], "axo_mp_deadbeef.0123456789abcdef0123456789abcdef.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    let models: Value =
        serde_json::from_str(&std::fs::read_to_string(agent_dir.join("models.json")).unwrap()).unwrap();
    assert_eq!(
        models["providers"]["axo-cloud"]["baseUrl"],
        "http://127.0.0.1:9/inference/v1"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(agent_dir.join("auth.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
    assert!(!String::from_utf8_lossy(&enabled.stdout).contains("axo_mp_deadbeef.0123456789abcdef0123456789abcdef.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"));

    let restored = run(&["provider", "use", "default"]);
    assert!(
        restored.status.success(),
        "{}",
        String::from_utf8_lossy(&restored.stderr)
    );
    assert_eq!(
        ok(&daemon, &["config", "get", "model.provider"])["value"],
        "default"
    );
    let settings: Value = serde_json::from_str(
        &std::fs::read_to_string(agent_dir.join("settings.json")).unwrap(),
    )
    .unwrap();
    assert!(settings.get("defaultProvider").is_none());
}

#[test]
fn default_socket_reaches_the_platform_installation_without_environment_or_flags() {
    let daemon = Axod::start();
    let relative = if cfg!(target_os = "linux") {
        ".axo/server/axod.sock"
    } else {
        "Library/Application Support/Axo/run/axod.sock"
    };
    let path = daemon.home().join(relative);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(daemon.socket(), &path).unwrap();
    let result = Command::new(runfile("AXO_CLI_BINARY"))
        .args(["daemon", "status", "--json"])
        .env("HOME", daemon.home())
        .env_remove("AXO_SOCKET")
        .env_remove("AXO_SESSION_ID")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let health: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(health["ready"], true);
}

#[test]
fn sessions_and_settings_use_the_real_protocol_without_consuming_focus_or_hiding_errors() {
    let daemon = Axod::start();
    assert!(ok(&daemon, &["session", "list"]).is_array());
    for name in ["", " padded", "a\nb"] {
        assert_eq!(
            cli(&daemon, &["session", "create", "--name", name])
                .status
                .code(),
            Some(2)
        );
    }
    assert!(
        daemon.sessions().is_empty(),
        "Invalid names fail before creating Sessions"
    );
    let created = ok(
        &daemon,
        &["session", "create", "--name", "Preset CLI fixture"],
    );
    assert_eq!(created["manualName"], "Preset CLI fixture");
    let id = created["id"].as_str().unwrap();
    daemon.wait_for_pi(&created);
    ok(
        &daemon,
        &["session", "rename", "--sid", id, "--name", "CLI fixture"],
    );
    assert_eq!(
        ok(&daemon, &["session", "show", "--sid", id])["manualName"],
        "CLI fixture"
    );
    let prompt = ok(
        &daemon,
        &[
            "session",
            "prompt",
            "--sid",
            id,
            "--message",
            "literal ; $(not-a-shell-command)",
            "--delivery",
            "turn",
        ],
    );
    assert_eq!(prompt["accepted"], true);
    ok(&daemon, &["config", "set", "sessions.idleMinutes", "0"]);
    assert_eq!(
        ok(&daemon, &["config", "get", "sessions.idleMinutes"])["value"],
        "0"
    );
    assert!(ok(&daemon, &["shell", "list", "--sid", id]).is_array());
    assert_eq!(
        cli(&daemon, &["session", "close", "--sid", id])
            .status
            .code(),
        Some(2)
    );
    ok(&daemon, &["session", "close", "--sid", id, "--yes"]);
    assert_eq!(ok(&daemon, &["session", "show", "--sid", id])["id"], id);
    let unknown = cli(
        &daemon,
        &[
            "session",
            "show",
            "--sid",
            "11111111-2222-4333-8444-555555555555",
        ],
    );
    assert_eq!(unknown.status.code(), Some(4));
    assert!(unknown.stdout.is_empty());
    let refused = cli(
        &daemon,
        &[
            "rpc",
            "call",
            "axo.elicitation.resolve",
            "--params",
            "{}",
            "--yes",
        ],
    );
    assert_eq!(refused.status.code(), Some(4));
    assert!(String::from_utf8_lossy(&refused.stderr).contains("only the person answers"));
    let status = ok(&daemon, &["relay", "status"]);
    assert_eq!(status["linked"], false);
    assert!(status["accountId"].is_null());
    assert_eq!(
        ok(&daemon, &["relay", "unlink", "--yes"]),
        json!({"unlinked":true})
    );
}
#[test]
fn event_watch_stops_cleanly_when_its_output_pipe_closes() {
    use std::io::{BufRead, BufReader};
    use std::time::{Duration, Instant};
    let daemon = Axod::start();
    let mut child = Command::new(runfile("AXO_CLI_BINARY"))
        .arg("--socket")
        .arg(daemon.socket())
        .args(["session", "watch", "--timeout-ms", "10000"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut subscribed = String::new();
    reader.read_line(&mut subscribed).unwrap();
    assert!(serde_json::from_str::<Value>(&subscribed).unwrap()["subscriptionId"].is_string());
    drop(reader);
    daemon.new_session();
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            assert!(status.success());
            break;
        }
        if Instant::now() >= end {
            let _ = child.kill();
            let _ = child.wait();
            panic!("closed pipe left a live watcher");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn install_is_idempotent_and_never_replaces_another_executable() {
    let directory = support::fresh_directory("cli-bin");
    let binary = runfile("AXO_CLI_BINARY");
    let dir = directory.to_str().unwrap();
    let invoke = || {
        Command::new(&binary)
            .args(["cli", "install", "--dir", dir])
            .output()
            .unwrap()
    };
    assert!(invoke().status.success());
    assert!(invoke().status.success());
    std::fs::remove_file(directory.join("axo")).unwrap();
    std::fs::write(directory.join("axo"), "another program").unwrap();
    assert_eq!(invoke().status.code(), Some(2));
    assert_eq!(
        std::fs::read_to_string(directory.join("axo")).unwrap(),
        "another program"
    );
    std::fs::remove_dir_all(directory).unwrap();
}

#[test]
fn invalid_input_and_unsupported_commands_fail_before_a_connection_or_restart() {
    let binary = runfile("AXO_CLI_BINARY");
    for args in [
        vec!["session", "prompt", "--sid", "bad", "--message", "x"],
        vec!["relay", "connect"],
        vec!["relay", "disconnect"],
        vec!["daemon", "restart", "--yes"],
    ] {
        let result = Command::new(&binary)
            .args(["--socket", "/tmp/axo-cli-nonexistent.sock"])
            .args(&args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(2),
            "{args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    let capabilities = Command::new(&binary).arg("capabilities").output().unwrap();
    assert!(capabilities.status.success());
    let value: Value = serde_json::from_slice(&capabilities.stdout).unwrap();
    assert!(value["commands"].as_array().unwrap().len() > 30);
    assert!(
        value["excluded"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v[0] == "axo.elicitation.resolve")
    );
}
