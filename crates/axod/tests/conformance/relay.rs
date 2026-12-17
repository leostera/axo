//! A Mac linked to an account, seen from the account: axod against a fake of Axo's cloud
//! (`support/hub.rs`). Linking, the daemon socket and its credential, what the account may ask
//! of the Mac (`axo.remote.*`, commands, prompts), what the Mac forwards to the account
//! (a Session's apps calls) and what it tells it (questions). These hold the relay's behaviour
//! still while it moves into the server core (RFD0034 step 6).
//!
//! The Worker's relay tests (`//packages/axo-api-worker:relay_test`) drive the same paths through
//! the real Worker; these are the Mac's half alone, fast and exact.

#[path = "../support/mod.rs"]
mod support;

use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use support::hub::{ACCOUNT_ID, Answer, CODE, FakeHub};
use support::{Axod, Options, Pi};

const STALE_HOST: i64 = -32002;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

/// An axod linked to `hub`, connected, and the target the account names it by.
fn linked(hub: &FakeHub, pi: Pi) -> (Axod, Value) {
    linked_with(
        hub,
        Options {
            pi,
            ..Options::default()
        },
    )
}

/// [`linked`], with axod started as `options` say.
fn linked_with(hub: &FakeHub, options: Options) -> (Axod, Value) {
    let axod = Axod::with(Options {
        relay_url: Some(hub.url()),
        ..options
    });
    let target = link_to_hub(&axod, hub);
    (axod, target)
}

fn link_to_hub(axod: &Axod, hub: &FakeHub) -> Value {
    let link = axod.ok("axo.relay.link", json!({ "code": CODE }));
    assert_eq!(link["linked"], true, "{link}");
    // A connection that never comes is axod's to explain: its log goes with the failure.
    let register = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        hub.wait_until_connected();
        hub.wait_for_request("axo.host.register")
    }))
    .unwrap_or_else(|_| {
        panic!(
            "axod did not connect and register; axod log:\n{}",
            axod.log()
        )
    });
    json!({
        "hostId": register["params"]["hostId"],
        "hostGeneration": register["params"]["hostGeneration"],
    })
}

fn wait_for_status(axod: &Axod, state: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let status = axod.ok("axo.relay.status", json!({}));
        if status["state"] == state {
            return status;
        }
        assert!(
            Instant::now() < deadline,
            "relay never became {state}: {status}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn the_account_can_discover_runnable_agents_without_private_paths() {
    let hub = FakeHub::start();
    let (_axod, target) = linked(&hub, Pi::Fake);
    let result = hub
        .call("axo.remote.agents.list", json!({ "target": target }))
        .unwrap();
    let agents = result["agents"].as_array().unwrap();
    assert!(agents.iter().all(|a| a.is_string()));
    assert!(!result.to_string().contains("executable"));
    let refused = hub
        .call(
            "axo.remote.agents.list",
            json!({ "target": {
                "hostId": target["hostId"], "hostGeneration": "stale"
            }}),
        )
        .unwrap_err();
    assert_eq!(refused["code"], STALE_HOST);
}

#[test]
fn unlink_closes_the_live_socket_forgets_credentials_and_does_not_reconnect() {
    let hub = FakeHub::start();
    let (mut axod, _) = linked(&hub, Pi::Fake);
    let status = axod.ok("axo.relay.status", json!({}));
    assert_eq!(status["linked"], true);
    assert_eq!(status["accountId"], ACCOUNT_ID);
    let redeemed = hub.redeemed()[0].clone();
    assert!(hub.revoked().is_empty());
    assert_eq!(axod.ok("axo.relay.unlink", json!({}))["unlinked"], true);
    // The account revokes the credential it proves, before the Keychain forgets it (RFD0074).
    let revoked = hub.wait_for_revocations(1);
    assert_eq!(
        revoked[0].path,
        format!(
            "/api/v1/accounts/{ACCOUNT_ID}/hosts/{}/credential/revoke",
            redeemed["hostId"].as_str().unwrap()
        )
    );
    assert_eq!(
        revoked[0].authorization.as_deref(),
        Some(format!("Bearer {}", redeemed["credential"].as_str().unwrap()).as_str())
    );
    assert_eq!(
        revoked[0].credential_id.as_deref(),
        redeemed["credentialId"].as_str()
    );
    wait_for_status(&axod, "disconnected");
    assert_eq!(axod.ok("axo.relay.status", json!({}))["linked"], false);
    let sockets = hub.sockets().len();
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(
        hub.sockets().len(),
        sockets,
        "an unlinked host must not reconnect"
    );
    axod.restart();
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(axod.ok("axo.relay.status", json!({}))["linked"], false);
    assert_eq!(hub.sockets().len(), sockets);
    assert_eq!(
        std::fs::read_dir(axod.server_directory().join("host-credentials"))
            .unwrap()
            .count(),
        0
    );
}

#[test]
fn linking_again_revokes_the_credential_it_replaces() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    let session = hub.ok("axo.remote.session.create", json!({ "target": target }));
    let id = session["session"]["sessionId"].as_str().unwrap();
    let path = axod.server_directory().join("session-context").join(format!("{id}.json"));
    hub.ok(
        "axo.remote.session.context",
        json!({ "target": target, "sessionId": id, "role": "assistant", "revision": 1 }),
    );
    assert!(path.is_file());
    let link = axod.ok("axo.relay.link", json!({ "code": CODE }));
    assert!(!path.exists(), "re-pairing clears the previous credential's roles");
    assert_eq!(link["linked"], true, "{link}");
    let redeemed = hub.redeemed();
    assert_eq!(redeemed.len(), 2);
    let revoked = hub.wait_for_revocations(1);
    assert_eq!(
        revoked[0].credential_id.as_deref(),
        redeemed[0]["credentialId"].as_str(),
        "the first link's credential, never the new one"
    );
    assert_eq!(hub.revoked().len(), 1);
}

#[test]
fn a_linked_mac_connects_with_its_credential_and_registers() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);

    let redeemed = hub.redeemed();
    assert_eq!(redeemed.len(), 1);
    let redemption = &redeemed[0];
    assert_eq!(redemption["code"], CODE);
    assert_eq!(redemption["hostId"], target["hostId"]);
    assert!(
        redemption["credential"]
            .as_str()
            .is_some_and(|c| c.len() >= 40),
        "{redemption}"
    );

    // The daemon socket is the account's route for this host, with the credential it redeemed.
    let daemon = hub
        .sockets()
        .into_iter()
        .find(|socket| socket.path.ends_with("/daemon"))
        .expect("a daemon socket");
    assert_eq!(
        daemon.path,
        format!(
            "/api/v1/accounts/{ACCOUNT_ID}/hosts/{}/daemon",
            target["hostId"].as_str().unwrap()
        )
    );
    assert_eq!(
        daemon.authorization.as_deref(),
        Some(format!("Bearer {}", redemption["credential"].as_str().unwrap()).as_str())
    );
    assert_eq!(
        daemon.credential_id.as_deref(),
        redemption["credentialId"].as_str()
    );

    // It negotiates the protocol before it registers.
    let negotiate = hub.wait_for_request("axo.protocol.negotiate");
    assert!(
        negotiate["params"]["protocolVersion"].is_u64(),
        "{negotiate}"
    );
    let register = &hub.received("axo.host.register")[0];
    assert_eq!(
        (negotiate["id"].clone(), register["id"].clone()),
        (json!("axod-1"), json!("axod-2")),
        "negotiate, then register"
    );
    let status = wait_for_status(&axod, "connected");
    assert!(status["connectedSinceUnixMillis"].is_number(), "{status}");
}

