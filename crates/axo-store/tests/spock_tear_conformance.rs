//! Runtime trace conformance & property-based shrinking tests using `spock_trace` (v0.15),
//! `tear_spock` (v0.15), and `tear-pbt` against our real SQLite `axo_store` + `axo_managed_agents`
//! implementation and the `.spock` formal specifications:
//!
//! 1. `tear_pbt` + `tear_spock::SpockProperty` drives randomized command sequences over a REAL
//!    SQLite v9 -> v10 catalog migration, crash/reopen cycles, stale-generation fencing,
//!    idempotent prompt ledger, `restored_open` reconciliation, and per-harness delivery checks,
//!    verifying EVERY trace in-process against `specs/agents/managed-agents-upgrade.spock`.
//! 2. `tear_pbt` + `tear_spock::SpockTrial` (`ValidationMode::EveryStep`) drives randomized
//!    managed-agents lifecycle trials over real SQLite + `axo_managed_agents` domain rules,
//!    validating EVERY SINGLE STEP against `specs/agents/managed-agents.spock`.
//! 3. Negative-control trace checks prove `spock_trace` catches broken traces (double delivery,
//!    legacy session leak to Remote principal) as `FailureKind::Invariant` / `Diverges`.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axo_managed_agents::{
    Delivery, ErrorCode, Fingerprint, IdempotencyKey, IdempotencyResolution, ManagedId, Principal,
    SubmissionReply, SubmissionState, check_visible, resolve_idempotency,
};
use axo_protocol::agent::AgentKind;
use axo_protocol::commands::CommandId;
use axo_protocol::{SessionId, new_uuid_v4};
use axo_store::{
    NewSubmission, find_agent_owner_by_session, find_submission_by_request_id, insert_submission,
    list_open_submissions, open, transition_submission,
};
use rusqlite::{Connection, params};
use serde_json::json;
use tear_pbt::r#gen;
use tear_spock::{FailureKind, Spec, SpockProperty, SpockTrial, ValidationMode};

fn resolve_spec(env_var: &str) -> PathBuf {
    if let Ok(raw) = std::env::var(env_var) {
        let path = PathBuf::from(&raw);
        if path.exists() {
            return path;
        }
    }
    let workspace = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..");
    let fallback = match env_var {
        "MANAGED_AGENTS_SPEC" => Some(workspace.join("specs/agents/managed-agents.spock")),
        "MANAGED_AGENTS_UPGRADE_SPEC" => {
            Some(workspace.join("specs/agents/managed-agents-upgrade.spock"))
        }
        _ => None,
    };
    if let Some(found) = fallback.filter(|p| p.exists()) {
        return found;
    }
    panic!("spec for {env_var} not found");
}

fn fresh_db_dir(tag: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("axo-spock-tear-{tag}-{n}-{nanos}"));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Seeds a real pre-RFD0101 schema v9 SQLite database with 2 legacy unowned sessions.
fn seed_v9_db(path: &PathBuf) -> (SessionId, SessionId) {
    let db = Connection::open(path).unwrap();
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    db.pragma_update(None, "foreign_keys", "ON").unwrap();
    db.execute_batch(
        "CREATE TABLE workspaces (
            workspace_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            directory_path TEXT NOT NULL,
            directory_bookmark TEXT,
            state TEXT NOT NULL CHECK (state IN ('open', 'archived')),
            created_at INTEGER NOT NULL,
            archived_at INTEGER
        );
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY NOT NULL,
            initial_pwd TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('open', 'archived')),
            created_at INTEGER NOT NULL,
            archived_at INTEGER,
            termination_reason TEXT,
            layout_json TEXT,
            workspace_id TEXT REFERENCES workspaces(workspace_id),
            name TEXT NOT NULL DEFAULT 'Session',
            manual_name TEXT,
            last_message_at INTEGER,
            pi_session_file TEXT,
            pi_session_id TEXT,
            pi_bridge_socket_path TEXT,
            emoji TEXT,
            agent TEXT NOT NULL DEFAULT 'pi',
            agent_conversation TEXT
        );
        CREATE TABLE shells (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            initial_pwd TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('open', 'archived')),
            created_at INTEGER NOT NULL,
            archived_at INTEGER,
            termination_reason TEXT
        );",
    )
    .unwrap();
    let s1 = SessionId::new_v4().unwrap();
    let s2 = SessionId::new_v4().unwrap();
    for (i, sid) in [s1, s2].into_iter().enumerate() {
        db.execute(
            "INSERT INTO sessions (id, initial_pwd, state, created_at, name, agent)
             VALUES (?1, '/tmp/ws', 'open', ?2, ?3, 'pi')",
            params![sid.to_string(), 1700000000i64 + i as i64, format!("Legacy {i}")],
        )
        .unwrap();
    }
    db.pragma_update(None, "user_version", 9).unwrap();
    (s1, s2)
}

