//! Session rows: creating a Session with its panes, reading open and archived
//! Sessions, renaming, layouts, and archiving and reopening them.

use std::io;
use std::path::{Path, PathBuf};

use axo_agent::AgentKind;
use axo_agent::pi::BridgeSocketPath;
use axo_protocol::rpc::ArchivedSessionRecord;
use axo_protocol::{Layout, PaneRole, SessionId, ShellId};
use rusqlite::{Connection, OptionalExtension, params};

use crate::pi::PiHistoryOwner;
use crate::rows::{
    expect_one_row, inserted_shell_id, stored_session_id, stored_shell_id, unix_timestamp,
};
use crate::shells::insert_terminal_shell;

/// An open session as stored, before its processes are restored.
#[derive(Debug)]
pub struct StoredSession {
    pub id: SessionId,
    pub initial_pwd: PathBuf,
    pub shell_ids: Vec<(ShellId, PaneRole, Option<String>)>,
}

pub fn read_open_sessions(database: &Connection) -> io::Result<Vec<StoredSession>> {
    let mut statement = database
        .prepare(
            "SELECT id, initial_pwd FROM sessions WHERE state = 'open' ORDER BY created_at, rowid",
        )
        .map_err(io::Error::other)?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                stored_session_id(row.get::<_, String>(0)?)?,
                PathBuf::from(row.get::<_, String>(1)?),
            ))
        })
        .map_err(io::Error::other)?;
    let mut records = Vec::new();
    for row in rows {
        let (id, initial_pwd) = row.map_err(io::Error::other)?;
        let mut shell_statement = database.prepare(
            "SELECT id, role, pane_id FROM shells WHERE session_id = ?1 AND state = 'open' ORDER BY id",
        ).map_err(io::Error::other)?;
        let shell_ids = shell_statement
            .query_map(params![id.to_string()], |row| {
                let role: String = row.get(1)?;
                let role = match role.as_str() {
                    "pi" => PaneRole::Pi,
                    "terminal" => PaneRole::Terminal,
                    _ => return Err(rusqlite::Error::InvalidQuery),
                };
                Ok((stored_shell_id(row.get(0)?)?, role, row.get(2)?))
            })
            .map_err(io::Error::other)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(io::Error::other)?;
        records.push(StoredSession {
            id,
            initial_pwd,
            shell_ids,
        });
    }
    Ok(records)
}

pub fn read_session_layout(database: &Connection, id: SessionId) -> io::Result<Option<Layout>> {
    let stored_layout = database
        .query_row(
            "SELECT layout_json FROM sessions WHERE id = ?1 AND state = 'open'",
            params![id.to_string()],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(io::Error::other)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "session record is missing"))?;
    Ok(stored_layout.and_then(|json| parse_stored_layout(id, &json)))
}

/// Parsing validates the layout's structure; a stored layout that fails is ignored.
pub fn parse_stored_layout(id: SessionId, json: &str) -> Option<Layout> {
    serde_json::from_str(json)
        .inspect_err(|error| {
            log::warn!(
                "event=session.layout_invalid session_id={} reason={error}",
                id
            );
        })
        .ok()
}

pub fn session_initial_pwd(database: &Connection, id: SessionId) -> io::Result<PathBuf> {
    database
        .query_row(
            "SELECT initial_pwd FROM sessions WHERE id = ?1 AND state = 'open'",
            params![id.to_string()],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(io::Error::other)?
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "session record is missing"))
}

pub fn archive_session(database: &mut Connection, id: SessionId, reason: &str) -> io::Result<()> {
    let transaction = database.transaction().map_err(io::Error::other)?;
    let archived_at = unix_timestamp();
    transaction
        .execute(
            "UPDATE shells SET state = 'archived', archived_at = ?1, termination_reason = ?2
             WHERE session_id = ?3 AND state = 'open'",
            params![archived_at, reason, id.to_string()],
        )
        .map_err(io::Error::other)?;
    let changed = transaction
        .execute(
            "UPDATE sessions SET state = 'archived', archived_at = ?1, termination_reason = ?2
             WHERE id = ?3 AND state = 'open'",
            params![archived_at, reason, id.to_string()],
        )
        .map_err(io::Error::other)?;
    if changed != 1 {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "session was not open in the database",
        ));
    }
    transaction.commit().map_err(io::Error::other)
}

