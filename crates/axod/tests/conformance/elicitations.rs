//! Asking the person (RFD0029) on this Mac: who may ask, who may answer, what clients see.
//!
//! Only Axo.app answers locally (by code signature) and the test is not Axo.app, so answers are
//! the relay's to test (`//packages/axo-api-worker:relay_test`, `elicitations-e2e`).

#[path = "../support/mod.rs"]
mod support;

use std::thread;

use serde_json::{Value, json};
use support::Axod;

const INVALID_PARAMS: i64 = -32602;
const NOT_A_PERSON: i64 = -32012;
const NOT_A_TOOL: i64 = -32013;
const NOT_PENDING: i64 = -32011;
/// A caller named a Session it does not run in (RFD0073).
const NOT_THAT_SESSION: i64 = -32099;

/// Asks as the Session's agent on a connection of its own, which stays open (and the question
/// pending) until axod answers or the connection is dropped.
fn ask_in_background(
    axod: &Axod,
    params: Value,
) -> thread::JoinHandle<std::io::Result<Result<Value, support::RpcError>>> {
    let socket = axod.agent_socket(params["sessionId"].as_str().unwrap());
    thread::spawn(move || support::call(&socket, "axo.elicitation.request", params))
}

fn pending(axod: &Axod) -> Vec<Value> {
    axod.ok("axo.elicitation.list", json!({}))["elicitations"]
        .as_array()
        .unwrap()
        .clone()
}

#[test]
fn an_agents_question_is_shown_to_every_client_and_listed_until_answered() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let mut events = axod.subscribe(json!({ "includeTerminalOutput": false }));
    assert!(pending(&axod).is_empty());

    let _asking = ask_in_background(
        &axod,
        json!({ "sessionId": session, "message": "  Deploy to production?  " }),
    );
    let requested = events.wait_for_type("elicitation.requested");
    let question = &requested["elicitation"];
    assert_eq!(question["sessionId"], session);
    assert_eq!(question["message"], "Deploy to production?", "trimmed");
    assert_eq!(question["askedBy"], "agent");
    assert_eq!(question["kind"], "confirm");
    let ttl = question["expiresAt"].as_u64().unwrap() - question["createdAt"].as_u64().unwrap();
    assert_eq!(ttl, 5 * 60_000);

    let listed = pending(&axod);
    assert_eq!(listed.len(), 1, "{listed:#?}");
    assert_eq!(listed[0]["id"], question["id"]);
}

#[test]
fn only_axo_app_answers_on_this_mac() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let _asking = ask_in_background(&axod, json!({ "sessionId": session, "message": "Go?" }));
    let id = axod.wait_for("the question", || {
        pending(&axod).first().map(|q| q["id"].clone())
    });
    let refused = axod.err(
        "axo.elicitation.resolve",
        json!({ "elicitationId": id, "action": "accept" }),
    );
    assert_eq!(refused.code, NOT_A_PERSON, "{refused:?}");
    assert_eq!(
        pending(&axod).len(),
        1,
        "a refused answer leaves the question waiting"
    );

    // Nor may anyone answer `cancel`, which is axod's alone.
    let cancel = axod.err(
        "axo.elicitation.resolve",
        json!({ "elicitationId": id, "action": "cancel" }),
    );
    assert!(
        cancel.code == INVALID_PARAMS || cancel.code == NOT_A_PERSON,
        "{cancel:?}"
    );
    let unknown = axod.err(
        "axo.elicitation.resolve",
        json!({ "elicitationId": "nope", "action": "accept" }),
    );
    assert!(
        unknown.code == NOT_A_PERSON || unknown.code == NOT_PENDING,
        "{unknown:?}"
    );
}

#[test]
fn only_axods_own_tools_ask_as_a_tool() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let refused = axod.err(
        "axo.elicitation.request",
        json!({ "sessionId": session, "message": "Click Buy?", "askedBy": "computerUse" }),
    );
    assert_eq!(refused.code, NOT_A_TOOL, "{refused:?}");
    assert!(pending(&axod).is_empty());
}

#[test]
fn questions_are_checked_before_anyone_sees_them() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    for message in ["", "   ", "x".repeat(5_000).as_str()] {
        let refused = axod.agent(&session).err(
            "axo.elicitation.request",
            json!({ "sessionId": session, "message": message }),
        );
        assert_eq!(refused.code, INVALID_PARAMS, "{message:.20}: {refused:?}");
    }
    assert!(pending(&axod).is_empty());
}

/// An agent asks only as its own Session (RFD0073): not as another, nor from outside any.
#[test]
fn an_agent_asks_only_as_its_own_session() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let other = axod.new_session()["id"].clone();
    let ask = json!({ "sessionId": session, "message": "Go?" });
    for refused in [
        axod.err("axo.elicitation.request", ask.clone()),
        axod.agent(&other)
            .err("axo.elicitation.request", ask.clone()),
        axod.agent(&session).err(
            "axo.elicitation.request",
            json!({ "sessionId": "00000000-0000-4000-8000-000000000000", "message": "Go?" }),
        ),
    ] {
        assert_eq!(refused.code, NOT_THAT_SESSION, "{refused:?}");
    }
    assert!(pending(&axod).is_empty());
}

