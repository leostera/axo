//! Live upgrade-safety (schema v8/v9 -> v10) and crash/tear durability torture tests
//! for `axo_store` (RFD0101).
//!
//! Proves that upgrading an existing user's SQLite catalog from schema v9 (or v8) to v10:
//! 1. Preserves every pre-existing open and archived session + shell with zero data loss.
//! 2. Leaves pre-existing sessions unowned (`owner == None`): visible to `Person`/`LocalUser`,
//!    hidden (`unknownAgent`) from `Session` and `Remote` principals.
//! 3. Passes `PRAGMA integrity_check` and `PRAGMA foreign_key_check` after upgrade, reopen,
//!    and concurrent WAL reader/writer teardown cycles.
//! 4. Enforces `UNIQUE(principal, session_id, request_id)` and terminal immutability on
//!    submissions recorded against migrated legacy sessions.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axo_managed_agents::{
    Delivery, ErrorCode, Fingerprint, IdempotencyKey, ManagedId, Principal, SubmissionReply,
    SubmissionState, check_visible,
};
use axo_protocol::commands::CommandId;
use axo_protocol::{SessionId, new_uuid_v4};
use axo_store::{
    NewSubmission, SCHEMA_VERSION, find_agent_owner_by_session, find_submission_by_request_id,
    insert_submission, list_open_submissions, open, open_reader, record_agent_owner,
    transition_submission,
};
use rusqlite::{Connection, params};

fn temp_db_path(tag: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let idx = NEXT.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("axo-upgrade-{tag}-{idx}-{nanos}"));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("axo.db")
}