#[test]
fn a_host_restart_keeps_pairing_and_sessions_but_retires_the_old_generation() {
    let hub = FakeHub::start();
    let (mut axod, target) = linked(&hub, Pi::Fake);
    let created = hub.ok(
        "axo.remote.session.create",
        json!({"target":target,"name":"Before restart"}),
    );
    let session = created["session"]["sessionId"].clone();
    let sockets = hub.sockets();
    let before = sockets.last().unwrap();

    axod.restart();
    axod.wait_for("restored host ready", || {
        (axod.ok("axo.daemon.health", json!({}))["ready"] == true).then_some(())
    });
    let registration = axod.wait_for("registration from the restarted host", || {
        hub.received("axo.host.register")
            .into_iter()
            .find(|message| message["params"]["hostGeneration"] != target["hostGeneration"])
    });
    let fresh = json!({"hostId":registration["params"]["hostId"],
        "hostGeneration":registration["params"]["hostGeneration"]});
    assert_eq!(fresh["hostId"], target["hostId"]);
    assert_ne!(fresh["hostGeneration"], target["hostGeneration"]);
    let status = wait_for_status(&axod, "connected");
    assert_eq!(status["accountId"], ACCOUNT_ID);
    assert_eq!(status["linked"], true);
    assert_eq!(
        hub.redeemed().len(),
        1,
        "restart must not redeem another pairing"
    );
    assert!(
        hub.revoked().is_empty(),
        "restart must not revoke the existing credential"
    );
    let sockets = hub.sockets();
    let after = sockets.last().unwrap();
    assert_eq!(after.authorization, before.authorization);
    assert_eq!(after.credential_id, before.credential_id);

    let stale = hub
        .call("axo.remote.agents.list", json!({"target":target}))
        .unwrap_err();
    assert_eq!(stale["code"], STALE_HOST);
    hub.ok("axo.remote.agents.list", json!({"target":fresh}));
    hub.ok(
        "axo.remote.session.rename",
        json!({"target":fresh,"sessionId":session,"name":"After restart"}),
    );
    let restored = axod
        .sessions()
        .into_iter()
        .find(|row| row["id"] == session)
        .unwrap();
    assert_eq!(restored["manualName"], "After restart");
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn each_connection_requests_context_for_locally_prompted_sessions() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    let session = hub.ok("axo.remote.session.create", json!({ "target": target }));
    for revision in 1..=2 {
        if revision == 2 {
            hub.drop_socket();
            hub.wait_until_connected();
        }
        let ready = hub.wait_for("session context readiness", |message| {
            message["method"] == "axo.host.context.ready"
        });
        assert!(ready.get("id").is_none());
        assert_eq!(ready["params"], json!({}));
        let answer = hub.ok(
            "axo.remote.session.context",
            json!({ "target": target, "sessionId": session["session"]["sessionId"],
                "role": "assistant", "revision": revision }),
        );
        assert_eq!(answer, json!({ "applied": true, "revision": revision }));
    }
    let id = session["session"]["sessionId"].as_str().unwrap();
    let path = axod.server_directory().join("session-context").join(format!("{id}.json"));
    assert!(path.is_file());
    assert_eq!(axod.ok("axo.relay.unlink", json!({}))["unlinked"], true);
    assert!(!path.exists());
}

#[test]
fn a_dropped_socket_comes_back_and_registers_again() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    hub.drop_socket();
    let again = hub.wait_for_request("axo.host.register");
    assert_eq!(again["params"]["hostId"], target["hostId"]);
    wait_for_status(&axod, "connected");
}

/// A socket that registered was online: when it drops, however often, the next one comes in
/// about a second, not after a backoff that grew across healthy connections.
#[test]
fn a_registered_socket_that_drops_again_and_again_still_comes_back_at_once() {
    let hub = FakeHub::start();
    let (_axod, _target) = linked(&hub, Pi::Fake);
    hub.wait_until_connected();
    for drop in 0..5 {
        let dropped = std::time::Instant::now();
        hub.drop_socket();
        hub.wait_until_connected();
        let back = dropped.elapsed();
        assert!(
            back < std::time::Duration::from_millis(1_900),
            "drop {drop} took {back:?} to come back"
        );
    }
}

#[test]
fn the_account_creates_renames_and_closes_sessions_on_the_mac() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);

    let created = hub.ok(
        "axo.remote.session.create",
        json!({ "target": target, "name": "Preset remote helper" }),
    );
    assert_eq!(created["session"]["name"], "Preset remote helper");
    let session = created["session"]["sessionId"].clone();
    assert!(session.is_string(), "{created}");
    let home = std::fs::canonicalize(axod.home()).unwrap();
    assert_eq!(
        created["session"]["folderName"],
        json!(home.file_name().unwrap().to_string_lossy()),
        "the account sees the folder's name, not its path: {created}"
    );
    assert!(!created.to_string().contains(&*home.to_string_lossy()));
    let beside = hub.ok(
        "axo.remote.session.create",
        json!({ "target": target, "like": session }),
    );
    let beside_id = beside["session"]["sessionId"].clone();
    let folder_of = |id: &Value| {
        axod.sessions()
            .into_iter()
            .find(|listed| listed["id"] == *id)
            .unwrap()["folder"]
            .clone()
    };
    assert_eq!(folder_of(&beside_id), folder_of(&session));
    assert!(
        axod.sessions().iter().any(|listed| listed["id"] == session),
        "the Mac lists the Session the account created"
    );

    hub.ok(
        "axo.remote.session.rename",
        json!({ "target": target, "sessionId": session, "name": "From the phone" }),
    );
    let renamed = axod
        .sessions()
        .into_iter()
        .find(|listed| listed["id"] == session)
        .unwrap();
    assert_eq!(renamed["manualName"], "From the phone");

    hub.ok(
        "axo.remote.session.close",
        json!({ "target": target, "sessionId": session }),
    );
    assert!(!axod.sessions().iter().any(|listed| listed["id"] == session));
}

#[test]
fn the_account_is_refused_for_another_mac_and_for_what_it_cannot_ask() {
    let hub = FakeHub::start();
    let (_axod, target) = linked(&hub, Pi::Fake);

    let stale = json!({ "hostId": target["hostId"], "hostGeneration": "an-older-generation" });
    let refused = hub
        .call("axo.remote.session.create", json!({ "target": stale }))
        .unwrap_err();
    assert_eq!(refused["code"], STALE_HOST, "{refused}");

    let malformed = hub
        .call(
            "axo.remote.session.create",
            json!({ "target": target, "extra": 1 }),
        )
        .unwrap_err();
    assert_eq!(malformed["code"], INVALID_PARAMS, "{malformed}");

    let unknown = hub
        .call(
            "axo.remote.session.delete-everything",
            json!({ "target": target }),
        )
        .unwrap_err();
    assert_eq!(unknown["code"], METHOD_NOT_FOUND, "{unknown}");
}

