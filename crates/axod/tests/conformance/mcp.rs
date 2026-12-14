//! `axod mcp`, the MCP server Pi runs for its Session: every tool it offers, called the way an
//! agent calls it.

#[path = "../support/mod.rs"]
mod support;

use serde_json::{Value, json};
use support::{Axod, Mcp};

/// This file (and `managed_agents.rs`), to check that every offered tool is covered.
const THIS_FILE: &str = include_str!("mcp.rs");
const MANAGED_AGENTS_FILE: &str = include_str!("managed_agents.rs");

fn first_session(axod: &Axod) -> (Value, String) {
    let session = axod.new_session();
    let id = session["id"].as_str().unwrap().to_owned();
    (session, id)
}

#[test]
fn every_tool_axod_mcp_offers_is_called_here() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    let tools = mcp.tools();
    assert!(tools.len() >= 17, "{tools:?}");
    // Calls as rustfmt may lay them out: `ok(\n    "name"` reads as `ok("name"`.
    let compact = format!("{THIS_FILE}\n{MANAGED_AGENTS_FILE}")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace("( ", "(");
    let uncalled: Vec<&String> = tools
        .iter()
        .filter(|name| {
            let quoted = format!("\"{name}\"");
            !["ok(", "err(", "err_code(", "tool(", "send_tool("]
                .iter()
                .any(|call| compact.contains(&format!("{call}{quoted}")))
        })
        .collect();
    assert!(uncalled.is_empty(), "no test here calls: {uncalled:?}");
}

#[test]
fn an_unknown_session_is_refused_at_startup() {
    let axod = Axod::start();
    let refused = std::process::Command::new(support::axod_binary())
        .arg("mcp")
        .env("AXO_SOCKET", axod.socket())
        .env("AXO_SESSION_ID", "00000000-0000-4000-8000-000000000000")
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    assert!(!refused.status.success());
}

/// `axod mcp` serves a Session's tools only to that Session's own processes (RFD0073): started
/// elsewhere (here, by the test) for an open Session, it is refused, as it is from inside
/// another Session.
#[test]
fn only_a_sessions_own_processes_open_its_tools() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let (other, _) = first_session(&axod);
    let open = |socket: std::path::PathBuf| {
        std::process::Command::new(support::axod_binary())
            .arg("mcp")
            .env("HOME", axod.home())
            .env("AXO_SOCKET", socket)
            .env("AXO_SESSION_ID", &id)
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap()
    };
    let outside = open(axod.socket());
    assert!(!outside.status.success());
    assert!(
        String::from_utf8_lossy(&outside.stderr).contains("acts only as itself"),
        "{}",
        String::from_utf8_lossy(&outside.stderr)
    );
    let from_another = open(axod.agent_socket(other["id"].as_str().unwrap()));
    assert!(!from_another.status.success());
    // Its own Pi's process opens it; stdin is closed, so it ends as soon as it has opened.
    assert!(open(axod.agent_socket(&id)).status.success());
}

