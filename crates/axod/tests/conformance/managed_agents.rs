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

    // 2. Unbound LocalUser server exposes ONLY managed-agents tools (no Session-only tools)
    let tools = mcp.tools();
    assert_eq!(
        tools,
        vec![
            "agents_list",
            "agents_get",
            "agents_create",
            "agents_prompt",
            "agents_submission",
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
        matches!(state, "completed" | "failed" | "dropped"),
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