#[test]
fn a_prompt_from_the_account_reaches_pi() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    let listed = axod.new_session().clone();
    axod.wait_for_pi(&listed);
    let session = listed["id"].clone();

    let accepted = hub.ok(
        "axo.remote.session.prompt",
        json!({ "target": target, "sessionId": session, "text": "run the tests" }),
    );
    assert_eq!(accepted["accepted"], true, "{accepted}");
    let deadline = Instant::now() + Duration::from_secs(10);
    while !axod.pi_log().contains("SENT:run the tests") {
        assert!(
            Instant::now() < deadline,
            "Pi never got it:\n{}",
            axod.pi_log()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// How often `needle` is in the fake Pi's log.
fn logged(axod: &Axod, needle: &str) -> usize {
    axod.pi_log().matches(needle).count()
}

fn the_session(axod: &Axod, session: &Value) -> Value {
    axod.sessions()
        .into_iter()
        .find(|listed| listed["id"] == *session)
        .unwrap()
}

#[test]
fn a_prompt_from_the_account_says_when_a_working_pi_takes_it() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    let session = axod.new_session()["id"].clone();

    hub.ok(
        "axo.remote.session.prompt",
        json!({ "target": target, "sessionId": session, "text": "after this", "commandId": "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b" }),
    );
    hub.ok(
        "axo.remote.session.prompt",
        json!({ "target": target, "sessionId": session, "text": "look here", "delivery": "steer", "commandId": "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d" }),
    );
    hub.ok(
        "axo.remote.session.prompt",
        json!({ "target": target, "sessionId": session, "text": "stop, this instead", "delivery": "interrupt", "commandId": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d" }),
    );
    let log = axod.pi_log();
    assert!(
        log.contains("DELIVERY:interrupt:stop, this instead"),
        "{log}"
    );
    assert!(
        log.contains("DELIVERY:followUp:after this"),
        "a follow-up unless it says otherwise:\n{log}"
    );
    assert!(log.contains("DELIVERY:steer:look here"), "{log}");

    let refused = hub
        .call(
            "axo.remote.session.prompt",
            json!({ "target": target, "sessionId": session, "text": "x", "delivery": "now" }),
        )
        .unwrap_err();
    assert_eq!(refused["code"], INVALID_PARAMS, "{refused}");
}

#[test]
fn a_prompt_to_a_starting_pi_is_answered_once_pi_has_it_in_its_log() {
    let hub = FakeHub::start();
    let (axod, target) = linked_with(
        &hub,
        Options {
            env: vec![("AXO_FAKE_PI_STARTUP_MS".into(), "1500".into())],
            ..Options::default()
        },
    );
    let session = axod.ok("axo.session.create", json!({}))["id"].clone();
    let accepted = hub.ok(
        "axo.remote.session.prompt",
        json!({ "target": target, "sessionId": session, "text": "early", "commandId": "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b" }),
    );
    assert_eq!(accepted["accepted"], true, "{accepted}");
    // Accepted means Pi has it: nothing waits in axod's memory for the client to trust.
    assert_eq!(logged(&axod, "SENT:early"), 1, "{}", axod.pi_log());
}

#[test]
fn a_pi_too_slow_to_start_is_answered_as_starting_and_the_retry_is_taken_once() {
    let hub = FakeHub::start();
    let (axod, target) = linked_with(
        &hub,
        Options {
            env: vec![("AXO_FAKE_PI_STARTUP_MS".into(), "6000".into())],
            ..Options::default()
        },
    );
    let listed = axod.ok("axo.session.create", json!({}));
    let prompt = json!({ "target": target, "sessionId": listed["id"], "text": "patient", "commandId": "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b" });
    let starting = hub
        .call("axo.remote.session.prompt", prompt.clone())
        .unwrap_err();
    assert_eq!(starting["code"], -32008, "{starting}");
    assert_eq!(
        logged(&axod, "SENT:patient"),
        0,
        "refused, so nothing is kept for later"
    );

    axod.wait_for_pi(&listed);
    hub.ok("axo.remote.session.prompt", prompt.clone());
    hub.ok("axo.remote.session.prompt", prompt);
    assert_eq!(logged(&axod, "SENT:patient"), 1, "{}", axod.pi_log());
}

#[test]
fn the_account_sees_the_model_pi_runs_and_switches_it() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    let session = axod.new_session()["id"].clone();
    let pi = axod.wait_for("Pi to say what it runs", || {
        let pi = the_session(&axod, &session)["pi"].clone();
        pi.is_object().then_some(pi)
    });
    assert_eq!(
        pi,
        json!({ "model": { "provider": "fake", "id": "fake-1", "name": "Fake One" }, "thinkingLevel": "medium" })
    );

    let commands = hub.ok(
        "axo.remote.session.commands",
        json!({ "target": target, "sessionId": session }),
    );
    assert_eq!(
        commands["commands"],
        json!([
            { "name": "review", "description": "Review the change", "source": "prompt" },
            { "name": "axo-share", "description": "Share this conversation", "source": "extension" },
        ])
    );
    let models = hub.ok(
        "axo.remote.session.models",
        json!({ "target": target, "sessionId": session }),
    );
    let names: Vec<&str> = models["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|model| model["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["Fake One", "Fake Two"]);
    assert_eq!(
        models["models"][1]["thinkingLevels"],
        json!(["off", "low", "medium", "high"])
    );

    let saved = hub.ok(
        "axo.remote.session.model.set",
        json!({ "target": target, "sessionId": session, "model": { "provider": "fake", "id": "fake-2" }, "thinkingLevel": "high" }),
    );
    assert_eq!(saved["saved"], true, "{saved}");
    axod.wait_for("the switch to reach the Session's snapshot", || {
        (the_session(&axod, &session)["pi"]
            == json!({ "model": { "provider": "fake", "id": "fake-2", "name": "Fake Two" }, "thinkingLevel": "high" }))
        .then_some(())
    });

    let unknown = hub
        .call(
            "axo.remote.session.model.set",
            json!({ "target": target, "sessionId": session, "model": { "provider": "fake", "id": "fake-9" } }),
        )
        .unwrap_err();
    assert_eq!(unknown["code"], INVALID_PARAMS, "{unknown}");
    for nothing in [
        json!({ "target": target, "sessionId": session }),
        json!({ "target": target, "sessionId": session, "thinkingLevel": "extreme" }),
    ] {
        let refused = hub
            .call("axo.remote.session.model.set", nothing)
            .unwrap_err();
        assert_eq!(refused["code"], INVALID_PARAMS, "{refused}");
    }
}

#[test]
fn the_account_restarts_a_working_pi_on_the_same_conversation() {
    let hub = FakeHub::start();
    let (axod, target) = linked_with(
        &hub,
        Options {
            env: vec![("AXO_FAKE_PI_TURN_MS".into(), "60000".into())],
            ..Options::default()
        },
    );
    let before = axod.new_session();
    let session = before["id"].clone();
    hub.ok(
        "axo.remote.session.prompt",
        json!({ "target": target, "sessionId": session, "text": "a long job" }),
    );
    axod.wait_for("Pi to be working", || {
        (the_session(&axod, &session)["status"] == "working").then_some(())
    });

    let restarted = hub.ok(
        "axo.remote.session.restart",
        json!({ "target": target, "sessionId": session }),
    );
    assert_eq!(restarted["restarted"], true, "{restarted}");
    axod.wait_for("a second Pi to resume the interrupted work", || {
        let listed = the_session(&axod, &session);
        (logged(&axod, "STARTED:") == 2
            && logged(&axod, "RESUME_TURN") == 1
            && listed["status"] == "working")
            .then_some(())
    });
    assert_eq!(
        the_session(&axod, &session)["piSessionFile"],
        before["piSessionFile"],
        "the same conversation"
    );

    let missing = hub
        .call(
            "axo.remote.session.restart",
            json!({ "target": target, "sessionId": "00000000-0000-4000-8000-000000000000" }),
        )
        .unwrap_err();
    assert_eq!(missing["code"], -32004, "{missing}");
}

#[test]
fn the_account_runs_a_command_on_the_mac_and_hears_how_it_ended() {
    let hub = FakeHub::start();
    let (_axod, _target) = linked(&hub, Pi::Fake);
    let result = hub.ok(
        "axo.apps.bash",
        json!({
            "accountId": ACCOUNT_ID,
            "callId": "00000000-0000-4000-8000-000000000001",
            "command": "echo from-the-account; exit 3",
        }),
    );
    assert_eq!(result["stdout"], "from-the-account\n", "{result}");
    assert_eq!(result["exitCode"], 3, "{result}");
    assert_eq!(result["timedOut"], false, "{result}");

    // A command for any other account is refused, and nothing runs.
    let refused = hub
        .call(
            "axo.apps.bash",
            json!({
                "accountId": "00000000-0000-4000-8000-0000000000ff",
                "callId": "00000000-0000-4000-8000-000000000002",
                "command": "echo should-not-run",
            }),
        )
        .unwrap_err();
    assert!(
        refused["code"].as_i64().is_some_and(|code| code < 0),
        "{refused}"
    );
}

#[test]
fn a_sessions_apps_calls_go_to_the_account_and_its_answer_comes_back() {
    let hub = FakeHub::start();
    let (axod, _target) = linked(&hub, Pi::Fake);
    let session = axod.new_session()["id"].clone();

    hub.respond(
        "axo.apps.list",
        Answer::Result(json!({ "apps": [{ "kind": "thirdParty", "name": "linear" }] })),
    );
    let listed = axod.ok("axo.apps.list", json!({ "sessionId": session }));
    assert_eq!(listed["apps"][0]["name"], "linear", "{listed}");
    // The account learns which Session asked.
    let forwarded = hub.wait_for_request("axo.apps.list");
    assert_eq!(forwarded["params"]["sessionId"], session, "{forwarded}");

    // A refusal keeps its code and words.
    hub.respond(
        "axo.apps.run",
        Answer::Error(-32602, "the script is not a function".into()),
    );
    let refused = axod.err(
        "axo.apps.run",
        json!({ "sessionId": session, "code": "not a function" }),
    );
    assert_eq!(refused.code, -32602, "{refused:?}");
    assert_eq!(refused.message, "the script is not a function");
}

#[test]
fn a_question_is_told_to_the_account_and_withdrawn_there_when_its_asker_leaves() {
    let hub = FakeHub::start();
    let (axod, _target) = linked(&hub, Pi::Fake);
    let session = axod.new_session()["id"].clone();
    {
        // Asked as the Session's agent, from inside its Pi (RFD0073).
        let mut stream =
            std::os::unix::net::UnixStream::connect(axod.agent_socket(session.as_str().unwrap()))
                .unwrap();
        use std::io::Write;
        writeln!(
            stream,
            "{}",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "axo.elicitation.request", "params": { "sessionId": session, "message": "Deploy?" } })
        )
        .unwrap();
        let requested = hub.wait_for("the question", |message| {
            message["method"] == "axo.elicitation.requested"
        });
        assert_eq!(requested["params"]["message"], "Deploy?", "{requested}");
        assert_eq!(requested["params"]["sessionId"], session, "{requested}");
        // The asker hangs up.
    }
    let resolved = hub.wait_for("the question withdrawn", |message| {
        message["method"] == "axo.elicitation.resolved"
    });
    assert_eq!(resolved["params"]["action"], "cancel", "{resolved}");
}