#[test]
fn an_agent_finds_itself_and_lists_its_child_agents() {
    let axod = Axod::start();
    let (session, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    let me = mcp.ok("whoami", json!({}));
    assert_eq!(me["sessionId"], session["id"]);
    assert_eq!(me["folder"], session["folder"]);
    assert_eq!(
        me["session"]["piSessionFile"], session["piSessionFile"],
        "{me}"
    );

    // Session sees only agents it created (§10.1): initially empty.
    let listed = mcp.ok("agents_list", json!({}));
    assert_eq!(listed["agents"].as_array().unwrap().len(), 0, "{listed}");
    assert_eq!(mcp.close().code(), Some(0));
}

#[test]
fn agent_timer_helpers_use_own_identity_and_outlive_the_mcp_connection() {
    let axod = Axod::start();
    let (session, id) = first_session(&axod);
    axod.wait_for_pi(&session);
    let (_, other) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    let mut another = Mcp::start(&axod, &other);
    assert_eq!(mcp.ok("self", json!({}))["sessionId"], json!(id));
    for args in [
        json!({"text":"bad","delayMs":0}),
        json!({"text":"bad","delayMs":1.5}),
        json!({"text":"bad","delayMs":1,"delivery":"interrupt"}),
        json!({"text":" ","delayMs":1}),
    ] {
        assert!(!mcp.err("sendAfter", args).is_empty());
    }
    assert_eq!(mcp.ok("listTimers", json!({}))["timers"], json!([]));
    mcp.ok(
        "sendAfter",
        json!({"delayMs":20,"text":"timer-wire-one-shot","fromSessionId":other}),
    );
    axod.wait_for("scheduled attributed prompt", || {
        let log = axod.pi_log();
        (log.contains("timer-wire-one-shot")
            && log.contains(&format!("SENT:[From Axo Session {id}")))
        .then_some(())
    });
    let interval = mcp.ok(
        "sendInterval",
        json!({"intervalMs":3600000,"text":"hourly fixture"}),
    );
    let listed = mcp.ok("listTimers", json!({}));
    assert!(
        listed["timers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["timerId"] == interval["timerId"])
    );
    assert_eq!(
        another.ok("cancelTimer", json!({"timerId":interval["timerId"]}))["cancelled"],
        false
    );
    assert_eq!(
        mcp.ok("cancelTimer", json!({"timerId":interval["timerId"]}))["cancelled"],
        true
    );
    let after = mcp.ok(
        "sendAfter",
        json!({"delayMs":3600000,"text":"cancelled one-shot fixture"}),
    );
    assert_eq!(
        mcp.ok("cancelTimer", json!({"timerId":after["timerId"]}))["cancelled"],
        true
    );
    assert_eq!(
        mcp.ok("cancelTimer", json!({"timerId":after["timerId"]}))["cancelled"],
        false
    );
    assert!(
        !mcp.ok("listTimers", json!({}))["timers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["timerId"] == after["timerId"])
    );
    let retained = mcp.ok(
        "sendAfter",
        json!({"delayMs":3600000,"text":"not owned by the MCP transport"}),
    );
    assert_eq!(mcp.close().code(), Some(0));
    let active = axod
        .agent(&json!(id))
        .ok("axo.session.timer.list", json!({"fromSessionId":id}));
    assert!(
        active["timers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["timerId"] == retained["timerId"])
    );
}

#[test]
fn an_agent_starts_names_and_prompts_another_session() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    let created = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "agent-create-helper-01",
            "harness": "pi",
            "name": "Preset helper",
        }),
    );
    assert_eq!(created["created"], true, "{created}");
    let other_id = created["agent"]["id"].as_str().unwrap().to_owned();
    assert_ne!(other_id, id);
    let mine = axod
        .sessions()
        .into_iter()
        .find(|s| s["id"] == json!(id))
        .unwrap();
    let other = axod
        .sessions()
        .into_iter()
        .find(|s| s["id"] == json!(other_id))
        .unwrap();
    assert_eq!(other["manualName"], "Preset helper");
    assert_eq!(other["folder"], mine["folder"], "defaults to parent folder");
    mcp.ok(
        "session_rename",
        json!({ "sessionId": &other_id, "name": "Helper" }),
    );
    axod.wait_for_pi(&other);
    let prompted = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &other_id,
            "requestId": "agent-prompt-helper-01",
            "text": "help me",
        }),
    );
    let sub_id = prompted["submission"]["id"].as_str().unwrap().to_owned();
    // An agent's prompt reaches Pi saying which Session sent it.
    axod.wait_for("the prompt to reach the other Pi", || {
        let log = axod.pi_log();
        (log.contains(&format!("SENT:[From Axo Session {id}")) && log.contains("help me"))
            .then_some(())
    });
    let settled = mcp.ok(
        "agents_submission",
        json!({ "agentId": &other_id, "submissionId": &sub_id, "waitMs": 10_000 }),
    );
    assert_eq!(settled["submission"]["state"], "completed", "{settled}");
    let listed = axod
        .sessions()
        .into_iter()
        .find(|s| s["id"] == json!(other_id))
        .unwrap();
    assert_eq!(listed["manualName"], "Helper");

    let empty = mcp.err(
        "agents_prompt",
        json!({ "agentId": &other_id, "requestId": "agent-prompt-empty-01", "text": "" }),
    );
    assert!(!empty.is_empty());
}

