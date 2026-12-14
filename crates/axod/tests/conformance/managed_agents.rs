//! Black-box conformance tests for `dev.leostera.mcp/managed-agents` (RFD0101 Phase 2):
//! - Unbound `axod mcp` (no `AXO_SESSION_ID`, acting as `LocalUser`)
//! - `initialize` extension capability advertisement
//! - `agents_list`, `agents_get`, `agents_create`, `agents_prompt`, `agents_submission`
//! - At-most-once idempotency, conflict detection, refused `busy` calls not recorded
//! - Daemon restart settlement from Pi JSONL transcript.

#[path = "../support/mod.rs"]
mod support;

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use support::{Axod, Options};

/// Direct child process running `axod mcp` WITHOUT `AXO_SESSION_ID` (`LocalUser` principal).
struct UnboundMcp {
    child: Child,
    stdin: Option<ChildStdin>,
    responses: mpsc::Receiver<Value>,
    next_id: u64,
    init_result: Value,
}

impl UnboundMcp {
    fn start(axod: &Axod) -> Self {
        let mut child = Command::new(support::axod_binary())
            .arg("mcp")
            .env("HOME", axod.home())
            .env("AXO_SOCKET", axod.socket())
            .env_remove("AXO_SESSION_ID")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn unbound axod mcp");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let (tx, responses) = mpsc::channel();
        thread::spawn(move || {
            for line in stdout.lines() {
                let Ok(line) = line else { return };
                if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                    if tx.send(msg).is_err() {
                        return;
                    }
                }
            }
        });
        let mut client = Self {
            child,
            stdin: Some(stdin),
            responses,
            next_id: 0,
            init_result: Value::Null,
        };
        let init = client.request(
            "initialize",
            json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "managed-agents-conformance", "version": "1" }
            }),
        );
        assert!(init["result"].is_object(), "initialize failed: {init}");
        client.init_result = init["result"].clone();
        client.notify("notifications/initialized", json!({}));
        client
    }

    fn notify(&mut self, method: &str, params: Value) {
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            "{}",
            json!({ "jsonrpc": "2.0", "method": method, "params": params })
        )
        .unwrap();
        stdin.flush().unwrap();
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            "{}",
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
        )
        .unwrap();
        stdin.flush().unwrap();
        loop {
            let msg = self
                .responses
                .recv_timeout(Duration::from_secs(35))
                .expect("timed out waiting for MCP response");
            if msg["id"] == id {
                return msg;
            }
        }
    }

    fn tools(&mut self) -> Vec<String> {
        let listed = self.request("tools/list", json!({}));
        listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_owned())
            .collect()
    }

    fn tool_raw(&mut self, name: &str, arguments: Value) -> Value {
        let resp = self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        );
        assert!(resp.get("error").is_none(), "protocol error: {resp}");
        resp["result"].clone()
    }

    fn ok(&mut self, name: &str, arguments: Value) -> Value {
        let res = self.tool_raw(name, arguments);
        assert!(
            res.get("isError") != Some(&json!(true)),
            "{name} returned error: {res}"
        );
        res["structuredContent"].clone()
    }

    fn err_code(&mut self, name: &str, arguments: Value) -> String {
        let res = self.tool_raw(name, arguments);
        assert_eq!(res["isError"], json!(true), "expected error for {name}: {res}");
        res["structuredContent"]["error"]["code"]
            .as_str()
            .unwrap_or_else(|| panic!("missing error.code in {res}"))
            .to_owned()
    }
}