#[test]
fn accepted_form_content_goes_to_the_asker_and_account_but_not_ipc_subscribers() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    let session = axod.new_session()["id"].clone();
    let mut events = axod.subscribe(json!({ "includeTerminalOutput": false }));
    let socket = axod.agent_socket(session.as_str().unwrap());
    let params = json!({
        "sessionId": session, "message": "Which build?", "timeoutMs": 0,
        "requestedSchema": { "type": "object", "properties": { "build": { "type": "string" } },
            "required": ["build"] }
    });
    let asker =
        std::thread::spawn(move || support::call(&socket, "axo.elicitation.request", params));
    let requested = hub.wait_for("the form", |m| m["method"] == "axo.elicitation.requested");
    let id = &requested["params"]["id"];
    let answer = json!({ "build": "target-only-in-form-answer" });
    hub.ok(
        "axo.elicitation.resolve",
        json!({
            "target": target, "elicitationId": id, "action": "accept", "content": answer
        }),
    );
    assert_eq!(asker.join().unwrap().unwrap().unwrap()["content"], answer);
    assert_eq!(
        events.wait_for_type("elicitation.resolved"),
        json!({
            "type": "elicitation.resolved", "id": id, "sessionId": session, "action": "accept"
        })
    );
    let resolved = hub.wait_for("the disposition before the content", |m| {
        m["method"] == "axo.elicitation.resolved" || m["method"] == "axo.elicitation.formAnswer"
    });
    assert_eq!(resolved["method"], "axo.elicitation.resolved");
    assert_eq!(
        resolved["params"],
        json!({ "id": id, "sessionId": session, "action": "accept" })
    );
    let form = hub.wait_for("the form answer", |m| {
        m["method"] == "axo.elicitation.formAnswer"
    });
    assert_eq!(
        form["params"],
        json!({ "id": id, "sessionId": session, "content": answer })
    );
    assert!(!axod.log().contains("target-only-in-form-answer"));
}

#[test]
fn an_untimed_mcp_wait_ends_with_its_relay_socket() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    let session = axod.new_session()["id"].clone();
    let mut events = axod.subscribe(json!({ "includeTerminalOutput": false }));
    let call = hub.begin_call(
        "axo.remote.mcp",
        json!({
            "target": target, "accountId": ACCOUNT_ID, "clientId": "fixture", "access": "all",
            "frame": { "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
                "name": "elicitation_create",
                "arguments": { "sessionId": session, "message": "Deploy?", "timeoutMs": 0 }
            }}
        }),
    );
    let requested = hub.wait_for("the question", |message| {
        message["method"] == "axo.elicitation.requested" || message["id"] == call
    });
    assert_eq!(
        requested["params"]["expiresAt"], 253_402_300_799_999_u64,
        "{requested}"
    );
    hub.drop_socket();
    let resolved = events.wait_for_type("elicitation.resolved");
    assert_eq!(resolved["id"], requested["params"]["id"]);
    assert_eq!(resolved["action"], "cancel");
    assert_eq!(
        axod.ok("axo.elicitation.list", json!({}))["elicitations"],
        json!([])
    );
}

const FORK_METHOD: &str = "axo.remote.session.fork";
const BRANCH_METHOD: &str = "axo.remote.session.branch";
const HISTORY: &str =
    include_str!("../../../../schemas/axo.leostera.dev/v1/fixtures/pi3-session.jsonl");

fn branch_hash(position: usize) -> Value {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../../schemas/axo.leostera.dev/v1/fixtures/pi3-vectors.json"
    ))
    .unwrap();
    vectors["records"][position - 1]["hash"].clone()
}
const FORK_PLAN: &str = "axo.remote.session.fork.plan";
const PEER: &str = "11111111-0000-4000-8000-000000000001";
const PEER_GENERATION: &str = "11111111-0000-4000-8000-000000000002";
const SOURCE: &str = "11111111-0000-4000-8000-000000000003";
const REQUEST: &str = "11111111-0000-4000-8000-000000000004";
const CHILD: &str = "11111111-0000-4000-8000-000000000005";
const SOURCE_CWD: &str = "/axo-fork-test-source-only";

fn fork_listing(session: Value, host: &Value) -> Value {
    json!({ "hostId": host, "sessionId": session, "epoch": 4, "head": 2,
        "status": "working", "metadata": { "agent": "pi", "name": "Source" } })
}

fn fork_hub_with_listing(sessions: Vec<Value>) -> FakeHub {
    let hub = FakeHub::start();
    hub.respond_on_peer("/peers", "axo.client.hello", Answer::Result(json!({
        "hosts": [{ "hostId": PEER, "hostGeneration": PEER_GENERATION, "label": "Peer", "online": true }],
        "sessions": [],
    })));
    hub.respond_on_peer(
        &format!("/peers/{PEER}/client"),
        "axo.client.hello",
        Answer::Result(json!({
            "online": true, "hostGeneration": PEER_GENERATION, "sessions": sessions,
        })),
    );
    hub
}

fn fork_hub(with_source: bool) -> FakeHub {
    let hub = fork_hub_with_listing(if with_source {
        vec![fork_listing(json!(SOURCE), &json!(PEER))]
    } else {
        vec![]
    });
    if with_source {
        hub.respond_on_peer(&format!("/peers/{PEER}/client"), "axo.client.session.open", Answer::Result(json!({
            "epoch": 4,
            "header": json!({"type":"session", "version":3, "id":SOURCE, "cwd":SOURCE_CWD}).to_string(),
            "records": [
                { "cursor": 1, "line": json!({"type":"message", "id":"m1", "parentId":null,
                    "message":{"role":"user","content":[{"type":"text","text":"Keep me"}],"timestamp":1}
                }).to_string() },
                { "cursor": 2, "line": json!({"type":"custom", "id":"m2", "parentId":"m1",
                    "customType":"axo.command.queued", "data":{"text":"Do not replay me"}
                }).to_string() },
            ]
        })));
    }
    hub
}

#[test]
fn a_local_branch_checks_the_native_head_and_edits_before_the_selected_user_message() {
    let hub = fork_hub(false);
    let (axod, target) = linked(&hub, Pi::Fake);
    let parent = axod.new_session();
    let path = parent["piSessionFile"].as_str().unwrap();
    let bytes = HISTORY.lines().take(5).collect::<Vec<_>>().join("\n") + "\n";
    fs::write(path, &bytes).unwrap();
    let mut listing = fork_listing(parent["id"].clone(), &target["hostId"]);
    listing["head"] = json!(4);
    // Saved versions appear archived to clients but remain open on the host.
    listing["metadata"]["archived"] = json!(true);
    listing["metadata"]["hasAgent"] = json!(false);
    listing["status"] = Value::Null;
    hub.respond_on_peer(
        &format!("/peers/{}/client", target["hostId"].as_str().unwrap()),
        "axo.client.hello",
        Answer::Result(json!({
            "online":true, "hostGeneration":target["hostGeneration"], "sessions":[listing]
        })),
    );
    let params = json!({
        "target":target, "sourceHostId":target["hostId"], "sessionId":parent["id"],
        "requestId":REQUEST, "epoch":4, "head":4, "expectedHead":4,
        "cursor":2, "hash":branch_hash(2), "before":true, "name":"First revision",
    });
    assert_eq!(
        axod.err(BRANCH_METHOD, params.clone()).code,
        METHOD_NOT_FOUND
    );
    let mut invalid = params.clone();
    invalid["epoch"] = json!(3);
    let refused = axod.wait_for("the confirmed own session index", || {
        let error = hub.call(BRANCH_METHOD, invalid.clone()).unwrap_err();
        (error["data"]["kind"] == "branchSourceChanged").then_some(error)
    });
    assert_eq!(refused["data"]["created"], false);
    let mut invalid = params.clone();
    invalid["hash"] = branch_hash(1);
    assert_eq!(
        hub.call(BRANCH_METHOD, invalid).unwrap_err()["data"]["kind"],
        "branchPointUnavailable"
    );
    let mut invalid = params.clone();
    invalid["cursor"] = json!(3);
    invalid["hash"] = branch_hash(3);
    invalid["before"] = json!(false);
    let error = hub.call(BRANCH_METHOD, invalid).unwrap_err();
    assert!(
        error["message"].as_str().unwrap().contains("tool call"),
        "{error}"
    );
    fs::write(path, format!("{bytes}{{\"type\":\"newer\"}}\n")).unwrap();
    assert_eq!(
        hub.call(BRANCH_METHOD, params.clone()).unwrap_err()["data"]["kind"],
        "branchSourceChanged"
    );
    assert_eq!(axod.sessions().len(), 1);
    fs::write(path, &bytes).unwrap();
    let answer = hub.ok(BRANCH_METHOD, params.clone());
    assert_eq!(answer["keep"], 1);
    assert_eq!(answer["session"]["name"], "First revision");
    assert_eq!(hub.ok(BRANCH_METHOD, params.clone()), answer);
    let mut changed = params;
    changed["before"] = json!(false);
    assert_eq!(
        hub.call(BRANCH_METHOD, changed.clone()).unwrap_err()["code"],
        INVALID_PARAMS
    );
    assert_eq!(axod.sessions().len(), 2);
    let child = the_session(&axod, &answer["session"]["sessionId"]);
    assert_eq!(child["folder"], parent["folder"]);
    let text = fs::read_to_string(child["piSessionFile"].as_str().unwrap()).unwrap();
    assert_eq!(text.lines().count(), 3);
    assert_eq!(text.lines().nth(1), bytes.lines().nth(1));
    assert!(!text.contains("héllo"));
    let mut restore = changed;
    restore.as_object_mut().unwrap().remove("expectedHead");
    restore["cursor"] = json!(4);
    restore["hash"] = branch_hash(4);
    restore["whole"] = json!(true);
    restore["requestId"] = json!(CHILD);
    let restored = hub.ok(BRANCH_METHOD, restore);
    assert_eq!(restored["keep"], 4);
    assert_eq!(axod.sessions().len(), 3);
    assert_eq!(fs::read_to_string(path).unwrap(), bytes);
    assert!(!axod.pi_log().contains("SENT:"));
}