#[test]
fn ping_defaults_to_self_and_leaves_an_active_pi_alone() {
    let axod = Axod::start();
    let (session, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    let pid = support::pane(&session, "pi")["processId"].as_i64().unwrap();
    assert!(pid > 0);

    assert_eq!(
        mcp.ok("session_ping", json!({})),
        json!({"wakeRequested": false})
    );
    let after = axod.sessions().into_iter().find(|s| s["id"] == id).unwrap();
    assert_eq!(support::pane(&after, "pi")["processId"], pid);
    assert!(
        !axod.pi_log().contains("SENT:"),
        "ping must not send a prompt"
    );
}

#[test]
fn fork_defaults_to_self_and_copies_history_into_an_independent_session() {
    let axod = Axod::start();
    let (parent, id) = first_session(&axod);
    axod.wait_for_pi(&parent);
    let mut mcp = Mcp::start(&axod, &id);
    let mut events = axod.subscribe(json!({"sessionId": id}));
    let seed = "MCP fork history fixture";
    let prompted = axod.ok("axo.session.prompt", json!({"sessionId": &id, "text": seed}));
    assert_eq!(prompted["accepted"], true, "{prompted}");
    events.wait_for("the parent turn to finish", |event| {
        (event["type"] == "pi.event" && event["name"] == "agent.end").then_some(())
    });
    let parent_file = parent["piSessionFile"].as_str().unwrap();
    let parent_history = std::fs::read_to_string(parent_file).unwrap();
    assert!(parent_history.contains(seed), "{parent_history}");

    let child = mcp.ok("session_fork", json!({}));
    assert!(child["id"].is_string(), "{child}");
    assert_ne!(child["id"], parent["id"]);
    assert_eq!(child["folder"], parent["folder"]);
    let child_file = child["piSessionFile"].as_str().unwrap();
    assert_ne!(child_file, parent_file);
    let child_history = std::fs::read_to_string(child_file).unwrap();
    let (header, records) = child_history.split_once('\n').unwrap();
    let header: Value = serde_json::from_str(header).unwrap();
    assert_eq!(header["id"], child["id"]);
    assert_eq!(records, parent_history.split_once('\n').unwrap().1);
    assert_eq!(
        std::fs::read_to_string(parent_file).unwrap(),
        parent_history
    );
    assert_eq!(
        axod.pi_log().matches("SENT:").count(),
        1,
        "fork must not replay the prompt"
    );
}

#[test]
fn an_agent_opens_types_into_reads_and_closes_a_terminal() {
    // Exercise the transport, not the person's interactive shell startup/configuration.
    let axod = Axod::with(support::Options {
        env: vec![("SHELL".into(), "/bin/sh".into())],
        ..Default::default()
    });
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    let created = mcp.ok("shell_create", json!({ "sessionId": "self" }));
    assert_eq!(created["role"], "terminal", "{created}");
    let shell = created["id"].clone();
    mcp.ok(
        "terminal_write",
        json!({ "sessionId": "self", "shellId": shell, "text": "echo conf-$((40+2))\r" }),
    );
    axod.wait_for("the shell's output", || {
        let screen = mcp.ok(
            "terminal_screen",
            json!({ "sessionId": "self", "shellId": shell, "lines": 50 }),
        );
        screen["text"]
            .as_str()
            .unwrap()
            .contains("conf-42")
            .then_some(())
    });
    mcp.ok(
        "shell_close",
        json!({ "sessionId": "self", "shellId": shell }),
    );
    let session = axod
        .sessions()
        .into_iter()
        .find(|s| s["id"] == json!(id))
        .unwrap();
    assert!(
        session["shells"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["id"] != shell),
        "{session}"
    );
    let gone = mcp.err(
        "terminal_screen",
        json!({ "sessionId": "self", "shellId": shell }),
    );
    assert!(!gone.is_empty());
}

#[test]
fn without_an_account_the_apps_tools_say_so() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    for message in [
        mcp.err("apps_list", json!({})),
        mcp.err("apps_search", json!({ "query": "linear issues" })),
        mcp.err("apps_run", json!({ "code": "async () => 1" })),
        mcp.err(
            "apps_add",
            json!({ "name": "linear", "url": "https://mcp.linear.app/mcp" }),
        ),
        mcp.err("apps_remove", json!({ "name": "linear" })),
        mcp.err("apps_log", json!({})),
    ] {
        assert!(
            message.to_lowercase().contains("account") || message.contains("link"),
            "{message}"
        );
    }
}