impl Drop for UnboundMcp {
    fn drop(&mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn wait_for_agent_pi(axod: &Axod, agent_id: &str) -> Value {
    let session = axod
        .ok("axo.session.catalog", json!({}))["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == agent_id)
        .unwrap_or_else(|| panic!("agent {agent_id} not in session catalog"))
        .clone();
    axod.wait_for_pi(&session);
    session
}

#[test]
fn direct_rpc_methods_cover_all_managed_agents_endpoints() {
    let axod = Axod::start();
    let created = axod.ok(
        "axo.managed.create",
        json!({
            "idempotencyKey": "rpc-direct-create-0001",
            "harness": "pi",
            "name": "direct-rpc-agent",
            "workspace": axod.home().display().to_string(),
        }),
    );
    assert_eq!(created["ok"]["created"], true, "{created}");
    let agent_id = created["ok"]["agent"]["id"].as_str().unwrap().to_owned();
    wait_for_agent_pi(&axod, &agent_id);

    let listed = axod.ok("axo.managed.list", json!({}));
    assert!(
        listed["ok"]["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == agent_id),
        "{listed}"
    );

    let fetched = axod.ok("axo.managed.get", json!({ "agentId": &agent_id }));
    assert_eq!(fetched["ok"]["agent"]["id"], agent_id, "{fetched}");

    let prompted = axod.ok(
        "axo.managed.prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "rpc-direct-prompt-0001",
            "text": "ping direct rpc",
        }),
    );
    let sub_id = prompted["ok"]["submission"]["id"].as_str().unwrap().to_owned();

    let settled = axod.ok(
        "axo.managed.submission",
        json!({
            "agentId": &agent_id,
            "submissionId": &sub_id,
            "waitMs": 10_000,
        }),
    );
    assert_eq!(settled["ok"]["submission"]["state"], "completed", "{settled}");
    let reply = settled["ok"]["submission"]["reply"]["text"]
        .as_str()
        .unwrap();
    assert!(
        reply.starts_with("Done:") && reply.ends_with("ping direct rpc"),
        "{settled}"
    );

    let history = axod.ok("axo.managed.history", json!({ "agentId": &agent_id, "from": "start" }));
    assert!(
        history["ok"]["items"].as_array().unwrap().len() >= 2,
        "{history}"
    );

    let cancel = axod.ok(
        "axo.managed.cancel",
        json!({ "agentId": &agent_id, "submissionId": &sub_id }),
    );
    assert_eq!(cancel["ok"]["stopped"], false, "{cancel}");

    let task_got = axod.ok("axo.managed.task.get", json!({ "taskId": &sub_id }));
    assert_eq!(task_got["ok"]["submission"]["id"], sub_id, "{task_got}");

    let task_listed = axod.ok("axo.managed.task.list", json!({ "limit": 10 }));
    assert!(
        task_listed["ok"]["submissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == sub_id),
        "{task_listed}"
    );

    let task_cancelled = axod.ok("axo.managed.task.cancel", json!({ "taskId": &sub_id }));
    assert_eq!(
        task_cancelled["ok"]["submission"]["state"], "completed",
        "{task_cancelled}"
    );

    let deleted = axod.ok(
        "axo.managed.delete",
        json!({ "agentId": &agent_id, "mode": "archive" }),
    );
    assert_eq!(deleted["ok"]["agent"]["status"], "archived", "{deleted}");
}

#[test]
fn unbound_mcp_advertises_extension_and_runs_end_to_end_lifecycle() {
    let axod = Axod::start();
    let mut mcp = UnboundMcp::start(&axod);

    // 1. Extension capability advertisement
    let ext = &mcp.init_result["capabilities"]["experimental"]["dev.leostera.mcp/managed-agents"];
    assert!(ext.is_object(), "missing extension capability: {}", mcp.init_result);
    assert_eq!(ext["harnesses"][0]["id"], "pi", "{ext}");
    assert_eq!(ext["isolation"], "none", "{ext}");
    assert_eq!(ext["workspaces"], "path", "{ext}");

    // 2. Unbound LocalUser server exposes ONLY managed-agents + sessions tools (no Session-only tools)
    let tools = mcp.tools();
    assert_eq!(
        tools,
        vec![
            "agents_list",
            "agents_get",
            "agents_create",
            "agents_prompt",
            "agents_submission",
            "agents_history",
            "agents_cancel",
            "agents_delete",
            "sessions_list",
            "sessions_get",
            "sessions_create",
            "sessions_read",
            "sessions_append",
            "sessions_delete",
            "sessions_fork",
            "sessions_merge",
            "sessions_rebase",
            "sessions_redact",
            "sessions_translate",
            "sessions_search",
            "timers_create_after",
            "timers_create_interval",
            "timers_list",
            "timers_get",
            "timers_cancel",
            "terminals_list",
            "terminals_create",
            "terminals_write",
            "terminals_read",
            "terminals_resize",
            "terminals_signal",
            "terminals_close",
            "computer_capabilities",
            "computer_list_apps",
            "computer_list_windows",
            "computer_get_window_state",
            "computer_screenshot",
            "computer_act",
            "computer_run_steps",
            "computer_request_input",
            "elicitation_create",
            "agents_update",
            "agents_wake",
            "agents_models",
            "agents_configure",
        ],
        "{tools:?}"
    );

    // 3. Unknown agent returns unknownAgent
    assert_eq!(
        mcp.err_code(
            "agents_get",
            json!({ "agentId": "00000000-0000-4000-8000-000000000099" }),
        ),
        "unknownAgent"
    );

    // 4. Create idempotency: first call created=true, replay created=false, mismatch=idempotencyConflict
    let workspace = axod.home().display().to_string();
    let first = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "unbound-create-idem-01",
            "harness": "pi",
            "name": "alpha",
            "workspace": &workspace,
        }),
    );
    assert_eq!(first["created"], true, "{first}");
    let agent_id = first["agent"]["id"].as_str().unwrap().to_owned();

    let replay = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "unbound-create-idem-01",
            "harness": "pi",
            "name": "alpha",
            "workspace": &workspace,
        }),
    );
    assert_eq!(replay["created"], false, "{replay}");
    assert_eq!(replay["agent"]["id"], agent_id, "{replay}");

    assert_eq!(
        mcp.err_code(
            "agents_create",
            json!({
                "idempotencyKey": "unbound-create-idem-01",
                "harness": "pi",
                "name": "different-name",
                "workspace": &workspace,
            }),
        ),
        "idempotencyConflict"
    );

    let _session = wait_for_agent_pi(&axod, &agent_id);

    // 5. Prompt idempotency + at-most-once delivery + waitMs completion
    let p1 = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "unbound-prompt-req-001",
            "text": "ship phase 2",
        }),
    );
    assert!(p1.get("duplicate").is_none(), "{p1}");
    let sub_id = p1["submission"]["id"].as_str().unwrap().to_owned();

    let dup = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "unbound-prompt-req-001",
            "text": "ship phase 2",
        }),
    );
    assert_eq!(dup["duplicate"], true, "{dup}");
    assert_eq!(dup["submission"]["id"], sub_id, "{dup}");

    assert_eq!(
        mcp.err_code(
            "agents_prompt",
            json!({
                "agentId": &agent_id,
                "requestId": "unbound-prompt-req-001",
                "text": "different body",
            }),
        ),
        "idempotencyConflict"
    );

    let settled = mcp.ok(
        "agents_submission",
        json!({
            "agentId": &agent_id,
            "submissionId": &sub_id,
            "waitMs": 10_000,
        }),
    );
    assert_eq!(settled["submission"]["state"], "completed", "{settled}");
    let reply = settled["submission"]["reply"]["text"].as_str().unwrap();
    assert!(
        reply.starts_with("Done: [From a local program]") && reply.ends_with("ship phase 2"),
        "{settled}"
    );

    // Verify Pi only received the prompt once (at-most-once delivery)
    let log_text = axod.pi_log();
    assert_eq!(
        log_text.matches("SENT:").count(),
        1,
        "Pi log:\n{log_text}"
    );
}

