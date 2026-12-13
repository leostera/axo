//! Pure domain model for `dev.leostera.mcp/sessions`.
//!
//! Mirrors `mcp/sessions/schema/draft/schema.ts` and `mcp/sessions/specification/draft/sessions.md`
//! so `axo-store`, `axo-server`, and `axo-mcp` share one validated representation with zero IO.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::errors::ErrorRetry;
use crate::ids::ManagedId;

/// MCP extension identifier for durable session logs (SEP-2133).
pub const SESSIONS_EXTENSION_ID: &str = "dev.leostera.mcp/sessions";

/// Spec §13 normative limits for `dev.leostera.mcp/sessions`.
pub mod session_limits {
    pub const LIST_LIMIT_DEFAULT: usize = 50;
    pub const LIST_LIMIT_MAX: usize = 100;
    pub const READ_LIMIT_DEFAULT: usize = 50;
    pub const READ_LIMIT_MAX: usize = 200;
    pub const SEARCH_LIMIT_DEFAULT: usize = 20;
    pub const SEARCH_LIMIT_MAX: usize = 100;
    pub const APPEND_BATCH_MAX: usize = 100;
    pub const TEXT_MAX_LEN: usize = 100_000;
    pub const NAME_MIN_LEN: usize = 1;
    pub const NAME_MAX_LEN: usize = 80;
    pub const LABEL_KEY_MAX_LEN: usize = 64;
    pub const LABEL_VALUE_MAX_LEN: usize = 256;
    pub const SEARCH_QUERY_MAX_LEN: usize = 1024;
}

/// Lifecycle state of a durable session log (§4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionStatus {
    Active,
    Archived,
}

/// Provenance relation for a derived session (§4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionRelation {
    Fork,
    Rebase,
    Redact,
}

impl SessionRelation {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fork => "fork",
            Self::Rebase => "rebase",
            Self::Redact => "redact",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "fork" => Some(Self::Fork),
            "rebase" => Some(Self::Rebase),
            "redact" => Some(Self::Redact),
            _ => None,
        }
    }
}

/// Lineage metadata for a forked, rebased, or redacted session (§4.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionParent {
    pub session_id: ManagedId,
    pub at_seq: u64,
    pub relation: SessionRelation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub onto_session_id: Option<ManagedId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub onto_seq: Option<u64>,
}

/// Durable session header object (§4.1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: ManagedId,
    pub name: String,
    pub status: SessionStatus,
    pub head: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<SessionParent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<BTreeMap<String, String>>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_entry_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
    #[serde(rename = "_meta", skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Map<String, Value>>,
}

/// Kind of a canonical log entry (§4.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    User,
    Assistant,
    ToolCall,
    ToolResult,
    Artifact,
    Notice,
    Redacted,
}

impl EntryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
            Self::ToolCall => "tool_call",
            Self::ToolResult => "tool_result",
            Self::Artifact => "artifact",
            Self::Notice => "notice",
            Self::Redacted => "redacted",
        }
    }
}

/// Entry kinds callers may append directly (`redacted` is emitted only by `sessions_redact`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppendableEntryKind {
    User,
    Assistant,
    ToolCall,
    ToolResult,
    Artifact,
    Notice,
}

impl From<AppendableEntryKind> for EntryKind {
    fn from(value: AppendableEntryKind) -> Self {
        match value {
            AppendableEntryKind::User => Self::User,
            AppendableEntryKind::Assistant => Self::Assistant,
            AppendableEntryKind::ToolCall => Self::ToolCall,
            AppendableEntryKind::ToolResult => Self::ToolResult,
            AppendableEntryKind::Artifact => Self::Artifact,
            AppendableEntryKind::Notice => Self::Notice,
        }
    }
}

impl TryFrom<EntryKind> for AppendableEntryKind {
    type Error = ();
    fn try_from(value: EntryKind) -> Result<Self, Self::Error> {
        match value {
            EntryKind::User => Ok(Self::User),
            EntryKind::Assistant => Ok(Self::Assistant),
            EntryKind::ToolCall => Ok(Self::ToolCall),
            EntryKind::ToolResult => Ok(Self::ToolResult),
            EntryKind::Artifact => Ok(Self::Artifact),
            EntryKind::Notice => Ok(Self::Notice),
            EntryKind::Redacted => Err(()),
        }
    }
}