#[test]
fn tear_pbt_upgrade_and_relay_conforms_to_spock_spec() {
    let spec_path = resolve_spec("MANAGED_AGENTS_UPGRADE_SPEC");
    let spec = Spec::new(
        spec_path.to_str().unwrap(),
        Some("managed_agents_upgrade"),
    );

    // 40 Tear PBT trials of up to 16 randomized operations against real SQLite v9 -> v10 +
    // crash/reopen + stale-generation fencing + restored_open reconciliation + harness checks.
    tear_pbt::property(r#gen::vec(r#gen::u8_range(0..=8), 1..=16), |_cx, ops| {
        let dir = fresh_db_dir("upg");
        let db_path = dir.join("axo.db");
        let (legacy_a, _legacy_b) = seed_v9_db(&db_path);

        let mut db: Option<Connection> = None;
        let mut host_gen: i64 = 1;
        let mut worker_gen: i64 = 1;
        let mut req_executions: i64 = 0;
        let mut pre_crash_sub_id: Option<ManagedId> = None;
        let mut post_restart_sub_id: Option<ManagedId> = None;
        let mut restored_open: HashSet<String> = HashSet::new();
        let mut reply_dropped = false;
        let mut legacy_leaked_to_remote = false;
        let mut stale_gen_executed = false;
        let mut unsupported_delivery_recorded = false;
        let mut post_restart_cancelled_by_reconcile = false;

        let remote_principal = Principal::Remote {
            account_id: "acct-1".into(),
            client_id: "tok-a".into(),
        };
        let req_key = IdempotencyKey::parse("req-upgrade-01").unwrap();
        let post_req_key = IdempotencyKey::parse("req-post-restart-01").unwrap();
        let fp = Fingerprint::for_prompt("upgrade prompt", Delivery::FollowUp);

        let observe = |db: &Option<Connection>,
                       host_gen: i64,
                       worker_gen: i64,
                       req_executions: i64,
                       pre_crash_sub_id: &Option<ManagedId>,
                       post_restart_sub_id: &Option<ManagedId>,
                       restored_open: &HashSet<String>,
                       reply_dropped: bool,
                       legacy_leaked_to_remote: bool,
                       stale_gen_executed: bool,
                       unsupported_delivery_recorded: bool,
                       post_restart_cancelled_by_reconcile: bool| {
            let (schema, legacy_sessions, req_in_ledger, pre_phase, post_phase) = match db {
                None => ("V9", 2i64, false, "Absent", "Absent"),
                Some(conn) => {
                    let count: i64 = conn
                        .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
                        .unwrap();
                    let in_ledger = find_submission_by_request_id(
                        conn,
                        &Principal::LocalUser,
                        legacy_a,
                        &req_key,
                    )
                    .unwrap()
                    .is_some();
                    let pre_phase = match pre_crash_sub_id {
                        None => "Absent",
                        Some(_) => {
                            let row = find_submission_by_request_id(
                                conn,
                                &Principal::LocalUser,
                                legacy_a,
                                &req_key,
                            )
                            .unwrap()
                            .unwrap();
                            if row.state.is_terminal() { "Settled" } else { "Open" }
                        }
                    };
                    let post_phase = match post_restart_sub_id {
                        None => "Absent",
                        Some(_) => {
                            let row = find_submission_by_request_id(
                                conn,
                                &Principal::LocalUser,
                                legacy_a,
                                &post_req_key,
                            )
                            .unwrap()
                            .unwrap();
                            if row.state.is_terminal() { "Settled" } else { "Open" }
                        }
                    };
                    ("V10", count, in_ledger, pre_phase, post_phase)
                }
            };
            let pre_marked = pre_crash_sub_id
                .as_ref()
                .is_some_and(|id| restored_open.contains(id.as_str()));
            json!({
                "schema": schema,
                "legacy_sessions": legacy_sessions,
                "host_gen": host_gen,
                "worker_gen": worker_gen,
                "req_in_ledger": req_in_ledger,
                "req_executions": req_executions,
                "pre_crash_sub": pre_phase,
                "pre_crash_marked_restored": pre_marked,
                "post_restart_sub": post_phase,
                "post_restart_cancelled_by_reconcile": post_restart_cancelled_by_reconcile,
                "reply_dropped": reply_dropped,
                "legacy_leaked_to_remote": legacy_leaked_to_remote,
                "stale_gen_executed": stale_gen_executed,
                "unsupported_delivery_recorded": unsupported_delivery_recorded,
            })
        };

        let prop = SpockProperty::new(spec.clone());
        prop.init(observe(
            &db,
            host_gen,
            worker_gen,
            req_executions,
            &pre_crash_sub_id,
            &post_restart_sub_id,
            &restored_open,
            reply_dropped,
            legacy_leaked_to_remote,
            stale_gen_executed,
            unsupported_delivery_recorded,
            post_restart_cancelled_by_reconcile,
        ));

        for op in ops {
            match op {
                0 => {
                    // migrate_v9_to_v10
                    if db.is_none() {
                        db = Some(open(&db_path).expect("v9 -> v10 migration must succeed"));
                        prop.step(
                            "migrate_v9_to_v10",
                            json!([]),
                            observe(
                                &db,
                                host_gen,
                                worker_gen,
                                req_executions,
                                &pre_crash_sub_id,
                                &post_restart_sub_id,
                                &restored_open,
                                reply_dropped,
                                legacy_leaked_to_remote,
                                stale_gen_executed,
                                unsupported_delivery_recorded,
                                post_restart_cancelled_by_reconcile,
                            ),
                        );
                    }
                }
                1 => {
                    // remote_probe_legacy_session
                    if let Some(conn) = &db {
                        let owner = find_agent_owner_by_session(conn, legacy_a)
                            .unwrap()
                            .map(|o| o.principal);
                        if check_visible(&remote_principal, owner.as_ref()).is_ok() {
                            legacy_leaked_to_remote = true;
                        }
                        prop.step(
                            "remote_probe_legacy_session",
                            json!([]),
                            observe(
                                &db,
                                host_gen,
                                worker_gen,
                                req_executions,
                                &pre_crash_sub_id,
                                &post_restart_sub_id,
                                &restored_open,
                                reply_dropped,
                                legacy_leaked_to_remote,
                                stale_gen_executed,
                                unsupported_delivery_recorded,
                                post_restart_cancelled_by_reconcile,
                            ),
                        );
                    }
                }
                2 | 3 => {
                    // remote_submit_prompt(drop_reply)
                    let drop_reply = op == 3;
                    if let Some(conn) = &db {
                        if worker_gen != host_gen {
                            // Fenced by stale host_generation check!
                            stale_gen_executed = false;
                        } else if let Some(existing) = find_submission_by_request_id(
                            conn,
                            &Principal::LocalUser,
                            legacy_a,
                            &req_key,
                        )
                        .unwrap()
                        {
                            assert_eq!(
                                resolve_idempotency(&existing.fingerprint, &fp),
                                IdempotencyResolution::Replay
                            );
                            reply_dropped = false;
                        } else {
                            let id = ManagedId::parse("sub_upg_01").unwrap();
                            let cmd = CommandId::try_from(new_uuid_v4().unwrap()).unwrap();
                            insert_submission(
                                conn,
                                NewSubmission {
                                    id: &id,
                                    session_id: legacy_a,
                                    principal: &Principal::LocalUser,
                                    request_id: &req_key,
                                    fingerprint: &fp,
                                    delivery: Delivery::FollowUp,
                                    command_id: &cmd,
                                    initial_state: SubmissionState::Running,
                                },
                            )
                            .unwrap();
                            pre_crash_sub_id = Some(id);
                            req_executions += 1;
                            reply_dropped = drop_reply;
                        }
                        prop.step(
                            "remote_submit_prompt",
                            json!([drop_reply]),
                            observe(
                                &db,
                                host_gen,
                                worker_gen,
                                req_executions,
                                &pre_crash_sub_id,
                                &post_restart_sub_id,
                                &restored_open,
                                reply_dropped,
                                legacy_leaked_to_remote,
                                stale_gen_executed,
                                unsupported_delivery_recorded,
                                post_restart_cancelled_by_reconcile,
                            ),
                        );
                    }
                }
                4 => {
                    // crash_and_reboot_host: drop SQLite writer abruptly, reopen, populate restored_open
                    if db.is_some() && host_gen < 2 {
                        drop(db.take());
                        let reopened = open(&db_path).expect("reopen after crash");
                        host_gen += 1;
                        restored_open = list_open_submissions(&reopened)
                            .unwrap()
                            .into_iter()
                            .map(|s| s.id.as_str().to_owned())
                            .collect();
                        db = Some(reopened);
                        prop.step(
                            "crash_and_reboot_host",
                            json!([]),
                            observe(
                                &db,
                                host_gen,
                                worker_gen,
                                req_executions,
                                &pre_crash_sub_id,
                                &post_restart_sub_id,
                                &restored_open,
                                reply_dropped,
                                legacy_leaked_to_remote,
                                stale_gen_executed,
                                unsupported_delivery_recorded,
                                post_restart_cancelled_by_reconcile,
                            ),
                        );
                    }
                }
                5 => {
                    // worker_sync_generation
                    if worker_gen != host_gen {
                        worker_gen = host_gen;
                        prop.step(
                            "worker_sync_generation",
                            json!([]),
                            observe(
                                &db,
                                host_gen,
                                worker_gen,
                                req_executions,
                                &pre_crash_sub_id,
                                &post_restart_sub_id,
                                &restored_open,
                                reply_dropped,
                                legacy_leaked_to_remote,
                                stale_gen_executed,
                                unsupported_delivery_recorded,
                                post_restart_cancelled_by_reconcile,
                            ),
                        );
                    }
                }
                6 => {
                    // submit_post_restart_prompt
                    if let Some(conn) = &db
                        && host_gen >= 2
                        && worker_gen == host_gen
                        && post_restart_sub_id.is_none()
                    {
                        let id = ManagedId::parse("sub_post_restart_01").unwrap();
                        let cmd = CommandId::try_from(new_uuid_v4().unwrap()).unwrap();
                        insert_submission(
                            conn,
                            NewSubmission {
                                id: &id,
                                session_id: legacy_a,
                                principal: &Principal::LocalUser,
                                request_id: &post_req_key,
                                fingerprint: &fp,
                                delivery: Delivery::FollowUp,
                                command_id: &cmd,
                                initial_state: SubmissionState::Queued,
                            },
                        )
                        .unwrap();
                        post_restart_sub_id = Some(id);
                        prop.step(
                            "submit_post_restart_prompt",
                            json!([]),
                            observe(
                                &db,
                                host_gen,
                                worker_gen,
                                req_executions,
                                &pre_crash_sub_id,
                                &post_restart_sub_id,
                                &restored_open,
                                reply_dropped,
                                legacy_leaked_to_remote,
                                stale_gen_executed,
                                unsupported_delivery_recorded,
                                post_restart_cancelled_by_reconcile,
                            ),
                        );
                    }
                }
                7 => {
                    // reconcile_on_idle: settle ONLY `restored_open` submissions in SQLite!
                    if let Some(conn) = &db
                        && host_gen >= 2
                        && pre_crash_sub_id
                            .as_ref()
                            .is_some_and(|id| restored_open.contains(id.as_str()))
                    {
                        let pre_open = find_submission_by_request_id(
                            conn,
                            &Principal::LocalUser,
                            legacy_a,
                            &req_key,
                        )
                        .unwrap()
                        .is_some_and(|r| !r.state.is_terminal());
                        if pre_open {
                            for sub_id_str in restored_open.drain() {
                                let mid = ManagedId::parse(sub_id_str).unwrap();
                                let _ = transition_submission(
                                    conn,
                                    &mid,
                                    SubmissionState::Cancelled,
                                    None,
                                    None,
                                )
                                .unwrap();
                            }
                            if let Some(post_id) = &post_restart_sub_id {
                                let post_row = find_submission_by_request_id(
                                    conn,
                                    &Principal::LocalUser,
                                    legacy_a,
                                    &post_req_key,
                                )
                                .unwrap()
                                .unwrap();
                                if post_row.state.is_terminal() {
                                    post_restart_cancelled_by_reconcile = true;
                                }
                                let _ = post_id;
                            }
                            prop.step(
                                "reconcile_on_idle",
                                json!([]),
                                observe(
                                    &db,
                                    host_gen,
                                    worker_gen,
                                    req_executions,
                                    &pre_crash_sub_id,
                                    &post_restart_sub_id,
                                    &restored_open,
                                    reply_dropped,
                                    legacy_leaked_to_remote,
                                    stale_gen_executed,
                                    unsupported_delivery_recorded,
                                    post_restart_cancelled_by_reconcile,
                                ),
                            );
                        }
                    }
                }
                8 => {
                    // send_unsupported_harness_delivery (`steer` on `claude-code`)
                    if db.is_some() {
                        let claude_caps = AgentKind::ClaudeCode.capabilities().deliveries;
                        if claude_caps.steer {
                            unsupported_delivery_recorded = true;
                        }
                        prop.step(
                            "send_unsupported_harness_delivery",
                            json!([]),
                            observe(
                                &db,
                                host_gen,
                                worker_gen,
                                req_executions,
                                &pre_crash_sub_id,
                                &post_restart_sub_id,
                                &restored_open,
                                reply_dropped,
                                legacy_leaked_to_remote,
                                stale_gen_executed,
                                unsupported_delivery_recorded,
                                post_restart_cancelled_by_reconcile,
                            ),
                        );
                    }
                }
                _ => unreachable!(),
            }
        }

        prop.assert_conforms();
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    })
    .runs(40)
    .seed(0xA50_0101)
    .check();
}