#[test]
fn refused_busy_turn_is_never_recorded_and_can_be_retried_with_same_request_id() {
    let axod = Axod::with(Options {
        env: vec![("AXO_FAKE_PI_TURN_MS".into(), "700".into())],
        ..Options::default()
    });
    let mut mcp = UnboundMcp::start(&axod);

    let created = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "busy-turn-agent-00001",
            "harness": "pi",
            "name": "busy-worker",
            "workspace": axod.home().display().to_string(),
        }),
    );
    let agent_id = created["agent"]["id"].as_str().unwrap().to_owned();
    wait_for_agent_pi(&axod, &agent_id);

    // Start a slow turn
    let slow = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "busy-turn-slow-req-01",
            "text": "slow work",
            "delivery": "turn",
        }),
    );
    let slow_id = slow["submission"]["id"].as_str().unwrap().to_owned();

    // Wait until catalog observes Working status
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        let fetched = mcp.ok("agents_get", json!({ "agentId": &agent_id }));
        if fetched["agent"]["status"] == "working" {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }

    // Now send another `turn` prompt while busy: MUST be refused with `busy`
    let code = mcp.err_code(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "busy-turn-retry-req-1",
            "text": "after slow work",
            "delivery": "turn",
        }),
    );
    assert_eq!(code, "busy");

    // Wait for the slow turn to complete
    let done = mcp.ok(
        "agents_submission",
        json!({
            "agentId": &agent_id,
            "submissionId": &slow_id,
            "waitMs": 10_000,
        }),
    );
    assert_eq!(done["submission"]["state"], "completed", "{done}");

    // Wait until status is idle again
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        let fetched = mcp.ok("agents_get", json!({ "agentId": &agent_id }));
        if fetched["agent"]["status"] == "idle" {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }

    // Retry with the EXACT SAME requestId: MUST succeed (was never recorded when refused!)
    let retry = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "busy-turn-retry-req-1",
            "text": "after slow work",
            "delivery": "turn",
        }),
    );
    assert!(retry.get("duplicate").is_none(), "{retry}");
    let retry_id = retry["submission"]["id"].as_str().unwrap().to_owned();
    let settled = mcp.ok(
        "agents_submission",
        json!({
            "agentId": &agent_id,
            "submissionId": &retry_id,
            "waitMs": 10_000,
        }),
    );
    assert_eq!(settled["submission"]["state"], "completed", "{settled}");
    let reply = settled["submission"]["reply"]["text"].as_str().unwrap();
    assert!(
        reply.starts_with("Done: [From a local program]") && reply.ends_with("after slow work"),
        "{settled}"
    );
}

#[test]
fn daemon_restart_preserves_idempotency_and_reconciles_submissions() {
    let mut axod = Axod::start();
    let workspace = axod.home().display().to_string();

    let (agent_id, sub_id) = {
        let mut mcp = UnboundMcp::start(&axod);
        let created = mcp.ok(
            "agents_create",
            json!({
                "idempotencyKey": "restart-create-key-01",
                "harness": "pi",
                "name": "persistent",
                "workspace": &workspace,
            }),
        );
        let agent_id = created["agent"]["id"].as_str().unwrap().to_owned();
        wait_for_agent_pi(&axod, &agent_id);

        let prompted = mcp.ok(
            "agents_prompt",
            json!({
                "agentId": &agent_id,
                "requestId": "restart-prompt-req-01",
                "text": "survive restart",
            }),
        );
        let sub_id = prompted["submission"]["id"].as_str().unwrap().to_owned();
        let settled = mcp.ok(
            "agents_submission",
            json!({
                "agentId": &agent_id,
                "submissionId": &sub_id,
                "waitMs": 10_000,
            }),
        );
        assert_eq!(settled["submission"]["state"], "completed", "{settled}");
        (agent_id, sub_id)
    };

    // Restart axod on the same home & database
    axod.restart();

    let mut mcp = UnboundMcp::start(&axod);
    // 1. Submission is still readable with its reply
    let fetched = mcp.ok(
        "agents_submission",
        json!({
            "agentId": &agent_id,
            "submissionId": &sub_id,
        }),
    );
    assert_eq!(fetched["submission"]["state"], "completed", "{fetched}");
    let reply = fetched["submission"]["reply"]["text"].as_str().unwrap();
    assert!(
        reply.starts_with("Done: [From a local program]") && reply.ends_with("survive restart"),
        "{fetched}"
    );

    // 2. Replaying the same create idempotencyKey after restart returns created=false with same id
    let replay = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "restart-create-key-01",
            "harness": "pi",
            "name": "persistent",
            "workspace": &workspace,
        }),
    );
    assert_eq!(replay["created"], false, "{replay}");
    assert_eq!(replay["agent"]["id"], agent_id, "{replay}");
}