#[test]
fn an_agent_can_wait_on_several_questions_at_once() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let _askers: Vec<_> = (0..3)
        .map(|n| {
            ask_in_background(
                &axod,
                json!({ "sessionId": session, "message": format!("Question {n}?") }),
            )
        })
        .collect();
    axod.wait_for("three questions", || {
        (pending(&axod).len() == 3).then_some(())
    });
    // Axod still answers everything else while they wait.
    assert_eq!(axod.ok("axo.daemon.health", json!({}))["status"], "running");
}

#[test]
fn untimed_mcp_question_is_withdrawn_when_the_session_closes() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let socket = axod.socket();
    let params = json!({
        "tool": "elicitation_create",
        "arguments": { "sessionId": session, "message": "Go?", "timeoutMs": 0 }
    });
    let asking = thread::spawn(move || support::call(&socket, "axo.mcp.protocol.call", params));
    let question = axod.wait_for("open-ended request", || pending(&axod).pop());
    assert_eq!(question["expiresAt"], 253_402_300_799_999_u64);
    axod.ok("axo.session.close", json!({ "sessionId": session }));
    let reply = asking.join().unwrap().unwrap().unwrap();
    assert_eq!(reply["structuredContent"]["id"], question["id"]);
    assert_eq!(reply["structuredContent"]["action"], "cancel");
    assert!(pending(&axod).is_empty());
}

#[test]
fn an_asker_that_goes_away_withdraws_its_question() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let mut events = axod.subscribe(json!({ "includeTerminalOutput": false }));
    {
        let mut stream =
            std::os::unix::net::UnixStream::connect(axod.agent_socket(session.as_str().unwrap()))
                .unwrap();
        use std::io::Write;
        writeln!(
            stream,
            "{}",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "axo.elicitation.request", "params": { "sessionId": session, "message": "Go?", "timeoutMs": 0 } })
        )
        .unwrap();
        let requested = events.wait_for_type("elicitation.requested");
        assert_eq!(
            requested["elicitation"]["expiresAt"],
            253_402_300_799_999_u64
        );
        // The asker hangs up.
    }
    let resolved = events.wait_for_type("elicitation.resolved");
    assert_eq!(resolved["action"], "cancel");
    assert!(pending(&axod).is_empty());
}