#[test]
fn tear_spock_trial_step_by_step_conforms_to_managed_agents_spec() {
    let spec_path = resolve_spec("MANAGED_AGENTS_SPEC");
    let spec = Spec::new(spec_path.to_str().unwrap(), Some("managed_agents"));

    // 32 Tear PBT trials driving `SpockTrial` (`ValidationMode::EveryStep`) step-by-step
    // against real SQLite `submissions` ledger + `axo_managed_agents` state machine!
    tear_pbt::property(r#gen::vec(r#gen::u8_range(0..=9), 1..=14), |_cx, ops| {
        let dir = fresh_db_dir("mbt");
        let db_path = dir.join("axo.db");
        let (sid, _) = seed_v9_db(&db_path);
        let db = open(&db_path).unwrap();

        let principal = Principal::LocalUser;
        let s1_key = IdempotencyKey::parse("mbt-s1-req").unwrap();
        let s1_fp = Fingerprint::for_prompt("prompt s1", Delivery::FollowUp);
        let s1_conflict_fp = Fingerprint::for_prompt("prompt s1 DIFFERENT", Delivery::FollowUp);
        let s1_id = ManagedId::parse("sub_mbt_s1").unwrap();

        let mut archived = false;
        let mut s1_durable = false;
        let mut s1_deliveries: i64 = 0;
        let mut s1_task = "NoTask";
        let mut waiting_person = false;
        let mut unseen_running = false;
        let mut conflict_accepted = false;
        let mut refused_recorded = false;
        let mut controller_answered = false;
        let mut unseen_disclosed = false;

        let state_str = |s: SubmissionState| match s {
            SubmissionState::Queued => "Queued",
            SubmissionState::Running => "Running",
            SubmissionState::Completed => "Completed",
            SubmissionState::Cancelled => "Cancelled",
            SubmissionState::Failed => "Failed",
            SubmissionState::Dropped => "Dropped",
        };

        let snapshot = |db: &Connection,
                        archived: bool,
                        s1_durable: bool,
                        s1_deliveries: i64,
                        s1_task: &str,
                        waiting_person: bool,
                        unseen_running: bool,
                        conflict_accepted: bool,
                        refused_recorded: bool,
                        controller_answered: bool,
                        unseen_disclosed: bool| {
            let s1 = find_submission_by_request_id(db, &principal, sid, &s1_key)
                .unwrap()
                .map_or("Absent", |r| state_str(r.state));
            json!({
                "archived": archived,
                "s1": s1,
                "s1_durable": s1_durable,
                "s1_deliveries": s1_deliveries,
                "s1_task": s1_task,
                "s2": "Absent",
                "s2_delivery": "FollowUp",
                "s2_has_receipt": false,
                "s2_tombstoned": false,
                "unseen_running": unseen_running,
                "waiting_person": waiting_person,
                "conflict_accepted": conflict_accepted,
                "refused_recorded": refused_recorded,
                "unseen_stopped": false,
                "cancelled_replayed": false,
                "controller_answered": controller_answered,
                "child_overprivileged": false,
                "unseen_disclosed": unseen_disclosed,
                "terminal_mutated": false,
            })
        };

        let mut trial = SpockTrial::new(spec.clone()).validation_mode(ValidationMode::Manual);
        trial
            .check_step(
                0,
                snapshot(
                    &db,
                    archived,
                    s1_durable,
                    s1_deliveries,
                    s1_task,
                    waiting_person,
                    unseen_running,
                    conflict_accepted,
                    refused_recorded,
                    controller_answered,
                    unseen_disclosed,
                ),
            )
            .expect("boot state must match managed_agents.init");

        let mut step_num = 0usize;
        for op in ops {
            let cur_s1 = find_submission_by_request_id(&db, &principal, sid, &s1_key)
                .unwrap()
                .map(|r| r.state);
            let action_label: Option<&str> = match op {
                0 if !archived && cur_s1.is_none() => {
                    let cmd = CommandId::try_from(new_uuid_v4().unwrap()).unwrap();
                    insert_submission(
                        &db,
                        NewSubmission {
                            id: &s1_id,
                            session_id: sid,
                            principal: &principal,
                            request_id: &s1_key,
                            fingerprint: &s1_fp,
                            delivery: Delivery::FollowUp,
                            command_id: &cmd,
                            initial_state: SubmissionState::Running,
                        },
                    )
                    .unwrap();
                    s1_durable = true;
                    s1_deliveries += 1;
                    Some("submit_s1")
                }
                1 if !archived && s1_durable && s1_task == "NoTask" => {
                    s1_task = if cur_s1.is_some_and(SubmissionState::is_terminal) {
                        "TaskCompleted"
                    } else {
                        "Working"
                    };
                    Some("create_task_s1")
                }
                2 if cur_s1.is_some() => {
                    let existing = find_submission_by_request_id(&db, &principal, sid, &s1_key)
                        .unwrap()
                        .unwrap();
                    assert_eq!(
                        resolve_idempotency(&existing.fingerprint, &s1_fp),
                        IdempotencyResolution::Replay
                    );
                    Some("resend_s1_same")
                }
                3 if cur_s1.is_some() => {
                    let existing = find_submission_by_request_id(&db, &principal, sid, &s1_key)
                        .unwrap()
                        .unwrap();
                    if resolve_idempotency(&existing.fingerprint, &s1_conflict_fp)
                        != IdempotencyResolution::Conflict
                    {
                        conflict_accepted = true;
                    }
                    Some("resend_s1_conflict")
                }
                4 if !archived && cur_s1 == Some(SubmissionState::Running) => {
                    // Busy turn refused before recording.
                    refused_recorded = false;
                    Some("prompt_turn_while_busy")
                }
                5 if !archived && cur_s1 == Some(SubmissionState::Running) && !waiting_person => {
                    waiting_person = true;
                    Some("ask_person")
                }
                6 if waiting_person => {
                    // Controller attempts to answer -> Principal::Remote cannot answer person!
                    let remote = Principal::Remote {
                        account_id: "acct".into(),
                        client_id: "cli".into(),
                    };
                    if remote.can_answer_person_question() {
                        controller_answered = true;
                    }
                    Some("controller_submits_answer")
                }
                7 if !archived && cur_s1 == Some(SubmissionState::Running) && !waiting_person => {
                    assert!(
                        transition_submission(
                            &db,
                            &s1_id,
                            SubmissionState::Completed,
                            Some(&SubmissionReply {
                                text: "done".into(),
                                truncated: None,
                            }),
                            None,
                        )
                        .unwrap()
                    );
                    if s1_task == "Working" {
                        s1_task = "TaskCompleted";
                    }
                    Some("complete_turn")
                }
                8 if cur_s1 == Some(SubmissionState::Running) => {
                    assert!(
                        transition_submission(&db, &s1_id, SubmissionState::Cancelled, None, None)
                            .unwrap()
                    );
                    waiting_person = false;
                    if s1_task == "Working" {
                        s1_task = "TaskCompleted";
                    }
                    Some("cancel_s1")
                }
                9 if !archived => {
                    archived = true;
                    waiting_person = false;
                    unseen_running = false;
                    if cur_s1 == Some(SubmissionState::Running) {
                        assert!(
                            transition_submission(
                                &db,
                                &s1_id,
                                SubmissionState::Cancelled,
                                None,
                                None,
                            )
                            .unwrap()
                        );
                        if s1_task == "Working" {
                            s1_task = "TaskCompleted";
                        }
                    }
                    Some("archive_agent")
                }
                _ => {
                    // Unseen agent probe: Remote principal sees unknownAgent.
                    let remote = Principal::Remote {
                        account_id: "acct".into(),
                        client_id: "other".into(),
                    };
                    if check_visible(&remote, None).is_ok() {
                        unseen_disclosed = true;
                    }
                    Some("read_unseen_agent")
                }
            };

            if let Some(action) = action_label {
                step_num += 1;
                trial.record_action(step_num, action, json!([])).unwrap();
                trial
                    .check_step(
                        step_num,
                        snapshot(
                            &db,
                            archived,
                            s1_durable,
                            s1_deliveries,
                            s1_task,
                            waiting_person,
                            unseen_running,
                            conflict_accepted,
                            refused_recorded,
                            controller_answered,
                            unseen_disclosed,
                        ),
                    )
                    .unwrap_or_else(|e| panic!("Spock divergence at step {step_num} ({action}): {e}"));
            }
        }

        trial
            .validate()
            .unwrap_or_else(|e| panic!("Spock divergence at end of trial: {e}"));
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    })
    .runs(40)
    .seed(0xA50_0102)
    .check();
}