#[test]
fn killing_axod_mid_turn_settles_submission_from_transcript_on_restart() {
    let mut axod = Axod::with(Options {
        env: vec![("AXO_FAKE_PI_TURN_MS".into(), "600".into())],
        ..Options::default()
    });
    let workspace = axod.home().display().to_string();

    let (agent_id, sub_id) = {
        let mut mcp = UnboundMcp::start(&axod);
        let created = mcp.ok(
            "agents_create",
            json!({
                "idempotencyKey": "mid-turn-kill-agent-01",
                "harness": "pi",
                "name": "mid-turn",
                "workspace": &workspace,
            }),
        );
        let agent_id = created["agent"]["id"].as_str().unwrap().to_owned();
        wait_for_agent_pi(&axod, &agent_id);

        let prompted = mcp.ok(
            "agents_prompt",
            json!({
                "agentId": &agent_id,
                "requestId": "mid-turn-kill-req-0001",
                "text": "finish while axod restarts",
            }),
        );
        let sub_id = prompted["submission"]["id"].as_str().unwrap().to_owned();
        // Wait briefly so Pi has received the command and is actively running its 600ms turn,
        // BEFORE it writes the assistant reply.
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while std::time::Instant::now() < deadline {
            if axod.pi_log().contains("SENT:") {
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        (agent_id, sub_id)
    };

    // Restart axod mid-turn; fake_pi finishes writing its transcript entry independently or
    // exits cleanly, and startup reconciliation settles the open submission from the transcript.
    axod.restart();

    let mut mcp = UnboundMcp::start(&axod);
    let settled = mcp.ok(
        "agents_submission",
        json!({
            "agentId": &agent_id,
            "submissionId": &sub_id,
            "waitMs": 5_000,
        }),
    );
    let state = settled["submission"]["state"].as_str().unwrap();
    assert!(
        matches!(state, "completed" | "cancelled" | "failed" | "dropped"),
        "expected terminal state after restart reconciliation, got: {settled}"
    );
    if state == "completed" {
        let reply = settled["submission"]["reply"]["text"].as_str().unwrap();
        assert!(
            reply.contains("finish while axod restarts") || reply == "Done: resumed",
            "expected original or resumed turn reply, got: {settled}"
        );
    }
}

#[test]
fn cancel_history_delete_and_session_ownership_attenuation_work_end_to_end() {
    let axod = Axod::with(Options {
        env: vec![("AXO_FAKE_PI_TEST_COMMANDS".into(), "1".into())],
        ..Options::default()
    });
    let sub_dir = axod.home().join("child-dir");
    std::fs::create_dir_all(&sub_dir).unwrap();
    let workspace = axod.home().display().to_string();

    let mut mcp = UnboundMcp::start(&axod);

    // 1. Cancel semantics: queued dequeue, running stop, stale cancel, untargeted cancel.
    let created = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "p3-cancel-agent-00001",
            "harness": "pi",
            "name": "cancel-worker",
            "workspace": &workspace,
        }),
    );
    let agent_id = created["agent"]["id"].as_str().unwrap().to_owned();
    wait_for_agent_pi(&axod, &agent_id);

    let s1 = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "p3-cancel-hold-s1-001",
            "text": "[hold] first turn",
            "delivery": "followUp",
        }),
    )["submission"]
        .clone();
    let s1_id = s1["id"].as_str().unwrap().to_owned();

    // Wait until s1 is running.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        let st = mcp.ok(
            "agents_submission",
            json!({ "agentId": &agent_id, "submissionId": &s1_id }),
        );
        if st["submission"]["state"] == "running" {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }

    let s2 = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "p3-cancel-queued-s2-1",
            "text": "queued-cancel-me",
            "delivery": "followUp",
        }),
    )["submission"]
        .clone();
    let s2_id = s2["id"].as_str().unwrap().to_owned();

    // Cancel queued s2: MUST NOT stop running s1.
    let cancel_q = mcp.ok(
        "agents_cancel",
        json!({ "agentId": &agent_id, "submissionId": &s2_id }),
    );
    assert_eq!(cancel_q["stopped"], true, "{cancel_q}");
    assert_eq!(cancel_q["submission"]["state"], "cancelled", "{cancel_q}");
    let s1_still_running = mcp.ok(
        "agents_submission",
        json!({ "agentId": &agent_id, "submissionId": &s1_id }),
    );
    assert_eq!(
        s1_still_running["submission"]["state"], "running",
        "{s1_still_running}"
    );

    // Cancel running s1.
    let cancel_r = mcp.ok(
        "agents_cancel",
        json!({ "agentId": &agent_id, "submissionId": &s1_id }),
    );
    assert_eq!(cancel_r["stopped"], true, "{cancel_r}");
    assert_eq!(cancel_r["submission"]["state"], "cancelled", "{cancel_r}");

    // Start s3 (held) + queue s4; stale cancel on s1 MUST NOT stop s3!
    let s3_id = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "p3-cancel-hold-s3-001",
            "text": "[hold] third turn",
            "delivery": "followUp",
        }),
    )["submission"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        let st = mcp.ok(
            "agents_submission",
            json!({ "agentId": &agent_id, "submissionId": &s3_id }),
        );
        if st["submission"]["state"] == "running" {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    let stale = mcp.ok(
        "agents_cancel",
        json!({ "agentId": &agent_id, "submissionId": &s1_id }),
    );
    assert_eq!(stale["stopped"], false, "{stale}");
    assert_eq!(
        mcp.ok(
            "agents_submission",
            json!({ "agentId": &agent_id, "submissionId": &s3_id })
        )["submission"]["state"],
        "running"
    );

    let s4_id = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "p3-cancel-queued-s4-1",
            "text": "[tool] after untargeted cancel",
            "delivery": "followUp",
        }),
    )["submission"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Untargeted cancel stops s3 and lets s4 run to completion with tool_call/tool_result!
    let untargeted = mcp.ok("agents_cancel", json!({ "agentId": &agent_id }));
    assert_eq!(untargeted["stopped"], true, "{untargeted}");
    assert_eq!(
        mcp.ok(
            "agents_submission",
            json!({ "agentId": &agent_id, "submissionId": &s3_id, "waitMs": 5_000 })
        )["submission"]["state"],
        "cancelled"
    );
    assert_eq!(
        mcp.ok(
            "agents_submission",
            json!({ "agentId": &agent_id, "submissionId": &s4_id, "waitMs": 10_000 })
        )["submission"]["state"],
        "completed"
    );

    // 2. History pagination (forward == backward) + tool_call/tool_result + submissionId tagging.
    let mut forward_ids = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..20 {
        let mut args = json!({ "agentId": &agent_id, "from": "start", "limit": 2 });
        if let Some(c) = &cursor {
            args["cursor"] = json!(c);
        }
        let page = mcp.ok("agents_history", args);
        for item in page["items"].as_array().unwrap() {
            forward_ids.push(item["id"].as_str().unwrap().to_owned());
        }
        cursor = page.get("nextCursor").and_then(Value::as_str).map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    let mut backward_pages: Vec<Vec<String>> = Vec::new();
    cursor = None;
    for _ in 0..20 {
        let mut args = json!({ "agentId": &agent_id, "from": "end", "limit": 2 });
        if let Some(c) = &cursor {
            args["cursor"] = json!(c);
        }
        let page = mcp.ok("agents_history", args);
        backward_pages.insert(
            0,
            page["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|i| i["id"].as_str().unwrap().to_owned())
                .collect(),
        );
        cursor = page.get("nextCursor").and_then(Value::as_str).map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    let backward_ids: Vec<String> = backward_pages.into_iter().flatten().collect();
    assert_eq!(forward_ids, backward_ids);

    let full_history = mcp.ok(
        "agents_history",
        json!({ "agentId": &agent_id, "from": "start", "limit": 50 }),
    );
    let items = full_history["items"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|i| i["kind"] == "user" && i["submissionId"] == s4_id),
        "expected user item tagged with s4 submissionId: {full_history}"
    );
    let tool_call = items.iter().find(|i| i["kind"] == "tool_call").unwrap();
    let tool_result = items.iter().find(|i| i["kind"] == "tool_result").unwrap();
    assert_eq!(tool_call["tool"]["callId"], tool_result["tool"]["callId"]);

    // 3. Delete (archive): drops queued submissions, keeps history readable, rejects prompts with archived, remembers idempotencyKey.
    let _hold = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "p3-archive-hold-0001",
            "text": "[hold] archive while queued",
            "delivery": "followUp",
        }),
    );
    let q_drop_id = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "p3-archive-queued-01",
            "text": "will be dropped on archive",
            "delivery": "followUp",
        }),
    )["submission"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let archived = mcp.ok(
        "agents_delete",
        json!({ "agentId": &agent_id, "mode": "archive" }),
    );
    assert_eq!(archived["agent"]["status"], "archived", "{archived}");
    // Idempotent second archive
    let archived_again = mcp.ok(
        "agents_delete",
        json!({ "agentId": &agent_id, "mode": "archive" }),
    );
    assert_eq!(archived_again["agent"]["status"], "archived");
    // Queued submission dropped
    assert_eq!(
        mcp.ok(
            "agents_submission",
            json!({ "agentId": &agent_id, "submissionId": &q_drop_id })
        )["submission"]["state"],
        "dropped"
    );
    // History stays readable; prompt rejected with `archived`; create idempotency key remembered!
    assert!(
        !mcp.ok("agents_history", json!({ "agentId": &agent_id, "from": "start" }))["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        mcp.err_code(
            "agents_prompt",
            json!({ "agentId": &agent_id, "requestId": "p3-after-archive-001", "text": "too late" })
        ),
        "archived"
    );
    let replay = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "p3-cancel-agent-00001",
            "harness": "pi",
            "name": "cancel-worker",
            "workspace": &workspace,
        }),
    );
    assert_eq!(replay["created"], false, "{replay}");
    assert_eq!(replay["agent"]["id"], agent_id, "{replay}");

    // 4. Session ownership & child attenuation (§10.1 & §10.2).
    let sess_a = axod.ok(
        "axo.session.create",
        json!({ "folder": sub_dir.display().to_string() }),
    );
    let sess_a_id = sess_a["id"].as_str().unwrap().to_owned();
    let sess_b = axod.ok(
        "axo.session.create",
        json!({ "folder": sub_dir.display().to_string() }),
    );
    let sess_b_id = sess_b["id"].as_str().unwrap().to_owned();
    let mut mcp_a = support::Mcp::start(&axod, &sess_a_id);
    let mut mcp_b = support::Mcp::start(&axod, &sess_b_id);

    // Session A cannot see agents it did not create (returns unknownAgent, never forbidden).
    let hidden = mcp_a.tool("agents_get", json!({ "agentId": &agent_id }));
    assert_eq!(hidden["isError"], true, "{hidden}");
    assert_eq!(
        hidden["structuredContent"]["error"]["code"], "unknownAgent",
        "{hidden}"
    );

    // Session A CAN create a child inside its own folder, CANNOT escape to parent folder!
    let escaped = mcp_a.tool(
        "agents_create",
        json!({
            "idempotencyKey": "p3-escape-attempt-01",
            "harness": "pi",
            "workspace": &workspace,
        }),
    );
    assert_eq!(escaped["isError"], true, "{escaped}");
    assert_eq!(
        escaped["structuredContent"]["error"]["code"], "forbidden",
        "{escaped}"
    );

    let child = mcp_a.ok(
        "agents_create",
        json!({
            "idempotencyKey": "p3-child-in-subdir-1",
            "harness": "pi",
            "workspace": sub_dir.display().to_string(),
        }),
    );
    let child_id = child["agent"]["id"].as_str().unwrap().to_owned();

    // Session B CANNOT see Session A's child!
    let b_snoop = mcp_b.tool("agents_get", json!({ "agentId": &child_id }));
    assert_eq!(b_snoop["isError"], true, "{b_snoop}");
    assert_eq!(
        b_snoop["structuredContent"]["error"]["code"], "unknownAgent",
        "{b_snoop}"
    );
    let b_list = mcp_b.ok("agents_list", json!({}));
    assert!(
        !b_list["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == child_id),
        "{b_list}"
    );
}