/// Role of an entry author (§4.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryAuthorRole {
    Person,
    Agent,
    Controller,
    System,
}

/// Structured attribution for an entry (§4.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryAuthor {
    pub role: EntryAuthorRole,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<ManagedId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<ManagedId>,
}

/// Tool call or result payload on an entry (§4.2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryTool {
    pub call_id: ManagedId,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
}

/// Artifact reference payload on an entry (§4.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryArtifact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

/// Tombstone metadata on a `redacted` entry (§4.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryRedaction {
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_kind: Option<AppendableEntryKind>,
}

/// Source provenance pointer for merged or rebased entries (§4.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryProvenance {
    pub source_session_id: ManagedId,
    pub source_seq: u64,
}

/// Canonical session log entry (§4.2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub seq: u64,
    pub id: ManagedId,
    pub at: String,
    pub kind: EntryKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<EntryAuthor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<ManagedId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submission_id: Option<ManagedId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<EntryTool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<EntryArtifact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redaction: Option<EntryRedaction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance: Option<EntryProvenance>,
    #[serde(rename = "_meta", skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Map<String, Value>>,
}

/// Caller-supplied entry for `sessions_create` and `sessions_append` (§4.3).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewEntry {
    pub kind: AppendableEntryKind,
    #[serde(default)]
    pub at: Option<String>,
    #[serde(default)]
    pub author: Option<EntryAuthor>,
    #[serde(default)]
    pub turn_id: Option<ManagedId>,
    #[serde(default)]
    pub submission_id: Option<ManagedId>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub truncated: Option<bool>,
    #[serde(default)]
    pub tool: Option<EntryTool>,
    #[serde(default)]
    pub artifact: Option<EntryArtifact>,
    #[serde(rename = "_meta", default)]
    pub meta: Option<serde_json::Map<String, Value>>,
}

/// Deterministic redaction rules for `sessions_redact` (§5.2.4).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RedactionRules {
    #[serde(default)]
    pub remove_kinds: Option<Vec<AppendableEntryKind>>,
    #[serde(default)]
    pub omit_seqs: Option<Vec<u64>>,
    #[serde(default)]
    pub strip_tool_outputs: Option<bool>,
    #[serde(default)]
    pub strip_patterns: Option<Vec<String>>,
    #[serde(default)]
    pub replace_with_tombstones: Option<bool>,
}

/// Search hit returned by `sessions_search` (§4.5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub session_id: ManagedId,
    pub seq: u64,
    pub entry_id: ManagedId,
    pub at: String,
    pub kind: EntryKind,
    pub snippet: String,
    #[serde(rename = "_meta", skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Map<String, Value>>,
}

/// Merge strategy for `sessions_merge` (§5.2.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeStrategy {
    Append,
    Squash,
}

/// Normative error codes for `dev.leostera.mcp/sessions` (§10).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionErrorCode {
    UnknownSession,
    UnknownEntry,
    UnknownShare,
    HeadConflict,
    Archived,
    UnsupportedFormat,
    IdempotencyConflict,
    LimitExceeded,
    Unsupported,
    Internal,
}

impl SessionErrorCode {
    pub const fn default_retry(self) -> ErrorRetry {
        match self {
            Self::UnknownSession
            | Self::UnknownEntry
            | Self::UnknownShare
            | Self::HeadConflict
            | Self::Archived
            | Self::UnsupportedFormat
            | Self::IdempotencyConflict
            | Self::LimitExceeded
            | Self::Unsupported => ErrorRetry::Never,
            Self::Internal => ErrorRetry::Unknown,
        }
    }
}

/// Structured tool error object (`structuredContent: { error }`) for `dev.leostera.mcp/sessions`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionError {
    pub code: SessionErrorCode,
    pub message: String,
    pub retry: ErrorRetry,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<String>,
    #[serde(rename = "_meta", skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Map<String, Value>>,
}

impl SessionError {
    pub fn new(code: SessionErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retry: code.default_retry(),
            limit: None,
            meta: None,
        }
    }

    pub fn limit_exceeded(limit: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: SessionErrorCode::LimitExceeded,
            message: message.into(),
            retry: ErrorRetry::Never,
            limit: Some(limit.into()),
            meta: None,
        }
    }
}