#[test]
fn a_local_branch_restores_an_archived_version_through_its_last_non_message_entry() {
    let hub = fork_hub(false);
    let (axod, target) = linked(&hub, Pi::Fake);
    let parent = axod.new_session();
    let path = parent["piSessionFile"].as_str().unwrap();
    let bytes = HISTORY.lines().take(7).collect::<Vec<_>>().join("\n") + "\n";
    fs::write(path, &bytes).unwrap();
    axod.ok("axo.session.close", json!({"sessionId":parent["id"]}));
    assert!(axod.sessions().is_empty());
    let own = format!("/peers/{}/client", target["hostId"].as_str().unwrap());
    hub.respond_on_peer(
        &own,
        "axo.client.hello",
        Answer::Result(json!({
            "online":true, "hostGeneration":target["hostGeneration"],
            "sessions":[{"hostId":target["hostId"], "sessionId":parent["id"], "epoch":1,
                "head":6, "status":null, "metadata":{"archived":true, "hasAgent":true}}]
        })),
    );
    let params = json!({
        "target":target, "sourceHostId":target["hostId"], "sessionId":parent["id"],
        "requestId":REQUEST, "epoch":1, "head":5, "whole":true,
        "cursor":5, "hash":branch_hash(5), "before":false,
    });
    let answer = axod.wait_for("the archived session in the confirmed index", || match hub
        .call(BRANCH_METHOD, params.clone())
    {
        Ok(answer) => Some(answer),
        Err(error) if error["code"] == -32024 => None,
        other => panic!("unexpected archive answer: {other:?}"),
    });
    assert_eq!(answer["keep"], 5);
    let child = the_session(&axod, &answer["session"]["sessionId"]);
    let text = fs::read_to_string(child["piSessionFile"].as_str().unwrap()).unwrap();
    assert_eq!(text.lines().nth(5), bytes.lines().nth(5));
    assert!(
        !text.contains("a branch"),
        "do not restore text after the saved tip"
    );
    assert_eq!(fs::read_to_string(path).unwrap(), bytes);
    assert_eq!(axod.sessions().len(), 1, "the parent must remain archived");
    assert!(!axod.pi_log().contains("SENT:"));
}

#[test]
fn a_peer_branch_accepts_later_appends_but_rejects_an_edit_while_working() {
    let mut listing = fork_listing(json!(SOURCE), &json!(PEER));
    listing["head"] = json!(4);
    let hub = fork_hub_with_listing(vec![listing]);
    let records = HISTORY
        .lines()
        .skip(1)
        .take(4)
        .enumerate()
        .map(|(i, line)| json!({"cursor":i+1,"line":line}))
        .collect::<Vec<_>>();
    hub.respond_on_peer(
        &format!("/peers/{PEER}/client"),
        "axo.client.session.open",
        Answer::Result(
            json!({"epoch":4,"header":HISTORY.lines().next().unwrap(),"records":records}),
        ),
    );
    let (axod, target) = linked(&hub, Pi::Fake);
    let params = json!({
        "target":target,"sourceHostId":PEER,"sessionId":SOURCE,"folder":axod.home(),
        "requestId":REQUEST,"epoch":4,"head":2,"cursor":2,"hash":branch_hash(2),"before":false
    });
    let mut edit = params.clone();
    edit["head"] = json!(4);
    edit["expectedHead"] = json!(4);
    edit["before"] = json!(true);
    axod.wait_for("published peer history", || {
        let error = hub.call(BRANCH_METHOD, edit.clone()).unwrap_err();
        (error["data"]["kind"] == "branchSourceChanged").then_some(())
    });
    assert!(axod.sessions().is_empty());
    let answer = axod.wait_for("the peer's committed prefix", || {
        match hub.call(BRANCH_METHOD, params.clone()) {
            Ok(reply) => Some(reply),
            Err(error) if error["code"] == -32004 => None,
            other => panic!("unexpected answer {other:?}"),
        }
    });
    assert_eq!(answer["keep"], 2);
    assert_eq!(hub.ok(BRANCH_METHOD, params), answer);
    let child = the_session(&axod, &answer["session"]["sessionId"]);
    let text = fs::read_to_string(child["piSessionFile"].as_str().unwrap()).unwrap();
    assert!(text.contains("héllo"));
    assert!(!text.contains("call_1"));
    assert_eq!(text.lines().count(), 4);
    assert_eq!(axod.sessions().len(), 1);
    assert!(!axod.pi_log().contains("SENT:"));
}

#[test]
fn a_cross_host_fork_copies_an_exact_confirmed_snapshot_and_retries_the_same_child() {
    let hub = fork_hub(true);
    let (axod, target) = linked(&hub, Pi::Fake);
    let snapshot =
        json!({"target":target,"sourceHostId":PEER,"sessionId":SOURCE,"epoch":4,"head":2});
    let plan = axod.wait_for("the destination's committed peer mirror", || {
        match hub.call("axo.remote.session.fork.plan", snapshot.clone()) {
            Ok(plan) => Some(plan),
            Err(error) if matches!(error["code"].as_i64(), Some(-32004 | -32024)) => None,
            other => panic!("unexpected fork answer: {other:?}"),
        }
    });
    assert_eq!(
        plan,
        json!({"sourceAgent":"pi","historyFormat":"pi/3","decision":{"kind":"keep","agent":"pi"}})
    );
    assert!(axod.sessions().is_empty());
    assert!(axod.pi_log().is_empty());
    let mut params = snapshot.clone();
    params["requestId"] = json!(REQUEST);
    let missing = hub
        .call("axo.remote.session.fork", params.clone())
        .unwrap_err();
    assert_eq!(missing["message"], "Choose a destination folder");
    let mut wrong = params.clone();
    wrong["target"]["hostGeneration"] = json!(PEER_GENERATION);
    assert_eq!(
        hub.call(FORK_METHOD, wrong).unwrap_err()["code"],
        STALE_HOST
    );
    wrong = params.clone();
    wrong["head"] = json!(1);
    assert_eq!(hub.call(FORK_METHOD, wrong).unwrap_err()["code"], -32004);
    assert_eq!(axod.err(FORK_METHOD, params.clone()).code, METHOD_NOT_FOUND);

    let folder = axod.home().join("destination");
    std::fs::create_dir(&folder).unwrap();
    let folder = folder.canonicalize().unwrap();
    let alias = axod.home().join("destination-link");
    std::os::unix::fs::symlink(&folder, &alias).unwrap();
    params["folder"] = json!(alias);
    let mut unsupported = params.clone();
    unsupported["agent"] = json!("codex");
    let refusal = hub.call(FORK_METHOD, unsupported.clone()).unwrap_err();
    assert_eq!(
        refusal["data"],
        json!({"kind":"forkHarnessUnavailable","created":false})
    );
    assert!(axod.sessions().is_empty());
    assert!(axod.pi_log().is_empty());
    let created = hub.ok(FORK_METHOD, params.clone());
    assert_eq!(
        hub.call(FORK_METHOD, unsupported).unwrap_err()["code"],
        INVALID_PARAMS
    );
    assert_eq!(created["session"]["hostId"], target["hostId"]);
    let id = &created["session"]["sessionId"];
    assert_ne!(id, SOURCE);
    assert!(matches!(
        created["session"]["status"].as_str(),
        Some("starting" | "ready")
    ));
    let record = axod.wait_for("the child Pi to be idle", || {
        let record = the_session(&axod, id);
        (record["status"] == "ready").then_some(record)
    });
    let log = axod.pi_log();
    assert!(!log.contains("SENT:"), "fork delivered a prompt: {log}");
    assert!(!log.contains("TYPED:"), "fork replayed input: {log}");
    // On Linux, check the actual working directory of the new Pi process, not just
    // the path that the daemon wrote into the child transcript.
    #[cfg(target_os = "linux")]
    {
        let pid: u32 = log
            .lines()
            .find_map(|line| line.strip_prefix("STARTED:"))
            .expect("the fork started a Pi process")
            .parse()
            .unwrap();
        assert_eq!(
            std::fs::read_link(format!("/proc/{pid}/cwd")).unwrap(),
            folder
        );
    }
    let text = std::fs::read_to_string(record["piSessionFile"].as_str().unwrap()).unwrap();
    let lines: Vec<Value> = text
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines.len(), 4, "{lines:?}");
    assert_eq!(
        (lines[0]["id"].clone(), lines[0]["cwd"].clone()),
        (id.clone(), json!(folder))
    );
    assert_eq!(lines[1]["message"]["content"][0]["text"], "Keep me");
    assert_ne!(lines[2]["customType"], "axo.command.queued");
    assert!(!text.contains("Do not replay me"));
    assert_eq!(lines[3]["type"], "custom_message");
    assert_eq!(lines[3]["parentId"], "m2");
    assert_eq!(lines[3]["display"], false);
    let notice = lines[3]["content"].as_str().unwrap();
    for expected in [
        PEER,
        SOURCE_CWD,
        target["hostId"].as_str().unwrap(),
        folder.to_str().unwrap(),
    ] {
        assert!(notice.contains(expected), "{notice}");
    }
    params.as_object_mut().unwrap().remove("target");
    assert_eq!(
        axod.ok("axo.session.fork", params)["session"]["sessionId"],
        *id
    );
    assert_eq!(axod.sessions().len(), 1);

    let inbound_bridge = axod.ok("axo.session.fork", json!({
        "sessionId": SOURCE, "destinationHostId": target["hostId"], "requestId": CHILD, "folder": folder,
    }));
    assert_eq!(inbound_bridge["session"]["hostId"], target["hostId"]);
    assert_ne!(inbound_bridge["session"]["sessionId"], *id);
}

