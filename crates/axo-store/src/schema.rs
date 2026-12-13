//! Opening the durable writer and a separate read-only catalog worker.
//! The writer uses WAL, `synchronous=FULL`, foreign keys and an owner-only file,
//! migrated to [`SCHEMA_VERSION`]. Readers never create or migrate a catalog.

use std::io;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use rusqlite::{Connection, params};

use crate::migrations::{
    back_up_before_uuid_rekey, create_integer_keyed_session_tables,
    ensure_integer_keyed_session_columns, ensure_session_layout_column, ensure_workspace_columns,
    rekey_sessions_by_uuid,
};
use crate::rows::unix_timestamp;

/// Opens (creating if needed) the catalog at `path`, migrated to the current schema and readable
/// only by its owner. Writes are durable once they return: WAL with `synchronous=FULL`.
pub fn open(path: &Path) -> io::Result<Connection> {
    let mut database = Connection::open(path).map_err(io::Error::other)?;
    database
        .busy_timeout(std::time::Duration::from_secs(3))
        .and_then(|()| database.pragma_update(None, "journal_mode", "WAL"))
        .and_then(|()| database.pragma_update(None, "synchronous", "FULL"))
        .and_then(|()| database.pragma_update(None, "foreign_keys", "ON"))
        .and_then(|()| back_up_before_uuid_rekey(&database, path))
        .and_then(|()| initialize_database(&mut database))
        .map_err(io::Error::other)?;
    #[cfg(unix)]
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(database)
}

/// A separate committed-snapshot reader. Never creates, migrates or configures
/// the writer's durability: catalog inspection must not queue behind its commits.
pub struct ReadOnlyConnection(Connection);

impl ReadOnlyConnection {
    /// SQLite's immutable read-only open flag survives transfer to a worker.
    pub fn into_connection(self) -> Connection {
        self.0
    }
}

/// Opens an existing, current-schema WAL catalog after writer bootstrap.
/// No creation, migration or writer configuration is performed.
pub fn open_reader(path: &Path) -> io::Result<ReadOnlyConnection> {
    let reader = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(io::Error::other)?;
    reader
        .busy_timeout(std::time::Duration::from_secs(3))
        .and_then(|()| reader.pragma_update(None, "query_only", "ON"))
        .map_err(io::Error::other)?;
    let journal: String = reader
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .map_err(io::Error::other)?;
    if !journal.eq_ignore_ascii_case("wal") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "catalog reader requires an initialized WAL database",
        ));
    }
    let version: i64 = reader
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(io::Error::other)?;
    if version != SCHEMA_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "catalog reader requires the current schema",
        ));
    }
    Ok(ReadOnlyConnection(reader))
}

pub fn initialize_database(database: &mut Connection) -> rusqlite::Result<()> {
    let old_version = database.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))?;
    let sessions_exist = database.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions')",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    let shells_exist = database.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'shells')",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    let transaction = database.transaction()?;
    // A catalog from before version 9 keys Sessions by integers; it is brought up to date in
    // that shape and then rekeyed by UUID (RFD0017).
    let integer_keyed = sessions_exist && old_version < 9;

    if sessions_exist && !shells_exist {
        transaction.execute_batch("ALTER TABLE sessions RENAME TO legacy_sessions;")?;
        create_integer_keyed_session_tables(&transaction)?;
        create_tables(&transaction)?;
        transaction.execute_batch(
            "INSERT INTO sessions (id, initial_pwd, state, created_at, archived_at, termination_reason)
             SELECT id, initial_pwd, state, created_at, archived_at, termination_reason
             FROM legacy_sessions;
             INSERT INTO shells (id, session_id, initial_pwd, state, created_at, archived_at, termination_reason)
             SELECT id, id, initial_pwd, state, created_at, archived_at, termination_reason
             FROM legacy_sessions;
             DROP TABLE legacy_sessions;",
        )?;
    } else {
        create_tables(&transaction)?;
    }
    ensure_session_layout_column(&transaction)?;
    if integer_keyed {
        ensure_integer_keyed_session_columns(&transaction)?;
    }
    ensure_workspace_columns(&transaction)?;
    if old_version < 4 {
        transaction.execute(
            "UPDATE shells SET state = 'archived', archived_at = ?, termination_reason = 'workspace_clean_cutover' WHERE state = 'open'",
            params![unix_timestamp()],
        )?;
        transaction.execute(
            "UPDATE sessions SET state = 'archived', archived_at = ?, termination_reason = 'workspace_clean_cutover' WHERE state = 'open'",
            params![unix_timestamp()],
        )?;
    }

    if integer_keyed {
        rekey_sessions_by_uuid(&transaction)?;
    }
    ensure_managed_agent_tables(&transaction)?;
    ensure_session_extension_tables(&transaction)?;
    ensure_session_indexes(&transaction)?;

    transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    transaction.commit()
}

