//! Durable ledgers for `dev.leostera.mcp/managed-agents` (RFD0101):
//!
//! - `agent_owners`: records which [`Principal`] created a Session and its `idempotencyKey` +
//!   [`Fingerprint`] (retained even after the Session is archived, per §7.1).
//! - `submissions`: records each `(principal, session_id, request_id)` submission before delivery,
//!   linking it to its harness [`CommandId`] and tracking its state machine to terminal settlement.

use std::io;

use axo_managed_agents::{
    Delivery, Fingerprint, IdempotencyKey, ManagedId, Principal, SubmissionError, SubmissionReply,
    SubmissionState, state::can_transition,
};
use axo_protocol::SessionId;
use axo_protocol::commands::CommandId;
use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::rows::{expect_one_row, stored_session_id, unix_timestamp};

/// A row in `agent_owners`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentOwnerRow {
    pub session_id: SessionId,
    pub principal: Principal,
    pub idempotency_key: Option<IdempotencyKey>,
    pub fingerprint: Option<Fingerprint>,
    pub created_at: i64,
}

/// Records ownership (and optional create idempotency key + fingerprint) for `session_id`.
pub fn record_agent_owner(
    database: &Connection,
    session_id: SessionId,
    principal: &Principal,
    idempotency: Option<(&IdempotencyKey, &Fingerprint)>,
) -> io::Result<AgentOwnerRow> {
    let created_at = unix_timestamp();
    let (key_str, fp_str) = match idempotency {
        Some((key, fp)) => (Some(key.as_str()), Some(fp.as_str())),
        None => (None, None),
    };
    database
        .execute(
            "INSERT INTO agent_owners (session_id, principal, idempotency_key, fingerprint, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id) DO UPDATE SET
                idempotency_key = COALESCE(agent_owners.idempotency_key, excluded.idempotency_key),
                fingerprint = COALESCE(agent_owners.fingerprint, excluded.fingerprint)",
            params![
                session_id.to_string(),
                principal.canonical_key(),
                key_str,
                fp_str,
                created_at,
            ],
        )
        .map_err(io::Error::other)?;
    Ok(AgentOwnerRow {
        session_id,
        principal: principal.clone(),
        idempotency_key: idempotency.map(|(k, _)| k.clone()),
        fingerprint: idempotency.map(|(_, f)| f.clone()),
        created_at,
    })
}

pub fn find_agent_owner_by_session(
    database: &Connection,
    session_id: SessionId,
) -> io::Result<Option<AgentOwnerRow>> {
    database
        .query_row(
            "SELECT session_id, principal, idempotency_key, fingerprint, created_at
             FROM agent_owners
             WHERE session_id = ?1",
            params![session_id.to_string()],
            parse_agent_owner_row,
        )
        .optional()
        .map_err(io::Error::other)
}

pub fn find_agent_owner_by_idempotency_key(
    database: &Connection,
    principal: &Principal,
    key: &IdempotencyKey,
) -> io::Result<Option<AgentOwnerRow>> {
    database
        .query_row(
            "SELECT session_id, principal, idempotency_key, fingerprint, created_at
             FROM agent_owners
             WHERE principal = ?1 AND idempotency_key = ?2",
            params![principal.canonical_key(), key.as_str()],
            parse_agent_owner_row,
        )
        .optional()
        .map_err(io::Error::other)
}

pub fn list_session_ids_owned_by(
    database: &Connection,
    principal: &Principal,
) -> io::Result<Vec<SessionId>> {
    let mut stmt = database
        .prepare("SELECT session_id FROM agent_owners WHERE principal = ?1 ORDER BY created_at DESC")
        .map_err(io::Error::other)?;
    let rows = stmt
        .query_map(params![principal.canonical_key()], |row| {
            stored_session_id(row.get::<_, String>(0)?)
        })
        .map_err(io::Error::other)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

fn parse_agent_owner_row(row: &Row<'_>) -> rusqlite::Result<AgentOwnerRow> {
    let session_id = stored_session_id(row.get::<_, String>(0)?)?;
    let raw_principal: String = row.get(1)?;
    let principal = Principal::parse_canonical_key(&raw_principal).map_err(sql_parse_err)?;
    let idempotency_key = row
        .get::<_, Option<String>>(2)?
        .map(IdempotencyKey::parse)
        .transpose()
        .map_err(sql_parse_err)?;
    let fingerprint = row
        .get::<_, Option<String>>(3)?
        .map(Fingerprint::parse)
        .transpose()
        .map_err(sql_parse_err)?;
    let created_at: i64 = row.get(4)?;
    Ok(AgentOwnerRow {
        session_id,
        principal,
        idempotency_key,
        fingerprint,
        created_at,
    })
}

/// A durable prompt submission row in `submissions`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SubmissionRow {
    pub id: ManagedId,
    pub session_id: SessionId,
    pub principal: Principal,
    pub request_id: IdempotencyKey,
    pub fingerprint: Fingerprint,
    pub delivery: Delivery,
    pub command_id: CommandId,
    pub state: SubmissionState,
    pub reply: Option<SubmissionReply>,
    pub error: Option<SubmissionError>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Inputs required to durably insert a new submission before delivery (§7.2).
pub struct NewSubmission<'a> {
    pub id: &'a ManagedId,
    pub session_id: SessionId,
    pub principal: &'a Principal,
    pub request_id: &'a IdempotencyKey,
    pub fingerprint: &'a Fingerprint,
    pub delivery: Delivery,
    pub command_id: &'a CommandId,
    pub initial_state: SubmissionState,
}