#[test]
fn mcp_2026_discover_and_tasks_extension_work_end_to_end() {
    let axod = Axod::with(Options {
        env: vec![("AXO_FAKE_PI_TEST_COMMANDS".into(), "1".into())],
        ..Options::default()
    });
    let workspace = axod.home().display().to_string();
    let mut mcp = UnboundMcp::start(&axod);

    // 1. Verify MCP 2026-07-28 `server/discover` declares both extensions under `capabilities.extensions`.
    let discovered = mcp.request(
        "server/discover",
        json!({
            "protocolVersion": "2026-07-28",
            "capabilities": { "extensions": { "io.modelcontextprotocol/tasks": {} } },
            "clientInfo": { "name": "phase4-test", "version": "1" }
        }),
    );
    assert_eq!(discovered["result"]["protocolVersion"], "2026-07-28", "{discovered}");
    let exts = &discovered["result"]["capabilities"]["extensions"];
    assert!(exts["dev.leostera.mcp/managed-agents"].is_object(), "{discovered}");
    assert!(exts["io.modelcontextprotocol/tasks"].is_object(), "{discovered}");

    // 2. Verify MCP 2025-06-18 `initialize` also declares both under `capabilities.experimental`.
    let exp = &mcp.init_result["capabilities"]["experimental"];
    assert!(exp["dev.leostera.mcp/managed-agents"].is_object());
    assert!(exp["io.modelcontextprotocol/tasks"].is_object());

    // 3. Create an agent and send a held prompt as an MCP Task (`task: {}`).
    let created = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "p4-tasks-agent-000001",
            "harness": "pi",
            "name": "tasks-worker",
            "workspace": &workspace,
        }),
    );
    let agent_id = created["agent"]["id"].as_str().unwrap().to_owned();
    wait_for_agent_pi(&axod, &agent_id);

    let task_resp = mcp.request(
        "tools/call",
        json!({
            "name": "agents_prompt",
            "arguments": {
                "agentId": &agent_id,
                "requestId": "p4-task-prompt-req-01",
                "text": "[hold] task turn",
                "delivery": "followUp",
            },
            "task": {},
        }),
    );
    assert_eq!(task_resp["result"]["resultType"], "task", "{task_resp}");
    let task_id = task_resp["result"]["taskId"].as_str().unwrap().to_owned();
    assert_eq!(task_resp["result"]["status"], "working", "{task_resp}");

    // 4. `tasks/get` reports working; `tasks/list` includes it.
    let got = mcp.request("tasks/get", json!({ "taskId": &task_id }));
    assert_eq!(got["result"]["resultType"], "task", "{got}");
    assert_eq!(got["result"]["status"], "working", "{got}");

    let listed = mcp.request("tasks/list", json!({ "limit": 20 }));
    assert!(
        listed["result"]["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["taskId"] == task_id),
        "{listed}"
    );

    // 5. `tasks/cancel` cancels the underlying submission and returns a completed task with `cancelled` submission.
    let cancelled = mcp.request("tasks/cancel", json!({ "taskId": &task_id }));
    assert_eq!(cancelled["result"]["resultType"], "complete", "{cancelled}");
    assert_eq!(cancelled["result"]["status"], "completed", "{cancelled}");
    assert_eq!(
        cancelled["result"]["result"]["structuredContent"]["submission"]["state"],
        "cancelled",
        "{cancelled}"
    );
}