/// The catalog's schema version (`PRAGMA user_version`).
/// Version 9 keys Sessions by UUID; version 10 adds `agent_owners` and `submissions` (RFD0101);
/// version 11 adds `session_metadata` and `session_idempotency` (`dev.leostera.mcp/sessions`).
pub const SCHEMA_VERSION: i64 = 11;

/// Managed-agents ledger tables (RFD0101). Created after any pre-v9 UUID rekey so their
/// foreign keys always reference the UUID-keyed `sessions(id)` table.
fn ensure_managed_agent_tables(transaction: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_owners (
            session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),
            principal TEXT NOT NULL,
            idempotency_key TEXT,
            fingerprint TEXT,
            created_at INTEGER NOT NULL,
            CHECK ((idempotency_key IS NULL) = (fingerprint IS NULL))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS agent_owners_by_principal_key
            ON agent_owners(principal, idempotency_key)
            WHERE idempotency_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS agent_owners_by_principal
            ON agent_owners(principal, created_at);
        CREATE TABLE IF NOT EXISTS submissions (
            id TEXT PRIMARY KEY NOT NULL,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            principal TEXT NOT NULL,
            request_id TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            delivery TEXT NOT NULL CHECK (delivery IN ('followUp', 'steer', 'turn', 'interrupt')),
            command_id TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'cancelled', 'failed', 'dropped')),
            reply TEXT,
            error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE (principal, session_id, request_id)
        );
        CREATE INDEX IF NOT EXISTS submissions_by_session_state
            ON submissions(session_id, state, created_at);
        CREATE INDEX IF NOT EXISTS submissions_by_command_id
            ON submissions(session_id, command_id);",
    )
}

/// Session-extension tables (`dev.leostera.mcp/sessions`, schema v11): durable lineage/labels
/// (`session_metadata`) and idempotency ledger (`session_idempotency`).
fn ensure_session_extension_tables(transaction: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_metadata (
            session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            parent_session_id TEXT,
            parent_at_seq INTEGER,
            parent_relation TEXT CHECK (parent_relation IS NULL OR parent_relation IN ('fork', 'rebase', 'redact')),
            parent_onto_session_id TEXT,
            parent_onto_seq INTEGER,
            labels_json TEXT
        );
        CREATE INDEX IF NOT EXISTS session_metadata_by_parent
            ON session_metadata(parent_session_id)
            WHERE parent_session_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS session_idempotency (
            principal TEXT NOT NULL,
            op TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            idem_key TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            result_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (principal, op, scope_id, idem_key)
        );",
    )
}

fn ensure_session_indexes(transaction: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
    transaction.execute_batch(
        "CREATE INDEX IF NOT EXISTS shells_by_session_state ON shells(session_id, state, id);
         CREATE INDEX IF NOT EXISTS sessions_by_workspace_state ON sessions(workspace_id, state, created_at);",
    )
}