/// Durably inserts a new submission into `submissions`.
///
/// Rejects terminal `initial_state` and surfaces `(principal, session_id, request_id)` uniqueness
/// violations as `io::ErrorKind::AlreadyExists`.
pub fn insert_submission(
    database: &Connection,
    new: NewSubmission<'_>,
) -> io::Result<SubmissionRow> {
    if new.initial_state.is_terminal() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "new submission must start in an open state",
        ));
    }
    let now = unix_timestamp();
    let result = database.execute(
        "INSERT INTO submissions (
            id, session_id, principal, request_id, fingerprint, delivery,
            command_id, state, reply, error, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL, ?9, ?9)",
        params![
            new.id.as_str(),
            new.session_id.to_string(),
            new.principal.canonical_key(),
            new.request_id.as_str(),
            new.fingerprint.as_str(),
            new.delivery.as_str(),
            new.command_id.as_str(),
            new.initial_state.as_str(),
            now,
        ],
    );
    match result {
        Ok(_) => Ok(SubmissionRow {
            id: new.id.clone(),
            session_id: new.session_id,
            principal: new.principal.clone(),
            request_id: new.request_id.clone(),
            fingerprint: new.fingerprint.clone(),
            delivery: new.delivery,
            command_id: new.command_id.clone(),
            state: new.initial_state,
            reply: None,
            error: None,
            created_at: now,
            updated_at: now,
        }),
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "submission already recorded for (principal, session_id, request_id)",
            ))
        }
        Err(err) => Err(io::Error::other(err)),
    }
}

/// Removes an un-dispatched submission when delivery was definitively refused before reaching the
/// agent (§5.4).
pub fn delete_submission(database: &Connection, id: &ManagedId) -> io::Result<()> {
    let changed = database
        .execute("DELETE FROM submissions WHERE id = ?1", params![id.as_str()])
        .map_err(io::Error::other)?;
    expect_one_row(changed, "submission not found")
}

pub fn get_submission(
    database: &Connection,
    session_id: SessionId,
    id: &ManagedId,
) -> io::Result<Option<SubmissionRow>> {
    database
        .query_row(
            "SELECT id, session_id, principal, request_id, fingerprint, delivery,
                    command_id, state, reply, error, created_at, updated_at
             FROM submissions
             WHERE id = ?1 AND session_id = ?2",
            params![id.as_str(), session_id.to_string()],
            parse_submission_row,
        )
        .optional()
        .map_err(io::Error::other)
}

/// Looks up a submission by its global ID alone (for MCP `tasks/get` and `tasks/cancel`, where
/// `taskId == submissionId`; callers MUST still check visibility on the returned `session_id`).
pub fn get_submission_by_id(
    database: &Connection,
    id: &ManagedId,
) -> io::Result<Option<SubmissionRow>> {
    database
        .query_row(
            "SELECT id, session_id, principal, request_id, fingerprint, delivery,
                    command_id, state, reply, error, created_at, updated_at
             FROM submissions
             WHERE id = ?1",
            params![id.as_str()],
            parse_submission_row,
        )
        .optional()
        .map_err(io::Error::other)
}