/// Count only the daemon's threads, not the test's clients or its fake Pi child. macOS's ps
/// reports one row per thread; Linux exposes the same information as /proc/<pid>/task.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn daemon_threads(axod: &Axod) -> usize {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/bin/ps")
            .args(["-M", &axod.pid().to_string()])
            .output()
            .unwrap();
        assert!(output.status.success());
        let rows = std::str::from_utf8(&output.stdout).unwrap().lines().count();
        assert!(rows > 1, "ps must report the daemon's threads");
        rows - 1
    }
    #[cfg(target_os = "linux")]
    {
        std::fs::read_dir(format!("/proc/{}/task", axod.pid()))
            .unwrap()
            .count()
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn thirty_two_pending_questions_do_not_allocate_a_thread_each() {
    use std::io::Write;
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    assert!(pending(&axod).is_empty());
    // Warm the permission probe before taking the baseline. Allow two incidental OS/runtime
    // threads, but not one thread per question (the old implementation added 32).
    axod.ok("axo.daemon.health", json!({}));
    let agent = axod.agent_socket(session.as_str().unwrap());
    let baseline = daemon_threads(&axod);
    let mut askers = Vec::new();
    let mut peak = baseline;
    for count in 1..=32 {
        let mut socket = UnixStream::connect(&agent).unwrap();
        writeln!(
            socket,
            "{}",
            json!({
                "jsonrpc": "2.0", "id": count, "method": "axo.elicitation.request",
                "params": { "sessionId": session, "message": format!("Question {count}?") }
            })
        )
        .unwrap();
        askers.push(socket);
        axod.wait_for("every question to be waiting", || {
            (pending(&axod).len() == count).then_some(())
        });
        peak = peak.max(daemon_threads(&axod));
    }
    // They stay pending while other RPCs continue to work, rather than being dropped early.
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(pending(&axod).len(), 32);
    peak = peak.max(daemon_threads(&axod));
    assert!(
        peak <= baseline + 2,
        "32 waiting questions grew daemon threads from {baseline} to {peak}: {}",
        axod.log()
    );
    drop(askers);
    axod.wait_for("all disconnected askers' questions to be withdrawn", || {
        pending(&axod).is_empty().then_some(())
    });
}

#[test]
fn obsolete_device_enrollment_methods_are_not_offered() {
    let axod = Axod::start();
    assert_eq!(axod.err("axo.device.list", json!({})).code, -32601);
    assert_eq!(axod.err("axo.device.decide", json!({})).code, -32601);
    assert_eq!(axod.err("axo.device.revoke", json!({})).code, -32601);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn ambient_sudo_askpass_is_wired_into_shells_and_rejects_direct_invocation() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let shell = axod.ok("axo.shell.create", json!({ "sessionId": session }));
    let shell_id = shell["id"].as_u64().unwrap();

    // Run a command in the real shell pane that records:
    //  1. which sudo (must resolve to axod's shim ahead of /usr/bin/sudo)
    //  2. SUDO_ASKPASS / AXO_ASKPASS_SOCKET / AXO_ASKPASS_TOKEN presence
    //  3. direct invocation of "$SUDO_ASKPASS" through a pipe (must fail with 0 bytes & no card!)
    let report = axod.home().join("askpass-probe.txt");
    let cmd = format!(
        "echo \"WHICH=$(command -v sudo)\" > \"{r}\"; \
         echo \"ASKPASS=$SUDO_ASKPASS\" >> \"{r}\"; \
         echo \"SOCKET=$AXO_ASKPASS_SOCKET\" >> \"{r}\"; \
         echo \"TOKEN_LEN=${{#AXO_ASKPASS_TOKEN}}\" >> \"{r}\"; \
         out=$(\"$SUDO_ASKPASS\" 'Password:' 2>/dev/null); rc=$?; \
         echo \"DIRECT_RC=$rc\" >> \"{r}\"; \
         echo \"DIRECT_LEN=${{#out}}\" >> \"{r}\"; \
         echo DONE >> \"{r}\"\n",
        r = report.display()
    );
    axod.agent(&session).ok(
        "axo.terminal.write",
        json!({ "sessionId": session, "shellId": shell_id, "text": cmd }),
    );
    let contents = axod.wait_for("shell probe to finish", || {
        let text = std::fs::read_to_string(&report).ok()?;
        text.contains("DONE").then_some(text)
    });

    let server_dir = std::fs::canonicalize(axod.server_directory()).unwrap();
    let shims_sudo = server_dir.join("shims/sudo");
    let askpass_sock = server_dir.join("askpass.sock");
    assert!(
        contents.contains(&format!("WHICH={}", shims_sudo.display())),
        "expected sudo to resolve to axod shim ({}), got:\n{contents}\naxod log:\n{}",
        shims_sudo.display(),
        axod.log()
    );
    assert!(
        contents.contains("ASKPASS=") && contents.contains("axo-askpass"),
        "expected SUDO_ASKPASS to point to axo-askpass, got:\n{contents}"
    );
    assert!(
        contents.contains(&format!("SOCKET={}", askpass_sock.display())),
        "expected AXO_ASKPASS_SOCKET to point to askpass.sock, got:\n{contents}"
    );
    assert!(
        contents.contains("TOKEN_LEN=64"),
        "expected 64-char hex token, got:\n{contents}"
    );
    assert!(
        contents.contains("DIRECT_RC=1") && contents.contains("DIRECT_LEN=0"),
        "direct invocation of $SUDO_ASKPASS must fail with 0 stdout bytes, got:\n{contents}"
    );
    assert!(
        pending(&axod).is_empty(),
        "direct invocation of $SUDO_ASKPASS must never open an elicitation card"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn real_sudo_raises_sealed_input_card_and_ctrl_c_withdraws_it() {
    let axod = Axod::start();
    let session = axod.new_session()["id"].clone();
    let shell = axod.ok("axo.shell.create", json!({ "sessionId": session }));
    let shell_id = shell["id"].as_u64().unwrap();

    // Run real `sudo -k echo axo-sudo-test` without passing -A (the PATH shim injects -A).
    axod.agent(&session).ok(
        "axo.terminal.write",
        json!({ "sessionId": session, "shellId": shell_id, "text": "sudo -k echo axo-sudo-test\n" }),
    );

    let question = axod.wait_for("sealed sudo input elicitation", || {
        pending(&axod).into_iter().next()
    });
    assert_eq!(question["sessionId"], session);
    assert_eq!(question["kind"], "input", "{question:#?}");
    assert_eq!(question["askedBy"], "computerUse", "{question:#?}");
    assert_eq!(question["input"]["app"], "sudo", "{question:#?}");
    assert_eq!(
        question["input"]["window"], "sudo -k echo axo-sudo-test",
        "{question:#?}"
    );
    assert_eq!(
        question["input"]["fields"][0]["kind"], "password",
        "{question:#?}"
    );
    assert!(
        question["input"]["key"]
            .as_str()
            .is_some_and(|k| !k.is_empty()),
        "input card must include host HPKE public key: {question:#?}"
    );

    // Send Ctrl-C to the shell: sudo kills axo-askpass, and axod withdraws the card immediately.
    axod.agent(&session).ok(
        "axo.terminal.write",
        json!({ "sessionId": session, "shellId": shell_id, "text": "\x03" }),
    );
    axod.wait_for("sudo card withdrawn after Ctrl-C", || {
        pending(&axod).is_empty().then_some(())
    });
}