#[test]
fn multi_harness_capabilities_and_delivery_enforcement() {
    use std::os::unix::fs::PermissionsExt;

    let stub_dir = support::fresh_directory("claude-stub");
    let claude_stub = stub_dir.join("claude");
    std::fs::write(
        &claude_stub,
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"2.1.0\"; exit 0; fi\nsleep 60\n",
    )
    .unwrap();
    std::fs::set_permissions(&claude_stub, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut options = support::Options::default();
    options.env.push((
        "AXO_CLAUDE_CODE_EXECUTABLE".to_owned(),
        claude_stub.display().to_string(),
    ));
    options.env.push((
        "AXO_CODEX_EXECUTABLE".to_owned(),
        stub_dir.join("missing-codex").display().to_string(),
    ));

    let axod = Axod::with(options);
    let workspace = axod.home().display().to_string();
    let mut mcp = UnboundMcp::start(&axod);

    // 1. server/discover advertises Pi, Codex, OpenCode, and Claude Code with exact deliveries.
    let discovered = mcp.request(
        "server/discover",
        json!({
            "protocolVersion": "2026-07-28",
            "capabilities": {},
            "clientInfo": { "name": "phase6-test", "version": "1" }
        }),
    );
    let harnesses = discovered["result"]["capabilities"]["extensions"]
        ["dev.leostera.mcp/managed-agents"]["harnesses"]
        .as_array()
        .expect("harnesses array");
    let find_deliveries = |id: &str| -> Vec<String> {
        harnesses
            .iter()
            .find(|h| h["id"] == id)
            .unwrap_or_else(|| panic!("missing harness {id} in {harnesses:?}"))["deliveries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect()
    };
    assert_eq!(find_deliveries("pi"), vec!["followUp", "steer", "turn", "interrupt"]);
    assert_eq!(find_deliveries("codex"), vec!["followUp", "steer", "turn", "interrupt"]);
    assert_eq!(find_deliveries("opencode"), vec!["followUp", "steer", "turn", "interrupt"]);
    assert_eq!(find_deliveries("claude-code"), vec!["followUp", "turn"]);

    // 2. Requesting a declared harness whose binary is missing returns `agentUnavailable`.
    let missing_code = mcp.err_code(
        "agents_create",
        json!({
            "idempotencyKey": "p6-missing-codex-0001",
            "harness": "codex",
            "workspace": &workspace,
        }),
    );
    assert_eq!(missing_code, "agentUnavailable");

    // 3. Creating a claude-code agent succeeds and reports harness = "claude-code".
    let created = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "p6-claude-agent-00001",
            "harness": "claude-code",
            "name": "claude-worker",
            "workspace": &workspace,
        }),
    );
    assert_eq!(created["agent"]["harness"], "claude-code", "{created}");
    let agent_id = created["agent"]["id"].as_str().unwrap().to_owned();

    // 4. Unsupported deliveries (`steer`, `interrupt`) on claude-code are refused with `unsupported`
    //    and NEVER recorded in the submissions ledger.
    let steer_code = mcp.err_code(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "p6-unsupported-req-01",
            "text": "try steering claude",
            "delivery": "steer",
        }),
    );
    assert_eq!(steer_code, "unsupported");

    let interrupt_code = mcp.err_code(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "p6-unsupported-req-01",
            "text": "try interrupting claude",
            "delivery": "interrupt",
        }),
    );
    assert_eq!(interrupt_code, "unsupported");

    let _ = std::fs::remove_dir_all(&stub_dir);
}