const LARGE_EPOCH: u64 = 4;
const LARGE_RECORDS: u64 = 1280;
const LARGE_HEAD: u64 = LARGE_RECORDS + 2; // queued input and final message
const LARGE_TAIL: &str = "synthetic end of the committed Pi history";

fn fork_mirror_path(directory: &Path) -> PathBuf {
    directory
        .join("sessions")
        .join(PEER)
        .join(format!("{SOURCE}.jsonl"))
}

fn seed_large_pi_mirror(directory: &Path) {
    let transcript = fork_mirror_path(directory);
    let peer = transcript.parent().unwrap();
    fs::create_dir_all(peer).unwrap();
    let mut out = BufWriter::new(File::create(&transcript).unwrap());
    writeln!(
        out,
        "{}",
        json!({
            "type":"session", "version":3, "id":SOURCE, "cwd":SOURCE_CWD
        })
    )
    .unwrap();

    // 160 MiB of synthetic text, split into normal-sized relay records.
    let padding = "x".repeat(128 * 1024);
    let mut parent = Value::Null;
    for cursor in 1..=LARGE_RECORDS {
        let id = format!("m{cursor}");
        writeln!(out, "{}", json!({
            "type":"message", "id":id, "parentId":parent,
            "message":{"role":"user","content":[{"type":"text","text":padding}],"timestamp":cursor}
        })).unwrap();
        parent = json!(id);
    }
    writeln!(
        out,
        "{}",
        json!({
            "type":"custom", "id":"queued", "parentId":parent,
            "customType":"axo.command.queued", "data":{"text":"Never send this queued input"}
        })
    )
    .unwrap();
    writeln!(out, "{}", json!({
        "type":"message", "id":"tail", "parentId":"queued",
        "message":{"role":"assistant","content":[{"type":"text","text":LARGE_TAIL}],"timestamp":LARGE_HEAD}
    })).unwrap();
    out.flush().unwrap();
    assert!(fs::metadata(&transcript).unwrap().len() > 160 * 1024 * 1024);

    // Mirror's persisted commit cursor is account-scoped; setup must precede the follower.
    fs::write(
        peer.join(format!("{SOURCE}.state.json")),
        json!({"account":ACCOUNT_ID,"epoch":LARGE_EPOCH,"cursor":LARGE_HEAD}).to_string(),
    )
    .unwrap();
}

fn assert_large_pi_child(source: &Path, child: &Value, target: &Value, folder: &Path) {
    let mut source = BufReader::new(File::open(source).unwrap());
    let mut transcript =
        BufReader::new(File::open(child["piSessionFile"].as_str().unwrap()).unwrap());
    let mut original = String::new();
    let mut copied = String::new();
    source.read_line(&mut original).unwrap();
    transcript.read_line(&mut copied).unwrap();
    let header: Value = serde_json::from_str(&copied).unwrap();
    assert_eq!(
        header,
        json!({"type":"session","version":3,"id":child["id"],"cwd":folder})
    );

    // Compare the entire committed history without loading the large transcript into the test.
    for cursor in 1..=LARGE_HEAD {
        original.clear();
        copied.clear();
        assert_ne!(
            source.read_line(&mut original).unwrap(),
            0,
            "source cursor {cursor}"
        );
        assert_ne!(
            transcript.read_line(&mut copied).unwrap(),
            0,
            "child cursor {cursor}"
        );
        if cursor == LARGE_HEAD - 1 {
            let queue: Value = serde_json::from_str(&copied).unwrap();
            assert_eq!(
                queue,
                json!({
                    "type":"custom", "id":"queued", "parentId":format!("m{LARGE_RECORDS}"),
                    "customType":"axo.fork.discarded_queue"
                })
            );
        } else {
            assert!(copied == original, "history changed at cursor {cursor}");
        }
    }
    let tail: Value = serde_json::from_str(&copied).unwrap();
    assert_eq!(tail["message"]["content"][0]["text"], LARGE_TAIL);

    copied.clear();
    transcript.read_line(&mut copied).unwrap();
    let notice: Value = serde_json::from_str(&copied).unwrap();
    assert_eq!(notice["type"], "custom_message");
    assert_eq!(notice["customType"], "axo_host_fork");
    assert_eq!(notice["parentId"], "tail");
    assert_eq!(notice["display"], false);
    let content = notice["content"].as_str().unwrap();
    for expected in [
        PEER,
        SOURCE_CWD,
        target["hostId"].as_str().unwrap(),
        folder.to_str().unwrap(),
    ] {
        assert!(content.contains(expected), "{notice}");
    }
    assert_eq!(
        transcript.read_line(&mut copied).unwrap(),
        0,
        "extra child history"
    );
}

#[test]
fn a_cross_host_pi_fork_keeps_a_large_committed_mirror_through_the_tail() {
    let mut listing = fork_listing(json!(SOURCE), &json!(PEER));
    listing["epoch"] = json!(LARGE_EPOCH);
    listing["head"] = json!(LARGE_HEAD);
    let hub = fork_hub_with_listing(vec![listing]);
    hub.respond_on_peer(
        &format!("/peers/{PEER}/client"),
        "axo.client.session.open",
        Answer::Result(json!({"epoch":LARGE_EPOCH,"records":[]})),
    );
    // Test the fork, not the independent upload of the new child's transcript.
    hub.respond(
        "axo.host.sync",
        Answer::Error(-32000, "upload disabled in fork test".into()),
    );

    let axod = Axod::with_setup(
        Options {
            relay_url: Some(hub.url()),
            ..Options::default()
        },
        seed_large_pi_mirror,
    );
    let target = link_to_hub(&axod, &hub);
    let open = hub.wait_for_request("axo.client.session.open");
    assert_eq!(
        open["params"],
        json!({
            "hostId":PEER, "sessionId":SOURCE, "have":{"epoch":LARGE_EPOCH,"cursor":LARGE_HEAD}
        })
    );

    // The plan confirms both the peer's published epoch/head and the local committed mirror.
    let mut params = json!({
        "target":target, "sourceHostId":PEER, "sessionId":SOURCE,
        "epoch":LARGE_EPOCH, "head":LARGE_HEAD,
    });
    assert_eq!(
        hub.ok(FORK_PLAN, params.clone()),
        json!({"sourceAgent":"pi","historyFormat":"pi/3","decision":{"kind":"keep","agent":"pi"}})
    );
    assert!(axod.sessions().is_empty());
    let folder = axod.home().canonicalize().unwrap();
    params["folder"] = json!(folder);
    params["requestId"] = json!(REQUEST);

    let created = hub.ok(FORK_METHOD, params.clone());
    assert_eq!(created["session"]["hostId"], target["hostId"]);
    let id = &created["session"]["sessionId"];
    assert_ne!(id, SOURCE);
    let child = axod.wait_for("the large fork's Pi to be idle", || {
        let record = the_session(&axod, id);
        (record["status"] == "ready").then_some(record)
    });
    assert_eq!(hub.ok(FORK_METHOD, params)["session"]["sessionId"], *id);
    assert_eq!(axod.sessions().len(), 1);
    assert_large_pi_child(&fork_mirror_path(&axod.directory), &child, &target, &folder);
    let log = axod.pi_log();
    assert_eq!(
        log.lines()
            .filter(|line| line.starts_with("STARTED:"))
            .count(),
        1
    );
    assert!(!log.contains("SENT:") && !log.contains("TYPED:"), "{log}");
    assert!(hub.received("axo.host.session.append").is_empty());
}