/// Lists recent submissions (newest first) for `tasks/list`, bounded by `limit`.
pub fn list_recent_submissions(
    database: &Connection,
    limit: usize,
) -> io::Result<Vec<SubmissionRow>> {
    let mut stmt = database
        .prepare(
            "SELECT id, session_id, principal, request_id, fingerprint, delivery,
                    command_id, state, reply, error, created_at, updated_at
             FROM submissions
             ORDER BY created_at DESC, id DESC
             LIMIT ?1",
        )
        .map_err(io::Error::other)?;
    let rows = stmt
        .query_map(params![limit as i64], parse_submission_row)
        .map_err(io::Error::other)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

pub fn find_submission_by_request_id(
    database: &Connection,
    principal: &Principal,
    session_id: SessionId,
    request_id: &IdempotencyKey,
) -> io::Result<Option<SubmissionRow>> {
    database
        .query_row(
            "SELECT id, session_id, principal, request_id, fingerprint, delivery,
                    command_id, state, reply, error, created_at, updated_at
             FROM submissions
             WHERE principal = ?1 AND session_id = ?2 AND request_id = ?3",
            params![
                principal.canonical_key(),
                session_id.to_string(),
                request_id.as_str(),
            ],
            parse_submission_row,
        )
        .optional()
        .map_err(io::Error::other)
}

pub fn find_submission_by_command_id(
    database: &Connection,
    session_id: SessionId,
    command_id: &CommandId,
) -> io::Result<Option<SubmissionRow>> {
    database
        .query_row(
            "SELECT id, session_id, principal, request_id, fingerprint, delivery,
                    command_id, state, reply, error, created_at, updated_at
             FROM submissions
             WHERE session_id = ?1 AND command_id = ?2",
            params![session_id.to_string(), command_id.as_str()],
            parse_submission_row,
        )
        .optional()
        .map_err(io::Error::other)
}

/// Every non-terminal (`queued` or `running`) submission across all Sessions, for startup
/// transcript reconciliation.
pub fn list_open_submissions(database: &Connection) -> io::Result<Vec<SubmissionRow>> {
    let mut stmt = database
        .prepare(
            "SELECT id, session_id, principal, request_id, fingerprint, delivery,
                    command_id, state, reply, error, created_at, updated_at
             FROM submissions
             WHERE state IN ('queued', 'running')
             ORDER BY created_at ASC, id ASC",
        )
        .map_err(io::Error::other)?;
    let rows = stmt
        .query_map([], parse_submission_row)
        .map_err(io::Error::other)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

pub fn list_submissions_for_session(
    database: &Connection,
    session_id: SessionId,
) -> io::Result<Vec<SubmissionRow>> {
    let mut stmt = database
        .prepare(
            "SELECT id, session_id, principal, request_id, fingerprint, delivery,
                    command_id, state, reply, error, created_at, updated_at
             FROM submissions
             WHERE session_id = ?1
             ORDER BY created_at ASC, id ASC",
        )
        .map_err(io::Error::other)?;
    let rows = stmt
        .query_map(params![session_id.to_string()], parse_submission_row)
        .map_err(io::Error::other)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

pub fn list_open_submissions_for_session(
    database: &Connection,
    session_id: SessionId,
) -> io::Result<Vec<SubmissionRow>> {
    let mut stmt = database
        .prepare(
            "SELECT id, session_id, principal, request_id, fingerprint, delivery,
                    command_id, state, reply, error, created_at, updated_at
             FROM submissions
             WHERE session_id = ?1 AND state IN ('queued', 'running')
             ORDER BY created_at ASC, id ASC",
        )
        .map_err(io::Error::other)?;
    let rows = stmt
        .query_map(params![session_id.to_string()], parse_submission_row)
        .map_err(io::Error::other)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

/// Atomically transitions a submission from its current state to `next_state`.
///
/// Enforces [`can_transition`] in both Rust and the SQL `WHERE` clause so terminal states can
/// never be mutated. Returns `Ok(true)` if the row transitioned, or `Ok(false)` if the submission
/// was already in a terminal (or incompatible) state.
pub fn transition_submission(
    database: &Connection,
    id: &ManagedId,
    next_state: SubmissionState,
    reply: Option<&SubmissionReply>,
    error: Option<&SubmissionError>,
) -> io::Result<bool> {
    let current: Option<String> = database
        .query_row(
            "SELECT state FROM submissions WHERE id = ?1",
            params![id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .map_err(io::Error::other)?;
    let Some(raw_current) = current else {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "submission not found",
        ));
    };
    let current_state = SubmissionState::parse(&raw_current)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.0))?;
    if !can_transition(current_state, next_state) {
        return Ok(false);
    }

    let reply_json = reply
        .map(serde_json::to_string)
        .transpose()
        .map_err(io::Error::other)?;
    let error_json = error
        .map(serde_json::to_string)
        .transpose()
        .map_err(io::Error::other)?;
    let now = unix_timestamp();

    let changed = database
        .execute(
            "UPDATE submissions
             SET state = ?1,
                 reply = COALESCE(?2, reply),
                 error = COALESCE(?3, error),
                 updated_at = ?4
             WHERE id = ?5 AND state = ?6",
            params![
                next_state.as_str(),
                reply_json,
                error_json,
                now,
                id.as_str(),
                current_state.as_str(),
            ],
        )
        .map_err(io::Error::other)?;
    Ok(changed == 1)
}

fn parse_submission_row(row: &Row<'_>) -> rusqlite::Result<SubmissionRow> {
    let id = ManagedId::parse(row.get::<_, String>(0)?).map_err(sql_parse_err)?;
    let session_id = stored_session_id(row.get::<_, String>(1)?)?;
    let principal =
        Principal::parse_canonical_key(&row.get::<_, String>(2)?).map_err(sql_parse_err)?;
    let request_id = IdempotencyKey::parse(row.get::<_, String>(3)?).map_err(sql_parse_err)?;
    let fingerprint = Fingerprint::parse(row.get::<_, String>(4)?).map_err(sql_parse_err)?;
    let delivery = Delivery::parse(&row.get::<_, String>(5)?).map_err(sql_parse_err)?;
    let command_id = CommandId::try_from(row.get::<_, String>(6)?)
        .map_err(|msg| rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, msg.into()))?;
    let state = SubmissionState::parse(&row.get::<_, String>(7)?).map_err(sql_parse_err)?;
    let reply = row
        .get::<_, Option<String>>(8)?
        .map(|s| serde_json::from_str::<SubmissionReply>(&s))
        .transpose()
        .map_err(sql_parse_err)?;
    let error = row
        .get::<_, Option<String>>(9)?
        .map(|s| serde_json::from_str::<SubmissionError>(&s))
        .transpose()
        .map_err(sql_parse_err)?;
    let created_at: i64 = row.get(10)?;
    let updated_at: i64 = row.get(11)?;
    Ok(SubmissionRow {
        id,
        session_id,
        principal,
        request_id,
        fingerprint,
        delivery,
        command_id,
        state,
        reply,
        error,
        created_at,
        updated_at,
    })
}

fn sql_parse_err<E: std::error::Error + Send + Sync + 'static>(err: E) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(err))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DATABASE_FILE;
    use crate::migrations::pre_uuid_backup_path;
    use crate::schema::{SCHEMA_VERSION, open};
    use crate::sessions::archive_session;
    use crate::test_support::{database, insert_session};
    use axo_protocol::new_uuid_v4;

    fn cmd_id() -> CommandId {
        CommandId::try_from(new_uuid_v4().unwrap()).unwrap()
    }

    #[test]
    fn agent_owners_enforce_idempotency_key_uniqueness_and_survive_archive() {
        let mut db = database();
        let s1 = insert_session(&db, "open");
        let s2 = insert_session(&db, "open");
        let principal = Principal::Session {
            session_id: s1.to_string(),
        };
        let key = IdempotencyKey::parse("k_1234567890abcdef").unwrap();
        let fp = Fingerprint::for_create("pi", Some("triage"), None, None, Some("/tmp/ws"));

        let row = record_agent_owner(&db, s1, &principal, Some((&key, &fp))).unwrap();
        assert_eq!(row.session_id, s1);
        assert_eq!(
            find_agent_owner_by_idempotency_key(&db, &principal, &key)
                .unwrap()
                .unwrap()
                .session_id,
            s1
        );

        // Same (principal, idempotency_key) cannot be bound to a second Session.
        assert!(record_agent_owner(&db, s2, &principal, Some((&key, &fp))).is_err());

        // Archiving the Session retains its ownership & idempotency key (§7.1).
        archive_session(&mut db, s1, "archived").unwrap();
        assert_eq!(
            find_agent_owner_by_session(&db, s1)
                .unwrap()
                .unwrap()
                .idempotency_key
                .as_ref(),
            Some(&key)
        );
        assert_eq!(list_session_ids_owned_by(&db, &principal).unwrap(), vec![s1]);
    }

    #[test]
    fn submissions_enforce_uniqueness_open_queries_and_terminal_immutability() {
        let db = database();
        let session = insert_session(&db, "open");
        let principal = Principal::LocalUser;
        let sub_id = ManagedId::parse("sub_01").unwrap();
        let req_id = IdempotencyKey::parse("r_1234567890abcdef").unwrap();
        let fp = Fingerprint::for_prompt("summarize builds", Delivery::FollowUp);
        let command = cmd_id();

        let inserted = insert_submission(
            &db,
            NewSubmission {
                id: &sub_id,
                session_id: session,
                principal: &principal,
                request_id: &req_id,
                fingerprint: &fp,
                delivery: Delivery::FollowUp,
                command_id: &command,
                initial_state: SubmissionState::Queued,
            },
        )
        .unwrap();
        assert_eq!(inserted.state, SubmissionState::Queued);

        // Duplicate (principal, session_id, request_id) rejected as AlreadyExists.
        let dup_err = insert_submission(
            &db,
            NewSubmission {
                id: &ManagedId::parse("sub_02").unwrap(),
                session_id: session,
                principal: &principal,
                request_id: &req_id,
                fingerprint: &fp,
                delivery: Delivery::FollowUp,
                command_id: &cmd_id(),
                initial_state: SubmissionState::Queued,
            },
        )
        .unwrap_err();
        assert_eq!(dup_err.kind(), io::ErrorKind::AlreadyExists);

        assert_eq!(list_open_submissions(&db).unwrap().len(), 1);
        assert_eq!(
            find_submission_by_command_id(&db, session, &command)
                .unwrap()
                .unwrap()
                .id,
            sub_id
        );
        assert_eq!(
            find_submission_by_request_id(&db, &principal, session, &req_id)
                .unwrap()
                .unwrap()
                .id,
            sub_id
        );

        // Queued -> Running -> Completed
        assert!(transition_submission(&db, &sub_id, SubmissionState::Running, None, None).unwrap());
        let reply = SubmissionReply {
            text: "Three builds failed.".to_owned(),
            truncated: None,
        };
        assert!(
            transition_submission(&db, &sub_id, SubmissionState::Completed, Some(&reply), None)
                .unwrap()
        );
        assert!(list_open_submissions(&db).unwrap().is_empty());

        // Terminal state is immutable: trying to cancel or fail returns Ok(false) and keeps reply.
        assert!(
            !transition_submission(&db, &sub_id, SubmissionState::Cancelled, None, None).unwrap()
        );
        let stored = get_submission(&db, session, &sub_id).unwrap().unwrap();
        assert_eq!(stored.state, SubmissionState::Completed);
        assert_eq!(stored.reply, Some(reply));
    }

    #[test]
    fn migrating_v9_to_v10_adds_managed_agent_tables_without_pre_uuid_backup() {
        let dir = std::env::temp_dir().join(format!("axo-store-v9-v10-{}", new_uuid_v4().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DATABASE_FILE);

        // Create a realistic v9 database lacking agent_owners / submissions.
        let db = Connection::open(&path).unwrap();
        let existing_id = SessionId::new_v4().unwrap();
        db.execute_batch(&format!(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE workspaces (
                 workspace_id TEXT PRIMARY KEY, name TEXT NOT NULL, directory_path TEXT NOT NULL,
                 directory_bookmark TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, archived_at INTEGER
             );
             CREATE TABLE sessions (
                 id TEXT PRIMARY KEY NOT NULL, initial_pwd TEXT NOT NULL, state TEXT NOT NULL,
                 created_at INTEGER NOT NULL, archived_at INTEGER, termination_reason TEXT,
                 layout_json TEXT, workspace_id TEXT, name TEXT NOT NULL DEFAULT 'Session',
                 manual_name TEXT, last_message_at INTEGER, pi_session_file TEXT,
                 pi_session_id TEXT, pi_bridge_socket_path TEXT, emoji TEXT,
                 agent TEXT NOT NULL DEFAULT 'pi', agent_conversation TEXT
             );
             CREATE TABLE shells (
                 id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
                 initial_pwd TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL,
                 archived_at INTEGER, termination_reason TEXT, role TEXT NOT NULL DEFAULT 'terminal', pane_id TEXT
             );
             INSERT INTO sessions (id, initial_pwd, state, created_at) VALUES ('{existing_id}', '/tmp', 'open', 100);
             PRAGMA user_version = 9;"
        ))
        .unwrap();
        drop(db);

        let migrated = open(&path).unwrap();
        assert_eq!(
            migrated
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
        assert!(
            !pre_uuid_backup_path(&path).exists(),
            "v9 -> v10 must not create a spurious .pre-uuid backup"
        );
        // Foreign key to pre-existing v9 session works cleanly.
        record_agent_owner(&migrated, existing_id, &Principal::Person, None).unwrap();
        assert_eq!(
            find_agent_owner_by_session(&migrated, existing_id)
                .unwrap()
                .unwrap()
                .principal,
            Principal::Person
        );

        drop(migrated);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