/// `workspaces` and `sessions.workspace_id` are neither read nor written since Workspaces went
/// (RFD0038); they stay so every catalog keeps one shape and its migrations still apply.
pub fn create_tables(transaction: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS workspaces (
            workspace_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            directory_path TEXT NOT NULL,
            directory_bookmark TEXT,
            state TEXT NOT NULL CHECK (state IN ('open', 'archived')),
            created_at INTEGER NOT NULL,
            archived_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS sessions (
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
        CREATE TABLE IF NOT EXISTS shells (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            initial_pwd TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('open', 'archived')),
            created_at INTEGER NOT NULL,
            archived_at INTEGER,
            termination_reason TEXT,
            role TEXT NOT NULL DEFAULT 'terminal' CHECK (role IN ('pi', 'terminal')),
            pane_id TEXT
        );
        CREATE TABLE IF NOT EXISTS daemon_metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS relay_sync (
            session_id TEXT PRIMARY KEY NOT NULL,
            position INTEGER NOT NULL DEFAULT 0,
            chain TEXT,
            metadata_json TEXT,
            metadata_version INTEGER NOT NULL DEFAULT 0,
            in_cloud INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS host_link (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            account_id TEXT,
            credential_id TEXT,
            pending_credential_id TEXT,
            pending_host_generation TEXT,
            CHECK ((account_id IS NULL) = (credential_id IS NULL)),
            CHECK ((pending_credential_id IS NULL) = (pending_host_generation IS NULL))
        );
        CREATE TABLE IF NOT EXISTS host_retired_credentials (
            credential_id TEXT PRIMARY KEY NOT NULL,
            account_id TEXT NOT NULL
        );",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DATABASE_FILE;
    use crate::metadata::load_or_create_host_id;
    use axo_protocol::new_uuid_v4;

    #[test]
    fn reader_never_creates_or_migrates_and_cannot_write() {
        let directory =
            std::env::temp_dir().join(format!("axo-store-reader-{}", new_uuid_v4().unwrap()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join(DATABASE_FILE);
        assert!(open_reader(&path).is_err());
        assert!(
            !path.exists(),
            "read-only open cannot create a missing database"
        );

        let database = Connection::open(&path).unwrap();
        assert!(
            open_reader(&path).is_err(),
            "rollback-journal databases are not reader-ready"
        );
        database.pragma_update(None, "journal_mode", "WAL").unwrap();
        assert!(
            open_reader(&path).is_err(),
            "a reader cannot migrate an older schema"
        );
        assert_eq!(
            database
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(database);

        let writer = open(&path).unwrap();
        let reader = open_reader(&path).unwrap().into_connection();
        assert!(reader.is_readonly("main").unwrap());
        assert_eq!(
            reader
                .query_row("PRAGMA query_only", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(reader.execute("DELETE FROM daemon_metadata", []).is_err());
        drop(reader);
        drop(writer);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn open_creates_an_owner_only_durable_catalog_and_reopens_it() {
        let directory = std::env::temp_dir().join(format!(
            "axo-store-open-{}-{}",
            std::process::id(),
            new_uuid_v4().unwrap()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join(DATABASE_FILE);

        let database = open(&path).unwrap();
        let pragma = |name: &str| -> String {
            database
                .query_row(&format!("PRAGMA {name}"), [], |row| {
                    row.get::<_, rusqlite::types::Value>(0)
                })
                .map(|value| match value {
                    rusqlite::types::Value::Integer(number) => number.to_string(),
                    rusqlite::types::Value::Text(text) => text,
                    other => format!("{other:?}"),
                })
                .unwrap()
        };
        assert_eq!(pragma("journal_mode"), "wal");
        // FULL is also bundled SQLite's default, so this guards the build, not the pragma.
        assert_eq!(pragma("synchronous"), "2", "FULL");
        assert_eq!(pragma("foreign_keys"), "1");
        #[cfg(unix)]
        {
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let host = load_or_create_host_id(&database).unwrap();
        drop(database);

        // Reopening migrates nothing away and keeps what was stored.
        let database = open(&path).unwrap();
        assert_eq!(load_or_create_host_id(&database).unwrap(), host);
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }
}