/// Records the receipt time of a completed user or assistant message for an open Session.
pub fn record_session_message(
    database: &Connection,
    id: SessionId,
    timestamp: i64,
) -> io::Result<bool> {
    let changed = database
        .execute(
            "UPDATE sessions SET last_message_at = MAX(COALESCE(last_message_at, 0), ?1) \
             WHERE id = ?2 AND state = 'open'",
            params![timestamp, id.to_string()],
        )
        .map_err(io::Error::other)?;
    Ok(changed == 1)
}

pub fn write_session_layout(
    database: &Connection,
    id: SessionId,
    layout: &Layout,
) -> io::Result<()> {
    let layout_json = serde_json::to_string(layout).map_err(io::Error::other)?;
    let changed = database
        .execute(
            "UPDATE sessions SET layout_json = ?1 WHERE id = ?2 AND state = 'open'",
            params![layout_json, id.to_string()],
        )
        .map_err(io::Error::other)?;
    expect_one_row(changed, "session record is missing")
}

/// The user's name for a Session; Pi's title stays in `name`.
pub fn set_manual_session_name(database: &Connection, id: SessionId, name: &str) -> io::Result<()> {
    let changed = database
        .execute(
            "UPDATE sessions SET manual_name = ?1 WHERE id = ?2 AND state = 'open'",
            params![name, id.to_string()],
        )
        .map_err(io::Error::other)?;
    expect_one_row(changed, "Session is not open")
}

/// Pi's title and emoji for a Session; `None` keeps the stored value. Returns whether an open
/// Session matched.
pub fn describe_session(
    database: &Connection,
    id: SessionId,
    title: Option<&str>,
    emoji: Option<&str>,
) -> io::Result<bool> {
    let changed = database
        .execute(
            "UPDATE sessions SET name = COALESCE(?1, name), emoji = COALESCE(?2, emoji) \
             WHERE id = ?3 AND state = 'open'",
            params![title, emoji, id.to_string()],
        )
        .map_err(io::Error::other)?;
    Ok(changed > 0)
}

/// Records which Pi session an open Session's transcript belongs to.
pub fn bind_pi_session_id(
    database: &Connection,
    id: SessionId,
    pi_session_id: &str,
) -> io::Result<()> {
    let changed = database
        .execute(
            "UPDATE sessions SET pi_session_id = ? WHERE id = ? AND state = 'open'",
            params![pi_session_id, id.to_string()],
        )
        .map_err(io::Error::other)?;
    expect_one_row(changed, "Pi Session binding changed")
}