#[test]
fn an_agents_question_reaches_the_person_and_tool_calls_run_while_it_waits() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    let _asking = mcp.send_tool("elicitation_request", json!({ "message": "Ship it?" }));
    let question = axod.wait_for("the question", || {
        axod.ok("axo.elicitation.list", json!({}))["elicitations"]
            .as_array()
            .unwrap()
            .first()
            .cloned()
    });
    assert_eq!(question["askedBy"], "agent");
    assert_eq!(question["sessionId"], json!(id));
    // While it waits, the agent's other calls still run.
    assert_eq!(mcp.ok("whoami", json!({}))["sessionId"], json!(id));
}

#[test]
fn computer_use_lists_its_tools_and_refuses_what_it_does_not_know() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    let listed = mcp.tool(
        "computer_tools",
        json!({ "names": ["get_window_state", "request_input"] }),
    );
    assert_ne!(listed["isError"], true, "{listed}");
    let text = listed.to_string();
    assert!(
        text.contains("get_window_state") && text.contains("request_input"),
        "{text:.400}"
    );

    let unknown = mcp.err("computer", json!({ "tool": "format_disk" }));
    assert!(unknown.contains("not a computer tool"), "{unknown}");
    let extra = mcp.err("computer", json!({ "tool": "list_apps", "approved": true }));
    assert!(extra.contains("Nothing you pass can approve"), "{extra}");
    let confirm = mcp.err("computer", json!({ "tool": "list_apps", "confirm": "yes" }));
    assert!(
        confirm.contains("confirm must be true or false"),
        "{confirm}"
    );
}

#[test]
fn computer_confirmation_preserves_platform_caller_authority() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    #[cfg(target_os = "linux")]
    {
        // No Linux code-signature identity is invented for this legacy gate.
        let reason = mcp.err("computer", json!({"tool":"list_apps","confirm":true}));
        assert!(reason.contains("code -32013"), "{reason}");
        assert!(waiting_questions(&axod).is_empty());
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _asking = mcp.send_tool("computer", json!({ "tool": "list_apps", "confirm": true }));
        let question = axod.wait_for("the gate's question", || {
            axod.ok("axo.elicitation.list", json!({}))["elicitations"]
                .as_array()
                .unwrap()
                .first()
                .cloned()
        });
        // Asked by the tool itself, which only axod's own `axod mcp` may do.
        assert_eq!(question["askedBy"], "computerUse", "{question}");
    }
}

/// Native forms read their target before asking. Linux admits only explicit sudo
/// intents and rejects malformed intents before consent; neither case collects values.
#[test]
fn request_input_refuses_what_it_cannot_fill_without_asking() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);
    #[cfg(target_os = "linux")]
    {
        let reason = mcp.err("computer", json!({"tool":"request_input","args":{"pid":1}}));
        assert!(reason.contains("request_input takes"), "{reason}");
        for args in [
            json!({"target":{"kind":"sudo","argv":[]}}),
            json!({"target":{"kind":"sudo","argv":["relative"]}}),
            json!({"target":{"kind":"sudo","argv":["/usr/bin/true"]},"values":{"f0":"fixture-only"}}),
        ] {
            assert!(
                mcp.err("computer", json!({"tool":"request_input","args":args}))
                    .contains("no values, consent or answer may be supplied")
            );
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let shape = mcp.err(
            "computer",
            json!({ "tool": "request_input", "args": { "pid": 1 } }),
        );
        assert!(shape.contains("request_input takes"), "{shape}");
        let none = mcp.err(
            "computer",
            json!({ "tool": "request_input", "args": { "pid": 1, "window_id": 1, "fields": [] } }),
        );
        assert!(none.contains("1 to 8 fields"), "{none}");
        let nine = vec![json!({ "kind": "text" }); 9];
        let many = mcp.err(
        "computer",
        json!({ "tool": "request_input", "args": { "pid": 1, "window_id": 1, "fields": nine } }),
    );
        assert!(many.contains("1 to 8 fields"), "{many}");
        let no_window = mcp.err(
        "computer",
        json!({ "tool": "request_input", "args": { "pid": 999_999, "window_id": 1, "fields": [{ "kind": "password" }] } }),
    );
        assert!(!no_window.is_empty());
    }
    assert!(
        axod.ok("axo.elicitation.list", json!({}))["elicitations"]
            .as_array()
            .unwrap()
            .is_empty(),
        "nobody was asked"
    );
}