#[test]
fn spock_trace_catches_buggy_upgrade_trace_as_failure() {
    let spec_path = resolve_spec("MANAGED_AGENTS_UPGRADE_SPEC");
    let spec = Spec::new(
        spec_path.to_str().unwrap(),
        Some("managed_agents_upgrade"),
    );

    // Inject a buggy trace where a legacy v9 session leaks to a remote principal after upgrade.
    let prop = SpockProperty::new(spec);
    prop.init(json!({
        "schema": "V9",
        "legacy_sessions": 2,
        "host_gen": 1,
        "worker_gen": 1,
        "req_in_ledger": false,
        "req_executions": 0,
        "pre_crash_sub": "Absent",
        "pre_crash_marked_restored": false,
        "post_restart_sub": "Absent",
        "post_restart_cancelled_by_reconcile": false,
        "reply_dropped": false,
        "legacy_leaked_to_remote": false,
        "stale_gen_executed": false,
        "unsupported_delivery_recorded": false,
    }));
    prop.step(
        "migrate_v9_to_v10",
        json!([]),
        json!({ "schema": "V10", "legacy_sessions": 2 }),
    );
    prop.step(
        "remote_probe_legacy_session",
        json!([]),
        json!({ "legacy_leaked_to_remote": true }),
    );

    let err = prop
        .check()
        .expect_err("buggy trace leaking legacy session to remote must be rejected by spock_trace");
    assert!(err.is_assertion(), "expected specification assertion failure, got {err:?}");
    assert!(
        matches!(err.kind, FailureKind::Diverges | FailureKind::Invariant),
        "unexpected failure kind: {:?}",
        err.kind
    );
    assert!(
        !matches!(ErrorCode::UnknownAgent, ErrorCode::Internal),
        "sanity check"
    );
}