/// Validate a label map against spec constraints.
pub fn validate_labels(labels: &BTreeMap<String, String>) -> Result<(), SessionError> {
    if labels.len() > 64 {
        return Err(SessionError::limit_exceeded(
            "labels",
            "at most 64 labels are allowed per session",
        ));
    }
    for (k, v) in labels {
        if k.is_empty() || k.len() > session_limits::LABEL_KEY_MAX_LEN {
            return Err(SessionError::new(
                SessionErrorCode::Unsupported,
                format!(
                    "label key must be 1..={} bytes",
                    session_limits::LABEL_KEY_MAX_LEN
                ),
            ));
        }
        if v.len() > session_limits::LABEL_VALUE_MAX_LEN {
            return Err(SessionError::new(
                SessionErrorCode::Unsupported,
                format!(
                    "label value must be at most {} bytes",
                    session_limits::LABEL_VALUE_MAX_LEN
                ),
            ));
        }
    }
    Ok(())
}

/// Validate an incoming [`NewEntry`] before persistence.
pub fn validate_new_entry(entry: &NewEntry) -> Result<(), SessionError> {
    if let Some(text) = &entry.text
        && text.len() > session_limits::TEXT_MAX_LEN
    {
        return Err(SessionError::limit_exceeded(
            "text",
            format!("entry text exceeds {} bytes", session_limits::TEXT_MAX_LEN),
        ));
    }
    match entry.kind {
        AppendableEntryKind::ToolCall | AppendableEntryKind::ToolResult => {
            if entry.tool.is_none() {
                return Err(SessionError::new(
                    SessionErrorCode::Unsupported,
                    "tool_call and tool_result entries require a tool payload",
                ));
            }
        }
        AppendableEntryKind::Artifact => {
            if entry.artifact.is_none() {
                return Err(SessionError::new(
                    SessionErrorCode::Unsupported,
                    "artifact entries require an artifact payload",
                ));
            }
        }
        AppendableEntryKind::User | AppendableEntryKind::Assistant | AppendableEntryKind::Notice => {}
    }
    Ok(())
}

/// Opaque cursor for `sessions_read` (`r1:<from>:<boundary_seq>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadCursor {
    pub from_end: bool,
    pub boundary_seq: u64,
}

impl ReadCursor {
    pub fn encode(self) -> String {
        let dir = if self.from_end { "e" } else { "s" };
        format!("r1:{dir}:{}", self.boundary_seq)
    }

    pub fn decode(raw: &str) -> Option<Self> {
        let rest = raw.strip_prefix("r1:")?;
        let (dir, seq_str) = rest.split_once(':')?;
        let from_end = match dir {
            "s" => false,
            "e" => true,
            _ => return None,
        };
        let boundary_seq = seq_str.parse::<u64>().ok()?;
        Some(Self {
            from_end,
            boundary_seq,
        })
    }
}

/// Opaque cursor for `sessions_search` (`q1:<offset>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchCursor {
    pub offset: usize,
}

impl SearchCursor {
    pub fn encode(self) -> String {
        format!("q1:{}", self.offset)
    }

    pub fn decode(raw: &str) -> Option<Self> {
        let rest = raw.strip_prefix("q1:")?;
        let offset = rest.parse::<usize>().ok()?;
        Some(Self { offset })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_cursor_round_trips() {
        let c = ReadCursor {
            from_end: true,
            boundary_seq: 42,
        };
        assert_eq!(ReadCursor::decode(&c.encode()), Some(c));
        assert_eq!(ReadCursor::decode("bogus"), None);
    }

    #[test]
    fn search_cursor_round_trips() {
        let c = SearchCursor { offset: 25 };
        assert_eq!(SearchCursor::decode(&c.encode()), Some(c));
        assert_eq!(SearchCursor::decode("q1:-1"), None);
    }

    #[test]
    fn error_codes_have_expected_retry_hints() {
        assert_eq!(SessionErrorCode::HeadConflict.default_retry(), ErrorRetry::Never);
        assert_eq!(SessionErrorCode::Archived.default_retry(), ErrorRetry::Never);
        assert_eq!(SessionErrorCode::Internal.default_retry(), ErrorRetry::Unknown);
    }
}