fn stored_agent(agent: String) -> rusqlite::Result<AgentKind> {
    agent.parse::<AgentKind>().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

/// The agent an open Session runs and its name for the conversation, once it has one.
pub fn open_session_agent(
    database: &Connection,
    id: SessionId,
) -> io::Result<(AgentKind, Option<String>)> {
    let (agent, conversation) = database
        .query_row(
            "SELECT agent, agent_conversation FROM sessions WHERE id = ?1 AND state = 'open'",
            params![id.to_string()],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .map_err(io::Error::other)?;
    let agent = agent
        .parse::<AgentKind>()
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    Ok((agent, conversation))
}

/// Records the agent's own name for an open Session's conversation (a Codex thread id), once
/// the agent has made it; it never changes after.
pub fn bind_agent_conversation(
    database: &Connection,
    id: SessionId,
    conversation: &str,
) -> io::Result<()> {
    let changed = database
        .execute(
            "UPDATE sessions SET agent_conversation = ?1
             WHERE id = ?2 AND state = 'open' AND (agent_conversation IS NULL OR agent_conversation = ?1)",
            params![conversation, id.to_string()],
        )
        .map_err(io::Error::other)?;
    expect_one_row(changed, "Session conversation binding changed")
}

/// Sessions a person closed, most recently closed first, at most `limit`: what reopening a
/// closed Session offers. Sessions that ended any other way (their shell exited, Pi failed to
/// start) are not offered.
pub fn recently_closed_sessions(
    database: &Connection,
    limit: usize,
) -> io::Result<Vec<PiHistoryOwner>> {
    let mut statement = database
        .prepare(
            "SELECT id, state, initial_pwd FROM sessions
             WHERE state = 'archived' AND termination_reason = 'explicit_close'
             ORDER BY archived_at DESC, created_at DESC, rowid DESC LIMIT ?1",
        )
        .map_err(io::Error::other)?;
    statement
        .query_map(params![limit as i64], |row| {
            Ok(PiHistoryOwner {
                session_id: stored_session_id(row.get::<_, String>(0)?)?,
                lifecycle: row.get(1)?,
                initial_pwd: PathBuf::from(row.get::<_, String>(2)?),
            })
        })
        .map_err(io::Error::other)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

pub fn archived_pi_pane_count(database: &Connection, id: SessionId) -> io::Result<i64> {
    database
        .query_row(
            "SELECT COUNT(*) FROM shells WHERE session_id = ?1 AND role = 'pi' AND state = 'archived'",
            params![id.to_string()],
            |row| row.get(0),
        )
        .map_err(io::Error::other)
}

/// Reopens an archived Session and the shells that closed with it, all or nothing. Shells
/// closed earlier on their own stay closed; `archive_session` stamps a Session and its last
/// shells with the same time and reason. Fails with `AlreadyExists` if the Session is no longer
/// archived.
pub fn reopen_archived_session(database: &mut Connection, id: SessionId) -> io::Result<()> {
    let transaction = database.transaction().map_err(io::Error::other)?;
    // Before the Session row loses the time and reason that identify its last shells.
    transaction
        .execute(
            "UPDATE shells SET state = 'open', archived_at = NULL, termination_reason = NULL
             WHERE session_id = ?1 AND state = 'archived'
               AND archived_at IS (SELECT archived_at FROM sessions WHERE id = ?1)
               AND termination_reason IS (SELECT termination_reason FROM sessions WHERE id = ?1)",
            params![id.to_string()],
        )
        .map_err(io::Error::other)?;
    let changed = transaction
        .execute(
            "UPDATE sessions SET state = 'open', archived_at = NULL, termination_reason = NULL
             WHERE id = ?1 AND state = 'archived'",
            params![id.to_string()],
        )
        .map_err(io::Error::other)?;
    if changed != 1 {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "Session changed while it was being resumed",
        ));
    }
    transaction.commit().map_err(io::Error::other)
}

/// The number in a new Session's default name ("Session N"): one more than the open Sessions
/// in its folder.
/// The open Sessions in exactly `folder`, the last created first. `created_at` has whole
/// seconds, so ties go to the row inserted later (`rowid`), never to Session IDs, which carry
/// no order, nor to recent messages.
pub fn open_sessions_in_folder_latest_first(
    database: &Connection,
    folder: &Path,
) -> io::Result<Vec<SessionId>> {
    let mut statement = database
        .prepare(
            "SELECT id FROM sessions WHERE state = 'open' AND initial_pwd = ?1
             ORDER BY created_at DESC, rowid DESC",
        )
        .map_err(io::Error::other)?;
    statement
        .query_map(params![folder.to_string_lossy()], |row| {
            stored_session_id(row.get::<_, String>(0)?)
        })
        .map_err(io::Error::other)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

pub fn next_session_ordinal(database: &Connection, folder: &Path) -> io::Result<i64> {
    database
        .query_row(
            "SELECT COUNT(*) + 1 FROM sessions WHERE initial_pwd = ? AND state = 'open'",
            params![folder.to_string_lossy()],
            |row| row.get(0),
        )
        .map_err(io::Error::other)
}

/// A Session about to be created, with its Pi pane and a terminal pane.
pub struct NewSession<'a> {
    pub session_id: SessionId,
    pub folder: &'a Path,
    pub name: &'a str,
    pub manual_name: Option<&'a axo_protocol::rpc::SessionName>,
    /// The Session's transcript as Pi lines, which sync to the cloud: Pi's own session file, or
    /// the one axod writes from another agent's conversation (RFD0072, Transcripts).
    pub transcript: &'a Path,
    pub pane_id: &'a str,
    /// The UUID of the split between the agent and terminal panes.
    pub split_id: &'a str,
    pub agent: NewAgent<'a>,
}

/// The agent a new Session runs, for good (RFD0072), with what only that agent has.
#[derive(Clone, Copy, Debug)]
pub enum NewAgent<'a> {
    Pi {
        bridge_socket: &'a BridgeSocketPath,
    },
    /// An agent other than Pi: nothing of Pi's is recorded for it.
    Other(AgentKind),
}