#[test]
fn torn_non_utf8_transcript_and_crash_restart_preserve_history_and_reconciliation() {
    let mut axod = Axod::start();
    let workspace = axod.home().display().to_string();

    let (agent_id, first_sub_id) = {
        let mut mcp = UnboundMcp::start(&axod);
        let created = mcp.ok(
            "agents_create",
            json!({
                "idempotencyKey": "tear-transcript-agent-1",
                "harness": "pi",
                "name": "tear-worker",
                "workspace": &workspace,
            }),
        );
        let agent_id = created["agent"]["id"].as_str().unwrap().to_owned();
        wait_for_agent_pi(&axod, &agent_id);

        let p1 = mcp.ok(
            "agents_prompt",
            json!({
                "agentId": &agent_id,
                "requestId": "tear-req-1",
                "text": "before tear",
                "delivery": "turn",
            }),
        );
        let sub_id = p1["submission"]["id"].as_str().unwrap().to_owned();
        let done = mcp.ok(
            "agents_submission",
            json!({ "agentId": &agent_id, "submissionId": &sub_id, "waitMs": 10_000 }),
        );
        assert_eq!(done["submission"]["state"], "completed", "{done}");
        (agent_id, sub_id)
    };

    // Locate the actual transcript path from axod before crashing it.
    let sessions = axod.call("axo.session.list", json!({})).unwrap();
    let transcript = sessions["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == agent_id)
        .and_then(|s| s["piSessionFile"].as_str())
        .map(std::path::PathBuf::from)
        .expect("piSessionFile must exist on session record");

    // Simulate a violent crash mid-write: kill axod, append invalid UTF-8 + half-written JSON
    // directly into the agent's transcript file, then restart axod!
    axod.crash();
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&transcript)
            .expect("transcript file must exist");
        f.write_all(b"\xff\xfe{\"type\":\"message\",\"broken\":\n{\"type\":\"message\",\"trunc")
            .unwrap();
        f.write_all(b"\n").unwrap();
    }

    axod.restart();
    wait_for_agent_pi(&axod, &agent_id);

    let mut mcp = UnboundMcp::start(&axod);

    // 1. Pre-tear submission replay still returns completed with the exact same ID.
    let replay = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "tear-req-1",
            "text": "before tear",
            "delivery": "turn",
        }),
    );
    assert_eq!(replay["duplicate"], true, "{replay}");
    assert_eq!(replay["submission"]["id"], first_sub_id);

    // 2. A fresh post-tear turn AFTER the invalid UTF-8 line MUST still be visible to both
    //    SubmissionTracker (settles to `completed`) and `agents_history`!
    let p2 = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "tear-req-2",
            "text": "after torn bytes",
            "delivery": "turn",
        }),
    );
    let sub2_id = p2["submission"]["id"].as_str().unwrap().to_owned();
    let settled2 = mcp.ok(
        "agents_submission",
        json!({ "agentId": &agent_id, "submissionId": &sub2_id, "waitMs": 10_000 }),
    );
    assert_eq!(settled2["submission"]["state"], "completed", "{settled2}");
    let reply2 = settled2["submission"]["reply"]["text"].as_str().unwrap();
    assert!(reply2.contains("after torn bytes"), "{settled2}");

    let hist = mcp.ok(
        "agents_history",
        json!({ "agentId": &agent_id, "from": "start", "limit": 20 }),
    );
    let texts: Vec<&str> = hist["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|i| i["text"].as_str())
        .collect();
    assert!(
        texts.iter().any(|t| t.contains("before tear"))
            && texts.iter().any(|t| t.contains("after torn bytes")),
        "history must include turns both before and after torn bytes: {texts:?}"
    );
}