#[test]
fn a_fork_with_a_malformed_committed_tail_leaves_no_child_or_files() {
    let listing = fork_listing(json!(SOURCE), &json!(PEER));
    let hub = fork_hub_with_listing(vec![listing.clone()]);
    hub.respond_on_peer(
        &format!("/peers/{PEER}/client"),
        "axo.client.session.open",
        Answer::Result(json!({"epoch":listing["epoch"],"records":[]})),
    );
    let axod = Axod::with_setup(
        Options {
            relay_url: Some(hub.url()),
            ..Options::default()
        },
        |directory| {
            let mirror = fork_mirror_path(directory);
            fs::create_dir_all(mirror.parent().unwrap()).unwrap();
            let mut out = File::create(&mirror).unwrap();
            for line in [
                json!({"type":"session","version":3,"id":SOURCE,"cwd":SOURCE_CWD}),
                json!({"type":"custom","id":"first","parentId":null,"customType":"fixture"}),
                json!({"type":"custom","id":"tail","parentId":"unknown","customType":"fixture"}),
            ] {
                writeln!(out, "{line}").unwrap();
            }
            fs::write(
                mirror.with_extension("state.json"),
                json!({"account":ACCOUNT_ID,"epoch":listing["epoch"],"cursor":listing["head"]})
                    .to_string(),
            )
            .unwrap();
        },
    );
    let target = link_to_hub(&axod, &hub);
    let open = hub.wait_for_request("axo.client.session.open");
    assert_eq!(open["params"]["have"], json!({"epoch":4,"cursor":2}));

    let mut params = json!({
        "target":target, "sourceHostId":PEER, "sessionId":SOURCE,
        "epoch":listing["epoch"], "head":listing["head"],
    });
    // The header is enough to plan; creation has to validate the last committed record.
    assert_eq!(
        hub.ok(FORK_PLAN, params.clone())["decision"],
        json!({"kind":"keep","agent":"pi"})
    );
    params["folder"] = json!(axod.home());
    params["requestId"] = json!(REQUEST);

    let local = axod
        .directory
        .join("sessions")
        .join(target["hostId"].as_str().unwrap());
    let entries = || {
        fs::read_dir(&local)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect::<std::collections::BTreeSet<_>>()
    };
    let before = entries();
    let error = hub.call(FORK_METHOD, params).unwrap_err();
    assert_eq!(error["code"], -32003, "{error}");
    assert_eq!(
        error["message"],
        "The copied history is incomplete or is not a valid Pi transcript"
    );
    assert!(axod.sessions().is_empty());
    assert!(axod.pi_log().is_empty());
    assert_eq!(entries(), before, "fork left files in {}", local.display());
    assert!(!local.join(".fork-requests").join(REQUEST).exists());
    assert!(!local.join(".fork-completed").join(REQUEST).exists());
}