impl NewAgent<'_> {
    pub fn kind(&self) -> AgentKind {
        match self {
            NewAgent::Pi { .. } => AgentKind::Pi,
            NewAgent::Other(kind) => *kind,
        }
    }

    fn bridge_socket(&self) -> Option<&str> {
        match self {
            NewAgent::Pi { bridge_socket } => Some(bridge_socket.as_str()),
            NewAgent::Other(_) => None,
        }
    }
}

/// The panes a new Session starts with.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InsertedSession {
    pub session_id: SessionId,
    pub pi: ShellId,
    pub terminal: ShellId,
}

/// Inserts a Session with Pi on the left and a terminal on the right, in one transaction, so a
/// failure never leaves an open Session without its panes.
pub fn insert_new_session(
    database: &mut Connection,
    new: &NewSession<'_>,
) -> io::Result<InsertedSession> {
    let transaction = database.transaction().map_err(io::Error::other)?;
    transaction
        .execute(
            "INSERT INTO sessions
                (id, initial_pwd, state, created_at, name, manual_name, pi_session_file, pi_bridge_socket_path, agent)
             VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?)",
            params![
                new.session_id.to_string(),
                new.folder.to_string_lossy(),
                unix_timestamp(),
                new.name,
                new.manual_name.map(|name| name.as_str()),
                new.transcript.to_string_lossy(),
                new.agent.bridge_socket(),
                new.agent.kind().as_str(),
            ],
        )
        .map_err(io::Error::other)?;
    let session_id = new.session_id;
    transaction
        .execute(
            "INSERT INTO shells (session_id, initial_pwd, state, created_at, role, pane_id)
             VALUES (?, ?, 'open', ?, 'pi', ?)",
            params![
                session_id.to_string(),
                new.folder.to_string_lossy(),
                unix_timestamp(),
                new.pane_id
            ],
        )
        .map_err(io::Error::other)?;
    let pi = inserted_shell_id(&transaction)?;
    let terminal = insert_terminal_shell(&transaction, session_id, new.folder)?;
    let layout = Layout::side_by_side(pi, terminal, new.split_id.to_owned())
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
    write_session_layout(&transaction, session_id, &layout)?;
    transaction.commit().map_err(io::Error::other)?;
    Ok(InsertedSession {
        session_id,
        pi,
        terminal,
    })
}

/// An open Session's stored fields.
pub struct StoredSessionRow {
    pub folder: PathBuf,
    pub name: String,
    pub manual_name: Option<String>,
    pub emoji: Option<String>,
    pub pi_session_file: Option<PathBuf>,
    pub pi_session_id: Option<String>,
    pub last_message_at: Option<i64>,
    /// Unix seconds.
    pub created_at: i64,
    pub layout: Option<Layout>,
    /// The agent the Session runs (RFD0072).
    pub agent: AgentKind,
    /// The agent's own name for the conversation, for agents other than Pi, once it has one.
    pub agent_conversation: Option<String>,
}

/// One cached query per Session: this runs for every listing and snapshot, under the catalog
/// lock.
pub fn open_session_row(database: &Connection, id: SessionId) -> io::Result<StoredSessionRow> {
    let (row, stored_layout) = database
        .prepare_cached(
            "SELECT initial_pwd, name, manual_name, emoji, pi_session_file, pi_session_id,
                    layout_json, last_message_at, created_at, agent, agent_conversation
             FROM sessions
             WHERE id = ?1 AND state = 'open'",
        )
        .and_then(|mut statement| {
            statement.query_row(params![id.to_string()], |row| {
                Ok((
                    StoredSessionRow {
                        folder: PathBuf::from(row.get::<_, String>(0)?),
                        name: row.get(1)?,
                        manual_name: row.get(2)?,
                        emoji: row.get(3)?,
                        pi_session_file: row.get::<_, Option<String>>(4)?.map(PathBuf::from),
                        pi_session_id: row.get(5)?,
                        last_message_at: row.get(7)?,
                        created_at: row.get(8)?,
                        layout: None,
                        agent: stored_agent(row.get::<_, String>(9)?)?,
                        agent_conversation: row.get(10)?,
                    },
                    row.get::<_, Option<String>>(6)?,
                ))
            })
        })
        .map_err(io::Error::other)?;
    Ok(StoredSessionRow {
        layout: stored_layout.and_then(|json| parse_stored_layout(id, &json)),
        ..row
    })
}