#[test]
fn sessions_extension_end_to_end_lifecycle_and_algebra() {
    let axod = Axod::start();
    let mut mcp = UnboundMcp::start(&axod);

    // 1. Capability advertisement (`dev.leostera.mcp/sessions`).
    let caps = &mcp.init_result["capabilities"]["experimental"]["dev.leostera.mcp/sessions"];
    assert!(caps.is_object(), "missing sessions capability: {}", mcp.init_result);
    assert_eq!(caps["operations"]["fork"], true);
    assert_eq!(caps["operations"]["merge"], true);
    assert_eq!(caps["operations"]["rebase"], true);
    assert_eq!(caps["operations"]["redact"], true);
    assert_eq!(caps["operations"]["translate"], true);
    assert_eq!(caps["operations"]["search"], true);

    // 2. Create a log-only session idempotently (with initial entries + labels).
    let created = mcp.ok(
        "sessions_create",
        json!({
            "idempotencyKey": "sess-create-0001",
            "name": "Auth investigation",
            "labels": { "repo": "axo", "area": "auth" },
            "entries": [
                { "kind": "user", "text": "Investigate OAuth token sk_live_SECRET123" },
                { "kind": "assistant", "text": "Checking OAuth callback handler." }
            ]
        }),
    );
    let sid = created["session"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["session"]["head"], 2);
    assert_eq!(created["session"]["status"], "active");
    assert_eq!(created["session"]["labels"]["repo"], "axo");

    // Idempotent replay returns duplicate: true with identical session ID.
    let replay = mcp.ok(
        "sessions_create",
        json!({
            "idempotencyKey": "sess-create-0001",
            "name": "Auth investigation",
            "labels": { "repo": "axo", "area": "auth" },
            "entries": [
                { "kind": "user", "text": "Investigate OAuth token sk_live_SECRET123" },
                { "kind": "assistant", "text": "Checking OAuth callback handler." }
            ]
        }),
    );
    assert_eq!(replay["duplicate"], true);
    assert_eq!(replay["session"]["id"], sid);

    // Same key with different payload -> idempotencyConflict.
    let conflict = mcp.err_code(
        "sessions_create",
        json!({
            "idempotencyKey": "sess-create-0001",
            "name": "Different name"
        }),
    );
    assert_eq!(conflict, "idempotencyConflict");

    // 3. Append with CAS expectedHead + conflict + idempotent replay.
    let bad_cas = mcp.err_code(
        "sessions_append",
        json!({
            "sessionId": &sid,
            "requestId": "sess-append-badcas",
            "expectedHead": 0,
            "entries": [{ "kind": "notice", "text": "should fail" }]
        }),
    );
    assert_eq!(bad_cas, "headConflict");

    let appended = mcp.ok(
        "sessions_append",
        json!({
            "sessionId": &sid,
            "requestId": "sess-append-0001",
            "expectedHead": 2,
            "entries": [
                {
                    "kind": "tool_result",
                    "tool": {
                        "callId": "call_1",
                        "name": "bash",
                        "output": "TOKEN=sk_live_SECRET123",
                        "isError": false
                    }
                },
                { "kind": "notice", "text": "Root cause isolated in PKCE verifier." }
            ]
        }),
    );
    assert_eq!(appended["session"]["head"], 4);
    assert_eq!(appended["appended"].as_array().unwrap().len(), 2);

    // 4. Read forward & backward with kind filter & pagination.
    let page1 = mcp.ok(
        "sessions_read",
        json!({ "sessionId": &sid, "from": "start", "limit": 2 }),
    );
    assert_eq!(page1["head"], 4);
    assert_eq!(page1["items"].as_array().unwrap().len(), 2);
    assert_eq!(page1["items"][0]["seq"], 1);
    assert_eq!(page1["items"][1]["seq"], 2);
    let cursor = page1["nextCursor"].as_str().unwrap().to_owned();
    let page2 = mcp.ok(
        "sessions_read",
        json!({ "sessionId": &sid, "from": "start", "limit": 2, "cursor": cursor }),
    );
    assert_eq!(page2["items"][0]["seq"], 3);
    assert_eq!(page2["items"][1]["seq"], 4);
    assert!(page2.get("nextCursor").is_none());

    // 5. Fork at seq 2 (non-destructive).
    let forked = mcp.ok(
        "sessions_fork",
        json!({
            "idempotencyKey": "sess-fork-0001",
            "sourceSessionId": &sid,
            "atSeq": 2,
            "name": "Auth fork",
            "labels": { "branch": "alt" }
        }),
    );
    let fork_id = forked["session"]["id"].as_str().unwrap().to_owned();
    assert_eq!(forked["session"]["head"], 2);
    assert_eq!(forked["session"]["parent"]["sessionId"], sid);
    assert_eq!(forked["session"]["parent"]["atSeq"], 2);
    assert_eq!(forked["session"]["parent"]["relation"], "fork");

    // Append to fork and merge back into original with append + provenance.
    mcp.ok(
        "sessions_append",
        json!({
            "sessionId": &fork_id,
            "requestId": "fork-append-0001",
            "expectedHead": 2,
            "entries": [{ "kind": "assistant", "text": "Alternative fix using constant-time compare." }]
        }),
    );
    let merged = mcp.ok(
        "sessions_merge",
        json!({
            "requestId": "sess-merge-0001",
            "targetSessionId": &sid,
            "sourceSessionId": &fork_id,
            "fromSeq": 3,
            "throughSeq": 3,
            "expectedHead": 4,
            "strategy": "append"
        }),
    );
    assert_eq!(merged["session"]["head"], 5);
    assert_eq!(merged["appended"][0]["provenance"]["sourceSessionId"], fork_id);
    assert_eq!(merged["appended"][0]["provenance"]["sourceSeq"], 3);

    // 6. Rebase fork's seq 3 onto an empty base session.
    let base = mcp.ok(
        "sessions_create",
        json!({
            "idempotencyKey": "sess-base-0001",
            "name": "Clean base",
            "entries": [{ "kind": "user", "text": "Base prompt" }]
        }),
    );
    let base_id = base["session"]["id"].as_str().unwrap().to_owned();
    let rebased = mcp.ok(
        "sessions_rebase",
        json!({
            "idempotencyKey": "sess-rebase-0001",
            "sourceSessionId": &fork_id,
            "ontoSessionId": &base_id,
            "ontoSeq": 1,
            "fromSeq": 3,
            "throughSeq": 3
        }),
    );
    let rebase_id = rebased["session"]["id"].as_str().unwrap().to_owned();
    assert_eq!(rebased["session"]["head"], 2);
    assert_eq!(rebased["session"]["parent"]["relation"], "rebase");
    assert_eq!(rebased["session"]["parent"]["ontoSessionId"], base_id);

    // 7. Redact original session non-destructively (strip pattern + tool output + tombstone).
    let redacted = mcp.ok(
        "sessions_redact",
        json!({
            "idempotencyKey": "sess-redact-0001",
            "sourceSessionId": &sid,
            "rules": {
                "omitSeqs": [4],
                "stripToolOutputs": true,
                "stripPatterns": ["sk_live_SECRET123"],
                "replaceWithTombstones": true
            }
        }),
    );
    let redacted_id = redacted["session"]["id"].as_str().unwrap().to_owned();
    assert_eq!(redacted["session"]["parent"]["relation"], "redact");
    assert!(redacted["redactedCount"].as_u64().unwrap() >= 3);
    let redacted_entries = mcp.ok(
        "sessions_read",
        json!({ "sessionId": &redacted_id, "from": "start", "limit": 20 }),
    );
    let r_items = redacted_entries["items"].as_array().unwrap();
    assert!(!r_items[0]["text"].as_str().unwrap().contains("sk_live_SECRET123"));
    assert_eq!(r_items[2]["tool"]["output"], "[REDACTED]");
    assert_eq!(r_items[3]["kind"], "redacted");
    // Source session remains untouched!
    let orig_check = mcp.ok(
        "sessions_read",
        json!({ "sessionId": &sid, "from": "start", "limit": 2 }),
    );
    assert!(orig_check["items"][0]["text"].as_str().unwrap().contains("sk_live_SECRET123"));

    // 8. Translate into canonical, markdown, and reject unknown format.
    let canonical = mcp.ok(
        "sessions_translate",
        json!({ "sessionId": &sid, "targetFormat": "canonical" }),
    );
    assert_eq!(canonical["lossy"], false);
    assert_eq!(canonical["entryCount"], 5);
    assert!(canonical["digest"].as_str().unwrap().starts_with("sha256:"));

    let md = mcp.ok(
        "sessions_translate",
        json!({ "sessionId": &sid, "targetFormat": "markdown" }),
    );
    assert_eq!(md["lossy"], true);
    assert!(md["content"].as_str().unwrap().contains("PKCE verifier"));

    let bad_fmt = mcp.err_code(
        "sessions_translate",
        json!({ "sessionId": &sid, "targetFormat": "unknown-fmt" }),
    );
    assert_eq!(bad_fmt, "unsupportedFormat");

    // 9. Search across sessions & list by label / parentSessionId.
    let found = mcp.ok(
        "sessions_search",
        json!({ "query": "constant-time" }),
    );
    assert!(found["matches"].as_array().unwrap().len() >= 2);

    let by_parent = mcp.ok(
        "sessions_list",
        json!({ "parentSessionId": &sid }),
    );
    let child_ids: Vec<&str> = by_parent["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|s| s["id"].as_str())
        .collect();
    assert!(child_ids.contains(&fork_id.as_str()));
    assert!(child_ids.contains(&redacted_id.as_str()));

    // 10. Archive stops appends while preserving reads & forks; erase removes completely.
    let archived = mcp.ok(
        "sessions_delete",
        json!({ "sessionId": &sid, "mode": "archive" }),
    );
    assert_eq!(archived["session"]["status"], "archived");
    let append_archived = mcp.err_code(
        "sessions_append",
        json!({
            "sessionId": &sid,
            "requestId": "sess-after-archive",
            "entries": [{ "kind": "user", "text": "nope" }]
        }),
    );
    assert_eq!(append_archived, "archived");

    let erased = mcp.ok(
        "sessions_delete",
        json!({ "sessionId": &rebase_id, "mode": "erase" }),
    );
    assert_eq!(erased["deleted"], true);
    let gone = mcp.err_code("sessions_get", json!({ "sessionId": &rebase_id }));
    assert_eq!(gone, "unknownSession");
}