#[test]
fn a_fork_neither_installs_nor_falls_back_when_pi_goes_missing_after_planning() {
    let hub = fork_hub(true);
    let executable = std::env::temp_dir().join(format!(
        "axo-fork-pi-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::os::unix::fs::symlink(support::runfile("AXO_TEST_FAKE_PI"), &executable).unwrap();
    let (axod, target) = linked(&hub, Pi::Path(executable.clone()));
    let mut snapshot =
        json!({"target":target,"sourceHostId":PEER,"sessionId":SOURCE,"epoch":4,"head":2});
    let plan = axod.wait_for("a compatible destination", || {
        hub.call(FORK_PLAN, snapshot.clone()).ok()
    });
    assert_eq!(plan["decision"]["kind"], "keep");
    std::fs::remove_file(&executable).unwrap();
    let unavailable = hub.ok(FORK_PLAN, snapshot.clone());
    assert_eq!(unavailable["decision"], json!({"kind":"unavailable"}));
    snapshot["requestId"] = json!(REQUEST);
    snapshot["folder"] = json!(axod.home());
    let refused = hub.call(FORK_METHOD, snapshot).unwrap_err();
    assert_eq!(
        refused["data"],
        json!({"kind":"forkHarnessUnavailable","created":false})
    );
    assert!(axod.sessions().is_empty());
    assert!(axod.pi_log().is_empty());
}

#[test]
fn the_local_bridge_resolves_its_own_published_snapshot_and_checks_the_peer_reply() {
    let hub = fork_hub(false);
    let (axod, target) = linked(&hub, Pi::Fake);
    let parent = axod.new_session();
    let source = parent["id"].clone();
    let parent_file = parent["piSessionFile"].as_str().unwrap();
    hub.ok(
        "axo.remote.session.prompt",
        json!({
            "target": target, "sessionId": source, "text": "A real parent turn",
        }),
    );
    let parent_bytes = axod.wait_for("the source reply and transcript to settle", || {
        let bytes = std::fs::read_to_string(parent_file).ok()?;
        // Fake Pi may announce ready before its last JSONL write is complete. Pin a
        // complete fixture snapshot, not a transient prefix of its assistant record.
        let complete = bytes.ends_with('\n')
            && bytes
                .lines()
                .all(|line| serde_json::from_str::<Value>(line).is_ok());
        (complete
            && bytes.contains("A real parent turn")
            && bytes.contains("\"role\":\"assistant\"")
            && the_session(&axod, &source)["status"] == "ready")
            .then_some(bytes)
    });
    let own_path = format!("/peers/{}/client", target["hostId"].as_str().unwrap());
    hub.respond_on_peer(
        &own_path,
        "axo.client.hello",
        Answer::Result(json!({
            "online": true, "hostGeneration": target["hostGeneration"],
            "sessions": [fork_listing(source.clone(), &target["hostId"])],
        })),
    );
    axod.wait_for("the online destination", || {
        axod.ok("axo.peer.sessions.list", json!({}))["hosts"]
            .as_array()?
            .iter()
            .any(|h| h["hostId"] == PEER && h["online"] == true)
            .then_some(())
    });
    let path = format!("/peers/{PEER}/client");
    let plan = json!({"sourceAgent":"pi","historyFormat":"pi/3","decision":{"kind":"choose","agents":["codex"]}});
    hub.respond_on_peer(&path, "axo.client.command", Answer::Result(plan.clone()));
    assert_eq!(
        axod.ok(
            "axo.session.fork.plan",
            json!({
                "sessionId": source, "destinationHostId": PEER,
            })
        ),
        plan
    );
    assert_eq!(
        hub.wait_for_request("axo.client.command")["params"],
        json!({
            "hostId": PEER, "method": FORK_PLAN, "params": {
                "target":{"hostId":PEER,"hostGeneration":PEER_GENERATION}, "sourceHostId":target["hostId"],
                "sessionId":source,"epoch":4,"head":2
            }
        })
    );
    let params =
        json!({"sessionId":source,"destinationHostId":PEER,"requestId":REQUEST,"agent":"codex"});
    hub.respond_on_peer(
        &path,
        "axo.client.command",
        Answer::Error(-32602, "Choose a destination folder".to_owned()),
    );
    let error = axod.err("axo.session.fork", params.clone());
    assert_eq!(error.message, "Choose a destination folder");
    let forwarded = hub.wait_for("the selected Codex fork", |message| {
        message["method"] == "axo.client.command" && message["params"]["method"] == FORK_METHOD
    });
    assert_eq!(
        forwarded["params"],
        json!({ "hostId": PEER, "method": FORK_METHOD, "params": {
            "target":{"hostId":PEER,"hostGeneration":PEER_GENERATION}, "sourceHostId":target["hostId"],
            "sessionId":source,"epoch":4,"head":2,"requestId":REQUEST,"agent":"codex"
        }})
    );
    let unavailable = json!({"kind":"forkHarnessUnavailable","created":false});
    hub.respond_on_peer(
        &path,
        "axo.client.command",
        Answer::StructuredError(json!({
            "code": -32003, "message": "Selected harness unavailable", "data": unavailable,
        })),
    );
    assert_eq!(
        axod.err("axo.session.fork", params.clone()).data,
        unavailable
    );
    let wrong = json!({ "session": { "hostId": target["hostId"], "sessionId": CHILD, "name":"Fork", "status":"ready",
        "hasAgent":true, "shells":[], "updatedAt":"2026-11-21T00:00:00Z" } });
    hub.respond_on_peer(&path, "axo.client.command", Answer::Result(wrong.clone()));
    assert!(
        axod.err("axo.session.fork", params.clone())
            .message
            .contains("outcome unknown")
    );
    let mut right = wrong;
    right["session"]["hostId"] = json!(PEER);
    hub.respond_on_peer(&path, "axo.client.command", Answer::Result(right));
    let answer = axod.ok("axo.session.fork", params);
    assert_eq!(answer["session"]["sessionId"], CHILD);
    assert_eq!(answer["session"]["hostId"], PEER);
    assert_eq!(axod.sessions().len(), 1);
    assert_eq!(the_session(&axod, &source)["status"], "ready");
    assert_eq!(std::fs::read_to_string(parent_file).unwrap(), parent_bytes);
    assert_eq!(logged(&axod, "STARTED:"), 1, "{}", axod.pi_log());
    assert_eq!(logged(&axod, "SENT:"), 1, "{}", axod.pi_log());
}

#[test]
fn share_reconciliation_is_read_only_and_forwards_the_publication_identity() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    hub.respond("axo.host.share.lookup", Answer::Result(Value::Null));
    assert_eq!(
        axod.ok(
            "axo.session.share.lookup",
            json!({"publicationId":"unpublished-fixture"})
        ),
        Value::Null
    );
    let request = hub.wait_for_request("axo.host.share.lookup");
    assert_eq!(
        request["params"],
        json!({
            "hostId":target["hostId"], "hostGeneration":target["hostGeneration"],
            "publicationId":"unpublished-fixture"
        })
    );
    let refused = axod.err(
        "axo.session.share.lookup",
        json!({"publicationId":"unpublished-fixture","approved":true}),
    );
    assert_eq!(refused.code, -32602);
    assert!(
        hub.received("axo.host.share.publish").is_empty(),
        "lookup must not publish"
    );
}

#[test]
fn the_account_drives_a_sessions_panes_keys_and_layout() {
    let hub = FakeHub::start();
    let (axod, target) = linked(&hub, Pi::Fake);
    let created = hub.ok("axo.remote.session.create", json!({ "target": target }));
    let session = created["session"]["sessionId"].clone();
    let listed = axod
        .sessions()
        .into_iter()
        .find(|listed| listed["id"] == session)
        .expect("the Mac lists it");
    axod.wait_for_pi(&listed);
    let pi = listed["shells"]
        .as_array()
        .unwrap()
        .iter()
        .find(|shell| shell["role"] == "pi")
        .unwrap()["id"]
        .clone();

    // A terminal beside Pi: typed into (base64, from sequence 0), resized, laid out, and closed.
    let shell = hub.ok(
        "axo.remote.shell.create",
        json!({ "target": target, "sessionId": session }),
    );
    assert_eq!(shell["sessionId"], session, "{shell}");
    let terminal = shell["shellId"].clone();
    let typed = hub.ok(
        "axo.remote.terminal.input",
        json!({ "target": target, "sessionId": session, "shellId": terminal, "sequence": 0, "data": "ZWNobyBoaQ0=" }),
    );
    assert_eq!(
        (typed["accepted"].clone(), typed["sequence"].clone()),
        (json!(true), json!(0))
    );
    let resized = hub.ok(
        "axo.remote.terminal.resize",
        json!({ "target": target, "sessionId": session, "shellId": terminal, "rows": 30, "columns": 100 }),
    );
    assert_eq!(
        (resized["rows"].clone(), resized["columns"].clone()),
        (json!(30), json!(100))
    );
    // A layout names every pane of the Session, once.
    let shells: Vec<Value> = axod
        .sessions()
        .into_iter()
        .find(|listed| listed["id"] == session)
        .unwrap()["shells"]
        .as_array()
        .unwrap()
        .iter()
        .map(|shell| shell["id"].clone())
        .collect();
    assert!(
        shells.contains(&pi) && shells.contains(&terminal),
        "{shells:?}"
    );
    let split_ids = [
        "7d0e6a52-3f1c-4b8e-9a2d-6c4f1e8b9a10",
        "02a4c161-8143-4c9a-bbf2-1a625e8b8342",
        "5b3f8e21-9c7d-4a1e-b2f0-3d6e8a9c1b47",
    ];
    let mut layout = json!({ "kind": "pane", "shellId": shells.last().unwrap() });
    for (index, shell) in shells.iter().rev().skip(1).enumerate() {
        layout = json!({
            "kind": "split",
            "id": split_ids[index],
            "direction": "right",
            "ratio": 0.5,
            "first": { "kind": "pane", "shellId": shell },
            "second": layout,
        });
    }
    let saved = hub.ok(
        "axo.remote.session.layout.set",
        json!({ "target": target, "sessionId": session, "layout": layout }),
    );
    assert_eq!(saved["saved"], true, "{saved}");
    let closed = hub.ok(
        "axo.remote.shell.close",
        json!({ "target": target, "sessionId": session, "shellId": terminal }),
    );
    assert_eq!(closed["closed"], true, "{closed}");

    // Pi's keys, and stopping a turn that is not running.
    let key = hub.ok(
        "axo.remote.session.key",
        json!({ "target": target, "sessionId": session, "key": "escape" }),
    );
    assert_eq!(key["accepted"], true, "{key}");
    let stop = hub.call(
        "axo.remote.session.stop",
        json!({ "target": target, "sessionId": session, "turnId": "no-such-turn" }),
    );
    match stop {
        Ok(stopped) => assert_eq!(stopped["stopped"], false, "{stopped}"),
        Err(error) => assert!(error["code"].as_i64().is_some_and(|c| c < 0), "{error}"),
    }
    // A stop may name only what the client saw of the run; it must name something.
    let seen = hub.call(
        "axo.remote.session.stop",
        json!({ "target": target, "sessionId": session, "seen": "no-such-entry", "commandIds": ["6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b"] }),
    );
    match seen {
        Ok(stopped) => assert_eq!(stopped["stopped"], false, "{stopped}"),
        Err(error) => assert!(
            error["code"]
                .as_i64()
                .is_some_and(|c| c < 0 && c != INVALID_PARAMS),
            "{error}"
        ),
    }
    let nothing = hub
        .call(
            "axo.remote.session.stop",
            json!({ "target": target, "sessionId": session }),
        )
        .unwrap_err();
    assert_eq!(nothing["code"], INVALID_PARAMS, "{nothing}");
    let unknown_key = hub
        .call(
            "axo.remote.session.key",
            json!({ "target": target, "sessionId": session, "key": "delete" }),
        )
        .unwrap_err();
    assert_eq!(unknown_key["code"], INVALID_PARAMS, "{unknown_key}");
}

/// The actual lease interval, with a real daemon and socket: a cloud call stays pending across
/// a heartbeat, then completes on the same connection. No test-only shorter heartbeat masks it.
#[test]
fn a_slow_relayed_handler_does_not_delay_heartbeats() {
    let hub = FakeHub::start();
    let (axod, _) = linked(&hub, Pi::Fake);
    let gate = axod.directory.join("release-command");
    let started = axod.directory.join("command-started");
    assert!(
        std::process::Command::new("/usr/bin/mkfifo")
            .arg(&gate)
            .status()
            .unwrap()
            .success()
    );
    let call = hub.begin_call("axo.apps.bash", json!({
        "accountId": ACCOUNT_ID,
        "callId": "00000000-0000-4000-8000-000000000042",
        "command": format!("touch '{}'; read -r answer < '{}'; printf '%s' \"$answer\"", started.display(), gate.display()),
        "timeoutMs": 120000,
    }));
    let deadline = Instant::now() + Duration::from_secs(10);
    while !started.exists() {
        assert!(
            Instant::now() < deadline,
            "the relayed handler never started: {}",
            axod.log()
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    hub.wait_for_with_timeout(
        "a heartbeat while the command waits",
        Duration::from_secs(75),
        |message| message["method"] == "axo.host.heartbeat",
    );
    assert!(
        hub.received_reply(&call).is_none(),
        "the handler must still be waiting"
    );
    std::fs::write(&gate, b"finished\n").unwrap();
    let reply = hub.wait_for("the slow handler's answer after its heartbeat", |message| {
        message["id"] == call && message.get("method").is_none()
    });
    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(reply["result"]["stdout"], "finished");
    assert_eq!(reply["result"]["timedOut"], false);
    assert_eq!(
        hub.received("axo.host.register").len(),
        1,
        "a heartbeat must not require reconnecting"
    );
}
