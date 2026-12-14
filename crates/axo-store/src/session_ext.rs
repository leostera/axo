//! SQLite persistence for `dev.leostera.mcp/sessions`:
//! - `session_metadata`: lineage (`parent`), labels (`labels_json`).
//! - `session_idempotency`: durable idempotency ledger keyed by `(principal, op, scope_id, idem_key)`.
//! - Log-only session insertion and complete session erasure.

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::path::{Path, PathBuf};

use axo_agent::pi::BridgeSocketPath;
use axo_managed_agents::sessions::{SessionParent, SessionRelation};
use axo_managed_agents::{Fingerprint, ManagedId};
use axo_protocol::{agent::AgentKind, Layout, SessionId};
use rusqlite::{Connection, OptionalExtension, params};

use crate::rows::{inserted_shell_id, unix_timestamp};
use crate::sessions::{StoredSession, read_open_sessions, write_session_layout};
use crate::shells::insert_terminal_shell;

/// Stored lineage and labels for a session (`session_metadata`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionMetadataRow {
    pub parent: Option<SessionParent>,
    pub labels: BTreeMap<String, String>,
}

/// Stored idempotency entry (`session_idempotency`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionIdempotencyRow {
    pub fingerprint: Fingerprint,
    pub result_json: String,
    pub created_at: i64,
}

/// Summary row for a single session (active or archived) needed by `dev.leostera.mcp/sessions`.
#[derive(Debug, Clone)]
pub struct SessionSummaryRow {
    pub id: SessionId,
    pub name: String,
    pub initial_pwd: PathBuf,
    pub archived: bool,
    pub created_at: i64,
    pub archived_at: Option<i64>,
    pub last_message_at: Option<i64>,
    pub pi_session_file: Option<PathBuf>,
}

pub fn read_session_summary(
    database: &Connection,
    id: SessionId,
) -> io::Result<Option<SessionSummaryRow>> {
    database
        .query_row(
            "SELECT id, COALESCE(manual_name, name), initial_pwd, state, created_at, archived_at, last_message_at, pi_session_file
             FROM sessions WHERE id = ?",
            params![id.to_string()],
            |row| {
                let raw_id: String = row.get(0)?;
                let name: String = row.get(1)?;
                let pwd: String = row.get(2)?;
                let state: String = row.get(3)?;
                let created_at: i64 = row.get(4)?;
                let archived_at: Option<i64> = row.get(5)?;
                let last_message_at: Option<i64> = row.get(6)?;
                let pi_file: Option<String> = row.get(7)?;
                Ok((
                    raw_id,
                    name,
                    pwd,
                    state,
                    created_at,
                    archived_at,
                    last_message_at,
                    pi_file,
                ))
            },
        )
        .optional()
        .map_err(io::Error::other)?
        .map(
            |(raw_id, name, pwd, state, created_at, archived_at, last_message_at, pi_file)| {
                let parsed_id = SessionId::parse(&raw_id).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "invalid session id in catalog")
                })?;
                Ok(SessionSummaryRow {
                    id: parsed_id,
                    name,
                    initial_pwd: PathBuf::from(pwd),
                    archived: state == "archived",
                    created_at,
                    archived_at,
                    last_message_at,
                    pi_session_file: pi_file.map(PathBuf::from),
                })
            },
        )
        .transpose()
}

pub fn read_all_session_summaries(database: &Connection) -> io::Result<Vec<SessionSummaryRow>> {
    let mut stmt = database
        .prepare(
            "SELECT id, COALESCE(manual_name, name), initial_pwd, state, created_at, archived_at, last_message_at, pi_session_file
             FROM sessions
             ORDER BY COALESCE(last_message_at, archived_at, created_at) DESC, id DESC",
        )
        .map_err(io::Error::other)?;
    let rows = stmt
        .query_map([], |row| {
            let raw_id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let pwd: String = row.get(2)?;
            let state: String = row.get(3)?;
            let created_at: i64 = row.get(4)?;
            let archived_at: Option<i64> = row.get(5)?;
            let last_message_at: Option<i64> = row.get(6)?;
            let pi_file: Option<String> = row.get(7)?;
            Ok((
                raw_id,
                name,
                pwd,
                state,
                created_at,
                archived_at,
                last_message_at,
                pi_file,
            ))
        })
        .map_err(io::Error::other)?;
    let mut out = Vec::new();
    for item in rows {
        let (raw_id, name, pwd, state, created_at, archived_at, last_message_at, pi_file) =
            item.map_err(io::Error::other)?;
        let Some(parsed_id) = SessionId::parse(&raw_id) else {
            continue;
        };
        out.push(SessionSummaryRow {
            id: parsed_id,
            name,
            initial_pwd: PathBuf::from(pwd),
            archived: state == "archived",
            created_at,
            archived_at,
            last_message_at,
            pi_session_file: pi_file.map(PathBuf::from),
        });
    }
    Ok(out)
}