/// The real MCP→daemon route asks for intent consent before starting sudo. No
/// approval is supplied, no password is entered, and no privileged command runs.
#[test]
#[cfg(target_os = "linux")]
fn linux_sudo_intent_withdraws_on_caller_cancel_before_any_password() {
    use std::os::unix::fs::MetadataExt;
    let axod = Axod::start();
    let (session, id) = first_session(&axod);
    let mut events = axod.subscribe(json!({"includeTerminalOutput":false}));
    let mut mcp = Mcp::start(&axod, &id);
    let args =
        json!({"tool":"request_input","args":{"target":{"kind":"sudo","argv":["/usr/bin/true"]}}});
    let installed = std::fs::metadata("/usr/bin/sudo").is_ok_and(|m| {
        m.is_file() && m.uid() == 0 && m.mode() & 0o4000 != 0 && m.mode() & 0o022 == 0
    });
    if !installed {
        let refused = mcp.tool("computer", args);
        assert_eq!(refused["isError"], true);
        assert_eq!(refused["structuredContent"]["may_have_run"], false);
        assert!(waiting_questions(&axod).is_empty());
        return;
    }
    let call = mcp.send_tool("computer", args);
    let asked = events.wait_for_type("elicitation.requested");
    let question = &asked["elicitation"];
    assert_eq!(question["askedBy"], "computerUse");
    assert_eq!(question["sessionId"], json!(id));
    assert!(
        question["input"].is_null(),
        "command consent must precede password input: {question}"
    );
    let message = question["message"].as_str().unwrap();
    assert!(message.contains("/usr/bin/true"), "{message}");
    assert!(
        message.contains(session["folder"].as_str().unwrap()),
        "{message}"
    );
    mcp.notify("notifications/cancelled", json!({"requestId":call}));
    let resolved = events.wait_for_type("elicitation.resolved");
    assert_eq!(resolved["id"], question["id"]);
    assert_eq!(resolved["action"], "cancel");
    assert!(waiting_questions(&axod).is_empty());
    assert_eq!(mcp.ok("whoami", json!({}))["sessionId"], json!(id));
}

fn waiting_questions(axod: &Axod) -> Vec<Value> {
    axod.ok("axo.elicitation.list", json!({}))["elicitations"]
        .as_array()
        .unwrap()
        .clone()
}

/// RFD0034: when Pi leaves, `axod mcp` gives up its calls, and axod withdraws their questions
/// from every device, at once rather than five minutes on.
#[test]
fn an_agent_that_leaves_withdraws_its_questions() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut events = axod.subscribe(json!({ "includeTerminalOutput": false }));
    let mut mcp = Mcp::start(&axod, &id);
    mcp.send_tool("elicitation_request", json!({ "message": "Still there?" }));
    let asked = events.wait_for_type("elicitation.requested");
    let started = std::time::Instant::now();
    assert!(mcp.close().success());
    assert!(
        started.elapsed() < std::time::Duration::from_secs(5),
        "axod mcp lingered {:?}",
        started.elapsed()
    );
    let resolved = events.wait_for_type("elicitation.resolved");
    assert_eq!(resolved["id"], asked["elicitation"]["id"]);
    assert_eq!(resolved["action"], "cancel");
    assert!(waiting_questions(&axod).is_empty());
}