/// Builds a genuine pre-RFD0101 schema v9 database (UUID-keyed sessions, no `agent_owners`
/// or `submissions` tables yet).
fn create_v9_catalog(path: &PathBuf) -> (SessionId, SessionId, SessionId) {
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

    let pi_open = SessionId::new_v4().unwrap();
    let claude_open = SessionId::new_v4().unwrap();
    let archived = SessionId::new_v4().unwrap();

    db.execute(
        "INSERT INTO sessions (id, initial_pwd, state, created_at, name, agent)
         VALUES (?1, '/tmp/ws-a', 'open', 1700000001, 'Existing Pi', 'pi')",
        params![pi_open.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO sessions (id, initial_pwd, state, created_at, name, agent)
         VALUES (?1, '/tmp/ws-b', 'open', 1700000002, 'Existing Claude', 'claude-code')",
        params![claude_open.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO sessions (id, initial_pwd, state, created_at, archived_at, termination_reason, name, agent)
         VALUES (?1, '/tmp/ws-old', 'archived', 1700000000, 1700000010, 'user_closed', 'Old Archived', 'codex')",
        params![archived.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO shells (session_id, initial_pwd, state, created_at)
         VALUES (?1, '/tmp/ws-a', 'open', 1700000001)",
        params![pi_open.to_string()],
    )
    .unwrap();
    db.pragma_update(None, "user_version", 9).unwrap();
    drop(db);
    (pi_open, claude_open, archived)
}

fn assert_db_healthy(db: &Connection) {
    let integrity: String = db
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(integrity, "ok");

    let mut fk_stmt = db.prepare("PRAGMA foreign_key_check").unwrap();
    let fk_violations: Vec<String> = fk_stmt
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    assert!(
        fk_violations.is_empty(),
        "foreign key violations: {fk_violations:?}"
    );
}

#[test]
fn upgrade_v9_to_v10_preserves_every_session_and_enforces_visibility() {
    let path = temp_db_path("v9-to-v10");
    let (pi_open, claude_open, archived) = create_v9_catalog(&path);

    // Reader MUST refuse a pre-upgrade v9 catalog before writer migrates it.
    assert!(open_reader(&path).is_err());

    // Writer opens and atomically migrates v9 -> v10.
    let db = open(&path).expect("v9 -> v10 migration must succeed");
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    assert_db_healthy(&db);

    // No `.pre-uuid` backup should be created when upgrading from v9 (already UUID-keyed).
    assert!(!axo_store::pre_uuid_backup_path(&path).exists());

    // Every pre-existing session and shell row is intact.
    let session_count: i64 = db
        .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(session_count, 3);
    let shell_count: i64 = db
        .query_row("SELECT COUNT(*) FROM shells", [], |row| row.get(0))
        .unwrap();
    assert_eq!(shell_count, 1);

    // Pre-existing v9 sessions have NO `agent_owners` row -> visible to Person & LocalUser,
    // strictly hidden (`unknownAgent`) from Session & Remote principals!
    for sid in [pi_open, claude_open, archived] {
        let owner = find_agent_owner_by_session(&db, sid).unwrap();
        assert!(owner.is_none(), "legacy session {sid} must start unowned");
        assert!(check_visible(&Principal::Person, None).is_ok());
        assert!(check_visible(&Principal::LocalUser, None).is_ok());
        assert_eq!(
            check_visible(
                &Principal::Session {
                    session_id: pi_open.to_string()
                },
                None
            )
            .unwrap_err()
            .code,
            ErrorCode::UnknownAgent
        );
        assert_eq!(
            check_visible(
                &Principal::Remote {
                    account_id: "acct-1".into(),
                    client_id: "tok-1".into(),
                },
                None
            )
            .unwrap_err()
            .code,
            ErrorCode::UnknownAgent
        );
    }

    // Managed-agents submissions work immediately against migrated v9 sessions with full
    // UNIQUE(principal, session_id, request_id) and terminal immutability guarantees.
    let sub_id = ManagedId::parse("sub_migrated_01").unwrap();
    let req_id = IdempotencyKey::parse("req_migrated_01").unwrap();
    let fp = Fingerprint::for_prompt("post-upgrade prompt", Delivery::FollowUp);
    let cmd_1 = CommandId::try_from(new_uuid_v4().unwrap()).unwrap();
    insert_submission(
        &db,
        NewSubmission {
            id: &sub_id,
            session_id: pi_open,
            principal: &Principal::LocalUser,
            request_id: &req_id,
            fingerprint: &fp,
            delivery: Delivery::FollowUp,
            command_id: &cmd_1,
            initial_state: SubmissionState::Queued,
        },
    )
    .expect("submission against migrated v9 session must succeed");

    // Duplicate (principal, session_id, request_id) is rejected by SQLite UNIQUE constraint.
    let dup_id = ManagedId::parse("sub_migrated_02").unwrap();
    let cmd_2 = CommandId::try_from(new_uuid_v4().unwrap()).unwrap();
    assert!(
        insert_submission(
            &db,
            NewSubmission {
                id: &dup_id,
                session_id: pi_open,
                principal: &Principal::LocalUser,
                request_id: &req_id,
                fingerprint: &fp,
                delivery: Delivery::FollowUp,
                command_id: &cmd_2,
                initial_state: SubmissionState::Queued,
            },
        )
        .is_err()
    );

    // State machine requires Queued -> Running -> Completed; Queued -> Completed is rejected!
    assert!(
        !transition_submission(&db, &sub_id, SubmissionState::Completed, None, None).unwrap()
    );
    assert!(
        transition_submission(&db, &sub_id, SubmissionState::Running, None, None).unwrap()
    );
    assert!(
        transition_submission(
            &db,
            &sub_id,
            SubmissionState::Completed,
            Some(&SubmissionReply {
                text: "done".into(),
                truncated: None,
            }),
            None,
        )
        .unwrap()
    );
    // Terminal immutability: once Completed, cannot flip to Cancelled.
    assert!(
        !transition_submission(&db, &sub_id, SubmissionState::Cancelled, None, None).unwrap()
    );

    // Reader now opens cleanly and sees the migrated state; writer re-open is idempotent.
    let reader = open_reader(&path).expect("reader must open upgraded v10 catalog");
    let found = find_submission_by_request_id(
        &reader.into_connection(),
        &Principal::LocalUser,
        pi_open,
        &req_id,
    )
    .unwrap()
    .expect("reader must see committed submission");
    assert_eq!(found.state, SubmissionState::Completed);

    drop(db);
    let reopened = open(&path).expect("re-opening v10 catalog must be idempotent");
    assert_db_healthy(&reopened);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn upgrade_v8_integer_sessions_to_v10_rekeys_and_creates_managed_tables() {
    let path = temp_db_path("v8-to-v10");
    {
        let db = Connection::open(&path).unwrap();
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
        db.execute_batch(
            "CREATE TABLE sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                initial_pwd TEXT NOT NULL,
                state TEXT NOT NULL CHECK (state IN ('open', 'archived')),
                created_at INTEGER NOT NULL,
                archived_at INTEGER,
                termination_reason TEXT,
                session_uuid TEXT
            );
            CREATE TABLE shells (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id INTEGER NOT NULL REFERENCES sessions(id),
                initial_pwd TEXT NOT NULL,
                state TEXT NOT NULL CHECK (state IN ('open', 'archived')),
                created_at INTEGER NOT NULL,
                archived_at INTEGER,
                termination_reason TEXT
            );
            INSERT INTO sessions (initial_pwd, state, created_at, session_uuid)
            VALUES ('/tmp/legacy-ws', 'open', 1690000000, '11111111-1111-4111-8111-111111111111');
            INSERT INTO shells (session_id, initial_pwd, state, created_at)
            VALUES (1, '/tmp/legacy-ws', 'open', 1690000000);",
        )
        .unwrap();
        db.pragma_update(None, "user_version", 8).unwrap();
    }

    let db = open(&path).expect("v8 -> v10 migration must succeed");
    assert_db_healthy(&db);
    assert!(
        axo_store::pre_uuid_backup_path(&path).exists(),
        "v8 upgrade must keep .pre-uuid safety backup"
    );

    let sid = SessionId::parse("11111111-1111-4111-8111-111111111111").unwrap();
    let idem = IdempotencyKey::parse("idem-after-v8").unwrap();
    let fp = Fingerprint::for_create("pi", Some("migrated"), None, None, None);
    record_agent_owner(&db, sid, &Principal::LocalUser, Some((&idem, &fp)))
        .expect("agent_owners FK must accept rekeyed UUID session");

    let owner = find_agent_owner_by_session(&db, sid).unwrap().unwrap();
    assert_eq!(owner.principal, Principal::LocalUser);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn wal_crash_teardown_and_concurrent_readers_preserve_committed_ledger() {
    let path = temp_db_path("wal-tear");
    let (pi_open, _, _) = create_v9_catalog(&path);
    let db = open(&path).unwrap();
    drop(db);

    // 10 rapid commit + abrupt drop/reopen cycles with concurrent read-only snapshots.
    for round in 0..10usize {
        let writer = open(&path).unwrap();
        let reader = open_reader(&path).unwrap();

        let sub_id = ManagedId::parse(format!("sub_tear_{round}")).unwrap();
        let req_id = IdempotencyKey::parse(format!("req_tear_{round}")).unwrap();
        let fp = Fingerprint::for_prompt(&format!("payload {round}"), Delivery::FollowUp);
        let cmd_id = CommandId::try_from(new_uuid_v4().unwrap()).unwrap();

        insert_submission(
            &writer,
            NewSubmission {
                id: &sub_id,
                session_id: pi_open,
                principal: &Principal::LocalUser,
                request_id: &req_id,
                fingerprint: &fp,
                delivery: Delivery::FollowUp,
                command_id: &cmd_id,
                initial_state: SubmissionState::Queued,
            },
        )
        .unwrap();

        if round % 2 == 0 {
            assert!(
                transition_submission(&writer, &sub_id, SubmissionState::Running, None, None)
                    .unwrap()
            );
            assert!(
                transition_submission(
                    &writer,
                    &sub_id,
                    SubmissionState::Completed,
                    Some(&SubmissionReply {
                        text: format!("ok {round}"),
                        truncated: None,
                    }),
                    None,
                )
                .unwrap()
            );
        }

        // Concurrent reader sees consistent snapshot and valid integrity.
        let rconn = reader.into_connection();
        assert_db_healthy(&rconn);
        assert!(
            find_submission_by_request_id(&rconn, &Principal::LocalUser, pi_open, &req_id)
                .unwrap()
                .is_some()
        );
        // Simulate abrupt teardown of writer + reader without explicit checkpoint.
        drop(rconn);
        drop(writer);
    }

    let final_db = open(&path).unwrap();
    assert_db_healthy(&final_db);
    let open_subs = list_open_submissions(&final_db).unwrap();
    assert_eq!(open_subs.len(), 5, "exact 5 unsettled submissions must survive crash/reopen");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}