/// The most archived Sessions `read_archived_sessions` returns.
pub const MAX_ARCHIVED_SESSIONS: usize = 1000;

/// Archived Sessions that had a Pi, most recently archived first, at most
/// [`MAX_ARCHIVED_SESSIONS`].
pub fn read_archived_sessions(database: &Connection) -> io::Result<Vec<ArchivedSessionRecord>> {
    let mut statement = database
        .prepare(
            "SELECT id, COALESCE(manual_name, name), emoji, initial_pwd, pi_session_file,
                    last_message_at, archived_at
             FROM sessions
             WHERE state = 'archived' AND pi_session_file IS NOT NULL
             ORDER BY archived_at DESC, created_at DESC, rowid DESC
             LIMIT ?1",
        )
        .map_err(io::Error::other)?;
    statement
        .query_map(params![MAX_ARCHIVED_SESSIONS as i64], |row| {
            Ok(ArchivedSessionRecord {
                id: stored_session_id(row.get::<_, String>(0)?)?,
                name: row.get(1)?,
                emoji: row.get(2)?,
                folder: PathBuf::from(row.get::<_, String>(3)?),
                pi_session_file: row.get::<_, Option<String>>(4)?.map(PathBuf::from),
                last_message_at: row.get(5)?,
                archived_at: row.get(6)?,
            })
        })
        .map_err(io::Error::other)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pi::open_pi_session;
    use crate::test_support::{database, insert_session, kind, lifecycle};
    use axo_protocol::new_uuid_v4;

    #[test]
    fn the_latest_open_session_in_a_folder_is_the_last_created_even_within_one_second() {
        let database = database();
        let insert = |id: &str, folder: &str, state: &str, created_at: i64, message: i64| {
            database
                .execute(
                    "INSERT INTO sessions (id, initial_pwd, state, created_at, last_message_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, folder, state, created_at, message],
                )
                .unwrap();
            SessionId::parse(id).unwrap()
        };
        let older = insert(
            "00000000-0000-4000-8000-00000000000a",
            "/w",
            "open",
            99,
            500,
        );
        // Born in the same second, in reverse UUID order, with older last messages.
        let first = insert(
            "ffffffff-ffff-4fff-bfff-fffffffffff1",
            "/w",
            "open",
            100,
            400,
        );
        let second = insert("00000000-0000-4000-8000-000000000001", "/w", "open", 100, 1);
        insert(
            "00000000-0000-4000-8000-000000000002",
            "/w",
            "archived",
            101,
            600,
        );
        insert(
            "00000000-0000-4000-8000-000000000003",
            "/w/x",
            "open",
            102,
            700,
        );
        assert_eq!(
            open_sessions_in_folder_latest_first(&database, Path::new("/w")).unwrap(),
            vec![second, first, older]
        );
        assert!(
            open_sessions_in_folder_latest_first(&database, Path::new("/elsewhere"))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn session_writes_apply_only_to_open_sessions() {
        let database = database();
        let open = insert_session(&database, "open");
        let archived = insert_session(&database, "archived");
        let layout = Layout::single(ShellId::new(1).unwrap());

        write_session_layout(&database, open, &layout).unwrap();
        assert_eq!(
            read_session_layout(&database, open).unwrap(),
            Some(layout.clone())
        );
        assert_eq!(
            kind(write_session_layout(&database, archived, &layout)),
            io::ErrorKind::NotFound
        );
        set_manual_session_name(&database, open, "Mine").unwrap();
        assert_eq!(
            kind(set_manual_session_name(&database, archived, "Mine")),
            io::ErrorKind::NotFound
        );
        assert!(!describe_session(&database, archived, Some("t"), None).unwrap());
    }

    #[test]
    fn last_message_timestamp_is_monotonic_and_only_updates_open_sessions() {
        let database = database();
        let open = insert_session(&database, "open");
        let archived = insert_session(&database, "archived");

        assert!(record_session_message(&database, open, 100).unwrap());
        assert!(record_session_message(&database, open, 90).unwrap());
        let timestamp: Option<i64> = database
            .query_row(
                "SELECT last_message_at FROM sessions WHERE id = ?1",
                params![open.to_string()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(timestamp, Some(100));
        assert!(!record_session_message(&database, archived, 200).unwrap());
    }

    #[test]
    fn describing_a_session_keeps_the_fields_pi_leaves_out() {
        let database = database();
        let id = insert_session(&database, "open");
        let read = |database: &Connection| -> (String, Option<String>) {
            database
                .query_row(
                    "SELECT name, emoji FROM sessions WHERE id = ?1",
                    params![id.to_string()],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap()
        };
        assert!(describe_session(&database, id, Some("Renamed"), None).unwrap());
        assert_eq!(read(&database), ("Renamed".into(), Some("🦀".into())));
        assert!(describe_session(&database, id, None, Some("🐙")).unwrap());
        assert_eq!(read(&database), ("Renamed".into(), Some("🐙".into())));
    }

    #[test]
    fn a_pi_session_id_binds_only_to_an_open_session() {
        let database = database();
        let open = insert_session(&database, "open");
        let archived = insert_session(&database, "archived");
        assert_eq!(
            kind(bind_pi_session_id(&database, archived, "pi-1")),
            io::ErrorKind::NotFound
        );
        bind_pi_session_id(&database, open, "pi-1").unwrap();
    }

    #[test]
    fn reopening_an_archived_session_reopens_the_shells_that_closed_with_it() {
        let database = &mut database();
        let session = insert_session(database, "archived");
        database
            .execute(
                "UPDATE sessions SET archived_at = 9, termination_reason = 'explicit_close'
                 WHERE id = ?1",
                params![session.to_string()],
            )
            .unwrap();
        database
            .execute(
                "INSERT INTO shells (session_id, initial_pwd, state, created_at, role,
                                     archived_at, termination_reason)
                 VALUES (?1, '/', 'archived', 0, 'pi', 9, 'explicit_close')",
                params![session.to_string()],
            )
            .unwrap();
        let shell = inserted_shell_id(database).unwrap().get().to_string();
        // Closed on its own before the Session closed: stays closed.
        database
            .execute(
                "INSERT INTO shells (session_id, initial_pwd, state, created_at, role,
                                     archived_at, termination_reason)
                 VALUES (?1, '/', 'archived', 0, 'terminal', 9, 'pane_closed')",
                params![session.to_string()],
            )
            .unwrap();
        let closed_alone = inserted_shell_id(database).unwrap().get().to_string();
        let id = session.to_string();

        reopen_archived_session(database, session).unwrap();
        assert_eq!(lifecycle(database, "sessions", "id", &id), "open");
        assert_eq!(lifecycle(database, "shells", "id", &shell), "open");
        assert_eq!(
            lifecycle(database, "shells", "id", &closed_alone),
            "archived"
        );
        assert_eq!(archived_pi_pane_count(database, session).unwrap(), 0);

        // A Session that is already open was changed by someone else.
        assert_eq!(
            kind(reopen_archived_session(database, session)),
            io::ErrorKind::AlreadyExists
        );
    }

    #[test]
    fn new_sessions_are_numbered_within_their_folder_and_open_with_pi_beside_a_terminal() {
        let database = &mut database();
        let folder = Path::new("/w");
        assert_eq!(next_session_ordinal(database, folder).unwrap(), 1);

        #[cfg(unix)]
        let fixture_socket = PathBuf::from("/tmp/axo-store-test.sock");
        #[cfg(windows)]
        let fixture_socket = PathBuf::from("C:/axo-store-test.sock");
        let socket = BridgeSocketPath::parse(fixture_socket).unwrap();
        let split = new_uuid_v4().unwrap();
        let preset = axo_protocol::rpc::SessionName::parse("Preset helper".into()).unwrap();
        let inserted = insert_new_session(
            database,
            &NewSession {
                session_id: SessionId::new_v4().unwrap(),
                folder,
                name: "Session 1",
                manual_name: Some(&preset),
                transcript: Path::new("/h.jsonl"),
                pane_id: "pane",
                split_id: &split,
                agent: NewAgent::Pi {
                    bridge_socket: &socket,
                },
            },
        )
        .unwrap();
        let session = inserted.session_id;
        assert_eq!(next_session_ordinal(database, folder).unwrap(), 2);
        assert_eq!(next_session_ordinal(database, Path::new("/x")).unwrap(), 1);

        // The Session arrives whole: Pi on the left, a terminal on the right.
        let row = open_session_row(database, session).unwrap();
        assert_eq!(row.manual_name.as_deref(), Some("Preset helper"));
        describe_session(database, session, Some("Automatic Pi title"), None).unwrap();
        let renamed = open_session_row(database, session).unwrap();
        assert_eq!(renamed.name, "Automatic Pi title");
        assert_eq!(renamed.manual_name.as_deref(), Some("Preset helper"));
        assert_eq!(
            row.layout,
            Some(Layout::side_by_side(inserted.pi, inserted.terminal, split).unwrap())
        );
        assert_eq!(row.folder, folder);
        let session_record = read_open_sessions(database)
            .unwrap()
            .into_iter()
            .find(|record| record.id == session)
            .unwrap();
        assert_eq!(
            session_record
                .shell_ids
                .iter()
                .map(|(id, role, _)| (*id, *role))
                .collect::<Vec<_>>(),
            vec![
                (inserted.pi, PaneRole::Pi),
                (inserted.terminal, PaneRole::Terminal)
            ]
        );
        let pi = open_pi_session(database, session).unwrap();
        assert_eq!(pi.session_file.as_deref(), Some(Path::new("/h.jsonl")));
        assert_eq!(pi.bridge_socket_path.as_deref(), Some(socket.as_str()));
        assert_eq!(
            open_session_agent(database, session).unwrap(),
            (AgentKind::Pi, None)
        );
    }

    #[test]
    fn a_session_keeps_its_agent_and_binds_its_conversation_once() {
        let database = &mut database();
        let split = new_uuid_v4().unwrap();
        let session = insert_new_session(
            database,
            &NewSession {
                session_id: SessionId::new_v4().unwrap(),
                folder: Path::new("/w"),
                name: "Session 1",
                manual_name: None,
                transcript: Path::new("/h.jsonl"),
                pane_id: "pane",
                split_id: &split,
                agent: NewAgent::Other(AgentKind::Codex),
            },
        )
        .unwrap()
        .session_id;
        assert_eq!(
            open_session_agent(database, session).unwrap(),
            (AgentKind::Codex, None)
        );
        // Nothing of Pi's: no bridge socket, and none is made up for it at the next open.
        assert_eq!(
            open_pi_session(database, session)
                .unwrap()
                .bridge_socket_path,
            None
        );
        crate::ensure_pi_bridge_socket_paths(database, Path::new("/tmp")).unwrap();
        assert_eq!(
            open_pi_session(database, session)
                .unwrap()
                .bridge_socket_path,
            None
        );
        assert!(crate::pi_bridge_sockets(database).unwrap().is_empty());
        bind_agent_conversation(database, session, "thread-1").unwrap();
        bind_agent_conversation(database, session, "thread-1").unwrap();
        assert!(
            bind_agent_conversation(database, session, "thread-2").is_err(),
            "it never changes"
        );
        assert_eq!(
            open_session_agent(database, session).unwrap(),
            (AgentKind::Codex, Some("thread-1".into()))
        );
        // A row from before RFD0072 reads as Pi; an agent this axod does not know is an error.
        database
            .execute(
                "UPDATE sessions SET agent = 'gemini' WHERE id = ?1",
                params![session.to_string()],
            )
            .unwrap();
        assert_eq!(
            open_session_agent(database, session).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