pub fn read_session_metadata(
    database: &Connection,
    session_id: SessionId,
) -> io::Result<SessionMetadataRow> {
    let row = database
        .query_row(
            "SELECT parent_session_id, parent_at_seq, parent_relation, parent_onto_session_id, parent_onto_seq, labels_json
             FROM session_metadata WHERE session_id = ?",
            params![session_id.to_string()],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<i64>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()
        .map_err(io::Error::other)?;
    Ok(row.map(parse_metadata_tuple).unwrap_or_default())
}

pub fn read_all_session_metadata(
    database: &Connection,
) -> io::Result<HashMap<SessionId, SessionMetadataRow>> {
    let mut stmt = database
        .prepare(
            "SELECT session_id, parent_session_id, parent_at_seq, parent_relation, parent_onto_session_id, parent_onto_seq, labels_json
             FROM session_metadata",
        )
        .map_err(io::Error::other)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<i64>>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(io::Error::other)?;
    let mut out = HashMap::new();
    for item in rows {
        let (sid, psid, pseq, prel, onto_id, onto_seq, labels_json) =
            item.map_err(io::Error::other)?;
        if let Some(session_id) = SessionId::parse(&sid) {
            out.insert(
                session_id,
                parse_metadata_tuple((psid, pseq, prel, onto_id, onto_seq, labels_json)),
            );
        }
    }
    Ok(out)
}

fn parse_metadata_tuple(
    (psid, pseq, prel, onto_id, onto_seq, labels_json): (
        Option<String>,
        Option<i64>,
        Option<String>,
        Option<String>,
        Option<i64>,
        Option<String>,
    ),
) -> SessionMetadataRow {
    let parent = match (psid, pseq, prel) {
        (Some(sid), Some(seq), Some(rel)) if seq >= 0 => {
            match (ManagedId::parse(sid), SessionRelation::parse(&rel)) {
                (Ok(session_id), Some(relation)) => Some(SessionParent {
                    session_id,
                    at_seq: seq as u64,
                    relation,
                    onto_session_id: onto_id.and_then(|s| ManagedId::parse(s).ok()),
                    onto_seq: onto_seq.filter(|v| *v >= 0).map(|v| v as u64),
                }),
                _ => None,
            }
        }
        _ => None,
    };
    let labels = labels_json
        .and_then(|j| serde_json::from_str::<BTreeMap<String, String>>(&j).ok())
        .unwrap_or_default();
    SessionMetadataRow { parent, labels }
}

pub fn write_session_metadata(
    database: &Connection,
    session_id: SessionId,
    meta: &SessionMetadataRow,
) -> io::Result<()> {
    let labels_json = if meta.labels.is_empty() {
        None
    } else {
        Some(serde_json::to_string(&meta.labels).map_err(io::Error::other)?)
    };
    let (psid, pseq, prel, onto_id, onto_seq) = match &meta.parent {
        Some(p) => (
            Some(p.session_id.as_str().to_owned()),
            Some(p.at_seq as i64),
            Some(p.relation.as_str().to_owned()),
            p.onto_session_id.as_ref().map(|s| s.as_str().to_owned()),
            p.onto_seq.map(|v| v as i64),
        ),
        None => (None, None, None, None, None),
    };
    database
        .execute(
            "INSERT INTO session_metadata
                (session_id, parent_session_id, parent_at_seq, parent_relation, parent_onto_session_id, parent_onto_seq, labels_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET
                parent_session_id = excluded.parent_session_id,
                parent_at_seq = excluded.parent_at_seq,
                parent_relation = excluded.parent_relation,
                parent_onto_session_id = excluded.parent_onto_session_id,
                parent_onto_seq = excluded.parent_onto_seq,
                labels_json = excluded.labels_json",
            params![
                session_id.to_string(),
                psid,
                pseq,
                prel,
                onto_id,
                onto_seq,
                labels_json,
            ],
        )
        .map_err(io::Error::other)?;
    Ok(())
}

/// Inserts a durable log-only session row (no PTY / agent process required), optionally recording
/// owner visibility (`agent_owners`) and lineage/labels (`session_metadata`) in one transaction.
pub fn insert_log_session(
    database: &mut Connection,
    session_id: SessionId,
    name: &str,
    initial_pwd: &Path,
    pi_session_file: &Path,
    owner_principal: Option<&str>,
    metadata: Option<&SessionMetadataRow>,
    has_initial_entries: bool,
) -> io::Result<i64> {
    let now = unix_timestamp();
    let last_msg = has_initial_entries.then_some(now);
    let tx = database.transaction().map_err(io::Error::other)?;
    tx.execute(
        "INSERT INTO sessions
            (id, initial_pwd, state, created_at, name, manual_name, last_message_at, pi_session_file, agent)
         VALUES (?, ?, 'open', ?, ?, ?, ?, ?, 'pi')",
        params![
            session_id.to_string(),
            initial_pwd.to_string_lossy().as_ref(),
            now,
            name,
            name,
            last_msg,
            pi_session_file.to_string_lossy().as_ref(),
        ],
    )
    .map_err(io::Error::other)?;
    if let Some(principal) = owner_principal {
        tx.execute(
            "INSERT OR IGNORE INTO agent_owners (session_id, principal, created_at)
             VALUES (?, ?, ?)",
            params![session_id.to_string(), principal, now],
        )
        .map_err(io::Error::other)?;
    }
    if let Some(meta) = metadata
        && (meta.parent.is_some() || !meta.labels.is_empty())
    {
        write_session_metadata(&tx, session_id, meta)?;
    }
    tx.commit().map_err(io::Error::other)?;
    Ok(now)
}

/// Permanently removes a session and all referencing catalog rows in one atomic transaction.
pub fn erase_session_completely(
    database: &mut Connection,
    session_id: SessionId,
) -> io::Result<bool> {
    let sid = session_id.to_string();
    let tx = database.transaction().map_err(io::Error::other)?;
    tx.execute("DELETE FROM shells WHERE session_id = ?", params![&sid])
        .map_err(io::Error::other)?;
    tx.execute(
        "DELETE FROM submissions WHERE session_id = ?",
        params![&sid],
    )
    .map_err(io::Error::other)?;
    tx.execute(
        "DELETE FROM agent_owners WHERE session_id = ?",
        params![&sid],
    )
    .map_err(io::Error::other)?;
    tx.execute(
        "DELETE FROM session_metadata WHERE session_id = ?",
        params![&sid],
    )
    .map_err(io::Error::other)?;
    tx.execute(
        "DELETE FROM relay_sync WHERE session_id = ?",
        params![&sid],
    )
    .map_err(io::Error::other)?;
    tx.execute(
        "DELETE FROM session_idempotency WHERE scope_id = ?",
        params![&sid],
    )
    .map_err(io::Error::other)?;
    let deleted = tx
        .execute("DELETE FROM sessions WHERE id = ?", params![&sid])
        .map_err(io::Error::other)?;
    tx.commit().map_err(io::Error::other)?;
    Ok(deleted > 0)
}

/// Looks up a previously committed session mutation by `(principal, op, scope_id, idem_key)`.
pub fn find_session_idempotency(
    database: &Connection,
    principal: &str,
    op: &str,
    scope_id: &str,
    idem_key: &str,
) -> io::Result<Option<SessionIdempotencyRow>> {
    database
        .query_row(
            "SELECT fingerprint, result_json, created_at
             FROM session_idempotency
             WHERE principal = ? AND op = ? AND scope_id = ? AND idem_key = ?",
            params![principal, op, scope_id, idem_key],
            |row| {
                let fp: String = row.get(0)?;
                let result_json: String = row.get(1)?;
                let created_at: i64 = row.get(2)?;
                let fingerprint = Fingerprint::parse(fp).map_err(|_| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        "invalid fingerprint".into(),
                    )
                })?;
                Ok(SessionIdempotencyRow {
                    fingerprint,
                    result_json,
                    created_at,
                })
            },
        )
        .optional()
        .map_err(io::Error::other)
}