/// RFD0034: an MCP client that cancels a call withdraws its question; the agent goes on.
#[test]
fn cancelling_a_call_withdraws_its_question() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut events = axod.subscribe(json!({ "includeTerminalOutput": false }));
    let mut mcp = Mcp::start(&axod, &id);
    let call = mcp.send_tool("elicitation_request", json!({ "message": "Deploy?" }));
    events.wait_for_type("elicitation.requested");
    mcp.notify(
        "notifications/cancelled",
        json!({ "requestId": call, "reason": "the user stopped it" }),
    );
    let resolved = events.wait_for_type("elicitation.resolved");
    assert_eq!(resolved["action"], "cancel");
    assert!(waiting_questions(&axod).is_empty());
    assert_eq!(
        mcp.ok("whoami", json!({}))["sessionId"],
        json!(id),
        "the agent goes on"
    );
}

/// RFD0101 Phase 2: a Session's MCP server also exposes the five managed-agents tools.
#[test]
fn a_session_can_manage_agents_over_managed_agents_tools() {
    let axod = Axod::start();
    let (session, id) = first_session(&axod);
    axod.wait_for_pi(&session);
    let mut mcp = Mcp::start(&axod, &id);

    let created = mcp.ok(
        "agents_create",
        json!({
            "idempotencyKey": "session-create-worker-01",
            "harness": "pi",
            "name": "worker",
            "workspace": axod.home().display().to_string(),
        }),
    );
    assert_eq!(created["created"], true, "{created}");
    let worker_id = created["agent"]["id"].as_str().unwrap().to_owned();

    let listed = mcp.ok("agents_list", json!({}));
    assert!(
        listed["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == worker_id),
        "{listed}"
    );

    let fetched = mcp.ok("agents_get", json!({ "agentId": &worker_id }));
    assert_eq!(fetched["agent"]["id"], worker_id, "{fetched}");

    // Wait for the worker's Pi bridge to come up, then prompt and await completion.
    let worker_session = axod
        .ok("axo.session.catalog", json!({}))["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == worker_id)
        .unwrap()
        .clone();
    axod.wait_for_pi(&worker_session);

    let prompted = mcp.ok(
        "agents_prompt",
        json!({
            "agentId": &worker_id,
            "requestId": "session-prompt-req-0001",
            "text": "hello from parent session",
        }),
    );
    let submission_id = prompted["submission"]["id"].as_str().unwrap().to_owned();

    let settled = mcp.ok(
        "agents_submission",
        json!({
            "agentId": &worker_id,
            "submissionId": &submission_id,
            "waitMs": 10_000,
        }),
    );
    assert_eq!(settled["submission"]["state"], "completed", "{settled}");
    let reply = settled["submission"]["reply"]["text"].as_str().unwrap();
    assert!(
        reply.contains("hello from parent session") && reply.contains(&id),
        "expected provenance + reply, got: {reply}"
    );

    let history = mcp.ok("agents_history", json!({ "agentId": &worker_id, "from": "start" }));
    assert!(history["items"].as_array().unwrap().len() >= 2, "{history}");

    let cancel = mcp.ok(
        "agents_cancel",
        json!({ "agentId": &worker_id, "submissionId": &submission_id }),
    );
    assert_eq!(cancel["stopped"], false, "{cancel}");

    let archived = mcp.ok(
        "agents_delete",
        json!({ "agentId": &worker_id, "mode": "archive" }),
    );
    assert_eq!(archived["agent"]["status"], "archived", "{archived}");
}

#[test]
fn timers_terminals_and_computer_protocols_work_over_local_mcp() {
    let axod = Axod::start();
    let (_, id) = first_session(&axod);
    let mut mcp = Mcp::start(&axod, &id);

    // 1. Timers protocol: create_after, create_interval, list, get, cancel.
    let after = mcp.ok(
        "timers_create_after",
        json!({ "text": "one-shot secret", "delayMs": 60_000, "idempotencyKey": "local-after-0001" }),
    );
    let after_id = after["timer"]["id"].as_str().unwrap().to_owned();
    assert_eq!(after["timer"]["kind"], "after");
    assert!(after["timer"].get("text").is_none());

    let interval = mcp.ok(
        "timers_create_interval",
        json!({ "text": "recurring secret", "intervalMs": 60_000, "maxFirings": 3 }),
    );
    let interval_id = interval["timer"]["id"].as_str().unwrap().to_owned();
    assert_eq!(interval["timer"]["kind"], "interval");

    let listed = mcp.ok("timers_list", json!({}));
    let ids: Vec<&str> = listed["timers"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["id"].as_str())
        .collect();
    assert!(ids.contains(&after_id.as_str()), "{listed}");
    assert!(ids.contains(&interval_id.as_str()), "{listed}");

    let fetched = mcp.ok("timers_get", json!({ "timerId": &after_id }));
    assert_eq!(fetched["timer"]["id"], after_id);

    let cancelled_a = mcp.ok("timers_cancel", json!({ "timerId": &after_id }));
    assert_eq!(cancelled_a["cancelled"], true);
    let cancelled_i = mcp.ok("timers_cancel", json!({ "timerId": &interval_id }));
    assert_eq!(cancelled_i["cancelled"], true);

    // 2. Terminals protocol: create, list, write, read, resize, signal, close.
    let created = mcp.ok(
        "terminals_create",
        json!({ "scope": &id, "cols": 100, "rows": 30 }),
    );
    let term_id = created["terminal"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["terminal"]["writable"], true);

    let terms = mcp.ok("terminals_list", json!({ "scope": &id }));
    assert!(
        terms["terminals"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == term_id),
        "{terms}"
    );

    let wrote = mcp.ok(
        "terminals_write",
        json!({ "terminalId": &term_id, "data": "echo hi\r" }),
    );
    assert_eq!(wrote["bytesWritten"], 8);

    let read = mcp.ok("terminals_read", json!({ "terminalId": &term_id, "lines": 50 }));
    assert!(read["screen"].is_string());

    let resized = mcp.ok(
        "terminals_resize",
        json!({ "terminalId": &term_id, "cols": 120, "rows": 40 }),
    );
    assert_eq!(resized["terminal"]["cols"], 120);

    let sig = mcp.ok(
        "terminals_signal",
        json!({ "terminalId": &term_id, "signal": "SIGINT" }),
    );
    assert_eq!(sig["signaled"], true);

    let closed = mcp.ok("terminals_close", json!({ "terminalId": &term_id }));
    assert_eq!(closed["closed"], true);

    // 3. Computer-use protocol: capabilities works; validation rejects malformed/bypass calls.
    let caps = mcp.ok("computer_capabilities", json!({}));
    assert!(caps["capabilities"]["supportedActions"].is_array());

    // Exercise the remaining computer_* tools cleanly (without touching real desktop windows).
    let _ = mcp.tool("computer_list_apps", json!({}));
    let _ = mcp.tool("computer_list_windows", json!({ "pid": 999_999_999 }));
    let _ = mcp.err("computer_get_window_state", json!({}));
    let _ = mcp.err("computer_screenshot", json!({ "region": { "x": 0 } }));
    let _ = mcp.err(
        "computer_act",
        json!({ "action": { "kind": "click", "target": { "x": 1, "y": 1 } }, "approved": true }),
    );
    let _ = mcp.err("computer_run_steps", json!({ "steps": [] }));
    let _ = mcp.err("computer_request_input", json!({ "target": { "kind": "unknown" } }));

    // 4. Standard MCP Elicitation tool (`elicitation_create`) & Managed Agents v2 tools.
    let _ = mcp.err(
        "elicitation_create",
        json!({ "message": "bad url", "mode": "url", "url": "http://insecure.example" }),
    );
    let updated = mcp.ok(
        "agents_update",
        json!({ "agentId": &id, "name": "updated-via-mcp", "emoji": "🚀" }),
    );
    assert_eq!(updated["agent"]["name"], "updated-via-mcp");
    assert_eq!(updated["agent"]["emoji"], "🚀");
    assert_eq!(updated["agent"]["sessionId"], id);

    let woke = mcp.ok("agents_wake", json!({ "agentId": &id }));
    assert_eq!(woke["agent"]["id"], id);

    let models = mcp.ok("agents_models", json!({ "agentId": &id }));
    assert_eq!(models["harness"], "pi");
    assert!(models["models"].is_array());

    let _ = mcp.err(
        "agents_configure",
        json!({ "agentId": &id, "thinkingLevel": "not-a-level" }),
    );
}

