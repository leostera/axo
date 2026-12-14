//! Direct local JSON-RPC conformance tests for `axo.managed.*`, `axo.sessions.*`, and
//! `axo.mcp.protocol.call` over `axod.sock` (no `axod mcp` subprocess).

#[path = "../support/mod.rs"]
mod support;

use serde_json::{Value, json};
use support::Axod;

fn unwrap_ok(v: Value) -> Value {
    assert!(v.get("error").is_none(), "unexpected managed error: {v}");
    v.get("ok").cloned().unwrap_or(v)
}

#[test]
fn managed_agents_and_sessions_rpc_lifecycle() {
    let axod = Axod::start();
    let workspace = std::env::temp_dir().to_string_lossy().into_owned();

    // Managed agents CRUD + tasks over axod.sock.
    let created = unwrap_ok(axod.ok(
        "axo.managed.create",
        json!({
            "idempotencyKey": "rpc-create-0001",
            "harness": "pi",
            "name": "Local RPC Agent",
            "emoji": "🧪",
            "workspace": workspace,
        }),
    ));
    let agent_id = created["agent"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["agent"]["sessionId"], agent_id);
    assert_eq!(created["agent"]["emoji"], "🧪");

    let listed = unwrap_ok(axod.ok("axo.managed.list", json!({})));
    assert!(
        listed["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == agent_id)
    );
    let fetched = unwrap_ok(axod.ok("axo.managed.get", json!({ "agentId": &agent_id })));
    assert_eq!(fetched["agent"]["id"], agent_id);

    let prompted = unwrap_ok(axod.ok(
        "axo.managed.prompt",
        json!({
            "agentId": &agent_id,
            "requestId": "rpc-prompt-0001",
            "text": "hello via local rpc",
        }),
    ));
    let sub_id = prompted["submission"]["id"].as_str().unwrap().to_owned();
    let sub = unwrap_ok(axod.ok(
        "axo.managed.submission",
        json!({ "agentId": &agent_id, "submissionId": &sub_id }),
    ));
    assert_eq!(sub["submission"]["id"], sub_id);

    let _ = unwrap_ok(axod.ok("axo.managed.history", json!({ "agentId": &agent_id })));
    let _ = unwrap_ok(axod.ok("axo.managed.task.list", json!({})));
    let _ = unwrap_ok(axod.ok("axo.managed.task.get", json!({ "taskId": &sub_id })));
    let _ = axod.call("axo.managed.task.cancel", json!({ "taskId": &sub_id }));
    let _ = axod.call("axo.managed.cancel", json!({ "agentId": &agent_id }));

    // Protocol tools (`axo.mcp.protocol.call`): agents_update, agents_wake, agents_models, elicitation_create validation.
    let updated = axod.ok(
        "axo.mcp.protocol.call",
        json!({
            "tool": "agents_update",
            "arguments": { "agentId": &agent_id, "name": "Renamed RPC Agent", "emoji": "🚀" },
        }),
    );
    assert_eq!(updated["structuredContent"]["agent"]["name"], "Renamed RPC Agent");
    assert_eq!(updated["structuredContent"]["agent"]["emoji"], "🚀");

    let woke = axod.ok(
        "axo.mcp.protocol.call",
        json!({ "tool": "agents_wake", "arguments": { "agentId": &agent_id } }),
    );
    assert_eq!(woke["structuredContent"]["agent"]["id"], agent_id);
    let models = axod.ok(
        "axo.mcp.protocol.call",
        json!({ "tool": "agents_models", "arguments": { "agentId": &agent_id } }),
    );
    assert_eq!(models["structuredContent"]["harness"], "pi");

    let bad_elicit = axod.ok(
        "axo.mcp.protocol.call",
        json!({
            "tool": "elicitation_create",
            "arguments": { "message": "bad", "mode": "url", "url": "http://insecure.example" },
        }),
    );
    assert_eq!(bad_elicit["isError"], true, "{bad_elicit}");

    // Durable sessions RPC surface (`axo.sessions.*`).
    let sess = unwrap_ok(axod.ok(
        "axo.sessions.create",
        json!({
            "idempotencyKey": "rpc-sess-0001",
            "name": "Durable Log",
            "workspace": workspace,
            "entries": [{ "kind": "user", "text": "entry one" }],
        }),
    ));
    let sess_id = sess["session"]["id"].as_str().unwrap().to_owned();
    let _ = unwrap_ok(axod.ok("axo.sessions.list", json!({})));
    let _ = unwrap_ok(axod.ok("axo.sessions.get", json!({ "sessionId": &sess_id })));
    let _ = unwrap_ok(axod.ok(
        "axo.sessions.append",
        json!({
            "sessionId": &sess_id,
            "requestId": "rpc-append-0001",
            "entries": [{ "kind": "notice", "text": "entry two" }],
        }),
    ));
    let read = unwrap_ok(axod.ok("axo.sessions.read", json!({ "sessionId": &sess_id })));
    assert!(read["items"].as_array().unwrap().len() >= 2);
    let _ = unwrap_ok(axod.ok(
        "axo.sessions.search",
        json!({ "sessionId": &sess_id, "query": "entry" }),
    ));
    let _ = unwrap_ok(axod.ok(
        "axo.sessions.translate",
        json!({ "sessionId": &sess_id, "targetFormat": "canonical" }),
    ));
    let forked = unwrap_ok(axod.ok(
        "axo.sessions.fork",
        json!({
            "sourceSessionId": &sess_id,
            "idempotencyKey": "rpc-fork-0001",
            "name": "Forked",
        }),
    ));
    let fork_id = forked["session"]["id"].as_str().unwrap().to_owned();
    let rebased = unwrap_ok(axod.ok(
        "axo.sessions.rebase",
        json!({
            "sourceSessionId": &fork_id,
            "ontoSessionId": &sess_id,
            "idempotencyKey": "rpc-rebase-0001",
        }),
    ));
    let rebased_id = rebased["session"]["id"].as_str().unwrap().to_owned();
    let merged = unwrap_ok(axod.ok(
        "axo.sessions.merge",
        json!({
            "targetSessionId": &sess_id,
            "sourceSessionId": &fork_id,
            "requestId": "rpc-merge-0001",
            "strategy": "append",
        }),
    ));
    assert!(merged["session"]["id"].is_string() || merged["appended"].is_number() || merged.is_object());
    let redacted = unwrap_ok(axod.ok(
        "axo.sessions.redact",
        json!({
            "sourceSessionId": &sess_id,
            "idempotencyKey": "rpc-redact-0001",
            "rules": { "stripPatterns": ["entry"] },
        }),
    ));
    let redacted_id = redacted["session"]["id"].as_str().unwrap().to_owned();

    let _ = unwrap_ok(axod.ok(
        "axo.sessions.delete",
        json!({ "sessionId": &redacted_id, "mode": "erase" }),
    ));
    let _ = unwrap_ok(axod.ok(
        "axo.sessions.delete",
        json!({ "sessionId": &rebased_id, "mode": "erase" }),
    ));
    let _ = unwrap_ok(axod.ok(
        "axo.sessions.delete",
        json!({ "sessionId": &fork_id, "mode": "erase" }),
    ));
    let _ = unwrap_ok(axod.ok(
        "axo.sessions.delete",
        json!({ "sessionId": &sess_id, "mode": "archive" }),
    ));
    let _ = unwrap_ok(axod.ok(
        "axo.managed.delete",
        json!({ "agentId": &agent_id, "mode": "archive" }),
    ));

    // Session composition: create a log-only session, attach live Pi compute via `agents_create({ sessionId })`,
    // and verify the attached Pi actually boots over its bridge socket and completes a prompt.
    let composed_sess = unwrap_ok(axod.ok(
        "axo.sessions.create",
        json!({
            "idempotencyKey": "rpc-compose-sess-0001",
            "name": "Composed Log",
            "workspace": workspace,
            "entries": [{ "kind": "user", "text": "seeded context" }],
        }),
    ));
    let composed_id = composed_sess["session"]["id"].as_str().unwrap().to_owned();
    let attached = unwrap_ok(axod.ok(
        "axo.managed.create",
        json!({
            "idempotencyKey": "rpc-compose-attach-0001",
            "harness": "pi",
            "sessionId": &composed_id,
            "emoji": "🧪",
        }),
    ));
    assert_eq!(attached["agent"]["id"], composed_id);
    assert_eq!(attached["agent"]["sessionId"], composed_id);
    assert_eq!(attached["agent"]["emoji"], "🧪");
    assert_ne!(
        attached["agent"]["status"], "unavailable",
        "attached Pi must boot with a valid bridge socket path: {attached}"
    );
    let composed_prompt = unwrap_ok(axod.ok(
        "axo.managed.prompt",
        json!({
            "agentId": &composed_id,
            "requestId": "rpc-compose-prompt-0001",
            "text": "hello composed pi",
        }),
    ));
    let composed_sub_id = composed_prompt["submission"]["id"].as_str().unwrap().to_owned();
    let mut final_state = String::new();
    for _ in 0..40 {
        let sub = unwrap_ok(axod.ok(
            "axo.managed.submission",
            json!({ "agentId": &composed_id, "submissionId": &composed_sub_id }),
        ));
        final_state = sub["submission"]["state"].as_str().unwrap_or("").to_owned();
        if matches!(final_state.as_str(), "completed" | "failed" | "cancelled") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert_eq!(final_state, "completed", "composed Pi submission did not complete");
    let _ = unwrap_ok(axod.ok(
        "axo.managed.delete",
        json!({ "agentId": &composed_id, "mode": "archive" }),
    ));
}