/// Persists a committed session mutation outcome for replay detection.
pub fn record_session_idempotency(
    database: &Connection,
    principal: &str,
    op: &str,
    scope_id: &str,
    idem_key: &str,
    fingerprint: &Fingerprint,
    result_json: &str,
) -> io::Result<()> {
    database
        .execute(
            "INSERT OR IGNORE INTO session_idempotency
                (principal, op, scope_id, idem_key, fingerprint, result_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                principal,
                op,
                scope_id,
                idem_key,
                fingerprint.as_str(),
                result_json,
                unix_timestamp(),
            ],
        )
        .map_err(io::Error::other)?;
    Ok(())
}

/// Ensures `pi_session_file` is recorded on a session row if it was previously NULL.
pub fn ensure_session_transcript_path(
    database: &Connection,
    session_id: SessionId,
    transcript_path: &Path,
) -> io::Result<()> {
    database
        .execute(
            "UPDATE sessions SET pi_session_file = ? WHERE id = ? AND pi_session_file IS NULL",
            params![
                transcript_path.to_string_lossy().as_ref(),
                session_id.to_string(),
            ],
        )
        .map_err(io::Error::other)?;
    Ok(())
}

/// Attaches live compute panes (agent + terminal + default side-by-side layout) to an existing
/// log-only or archived session in one transaction, returning the ready `StoredSession`.
pub fn attach_compute_to_session(
    database: &mut Connection,
    session_id: SessionId,
    agent: AgentKind,
    name_override: Option<&str>,
    pane_id: &str,
    split_id: &str,
    pi_bridge_socket: Option<&BridgeSocketPath>,
) -> io::Result<StoredSession> {
    let sid = session_id.to_string();
    let tx = database.transaction().map_err(io::Error::other)?;
    let initial_pwd: PathBuf = tx
        .query_row(
            "SELECT initial_pwd FROM sessions WHERE id = ?",
            params![&sid],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(io::Error::other)?
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "session does not exist"))?;

    tx.execute(
        "UPDATE sessions
         SET state = 'open',
             archived_at = NULL,
             termination_reason = NULL,
             agent = ?1,
             name = COALESCE(?2, name),
             manual_name = COALESCE(?2, manual_name),
             pi_bridge_socket_path = COALESCE(pi_bridge_socket_path, ?3)
         WHERE id = ?4",
        params![
            agent.as_str(),
            name_override,
            pi_bridge_socket.map(BridgeSocketPath::as_str),
            &sid,
        ],
    )
    .map_err(io::Error::other)?;

    // Reopen any previously archived session-close panes, or create fresh panes for a log-only session.
    let open_shells: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM shells WHERE session_id = ? AND state = 'open'",
            params![&sid],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    if open_shells == 0 {
        let reopened = tx
            .execute(
                "UPDATE shells
                 SET state = 'open', archived_at = NULL, termination_reason = NULL
                 WHERE session_id = ? AND state = 'archived' AND termination_reason = 'explicit_close'",
                params![&sid],
            )
            .map_err(io::Error::other)?;
        if reopened == 0 {
            tx.execute(
                "INSERT INTO shells (session_id, initial_pwd, state, created_at, role, pane_id)
                 VALUES (?, ?, 'open', ?, 'pi', ?)",
                params![
                    &sid,
                    initial_pwd.to_string_lossy().as_ref(),
                    unix_timestamp(),
                    pane_id,
                ],
            )
            .map_err(io::Error::other)?;
            let pi = inserted_shell_id(&tx)?;
            let terminal = insert_terminal_shell(&tx, session_id, &initial_pwd)?;
            let layout = Layout::side_by_side(pi, terminal, split_id.to_owned())
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
            write_session_layout(&tx, session_id, &layout)?;
        }
    }
    tx.commit().map_err(io::Error::other)?;
    read_open_sessions(database)?
        .into_iter()
        .find(|record| record.id == session_id)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "attached Session record is missing",
            )
        })
}
