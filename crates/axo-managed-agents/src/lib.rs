//! Pure domain model for `dev.leostera.mcp/managed-agents` (RFD0101).
//!
//! No IO, no database, no sockets. Every rule of the extension lives here so `axo-server`,
//! `axo-mcp`, and any other implementation share one source of truth:
//!
//! - [`ids`]: validated IDs, idempotency keys, agent names, SHA-256 request fingerprints, and
//!   opaque pagination cursors.
//! - [`types`]: capability declarations, `Agent`, `Submission`, `HistoryItem`, and limits.
//! - [`state`]: submission state transitions, delivery planning, cancel targeting, and
//!   idempotency conflict resolution.
//! - [`principal`]: caller identity (`Person`, `Session`, `LocalUser`, `Remote`), visibility,
//!   human-only consent, and child-agent attenuation.
//! - [`errors`]: spec §12 error codes with fixed retry hints.

pub mod errors;
pub mod ids;
pub mod principal;
pub mod sessions;
pub mod state;
pub mod types;

pub use errors::{ErrorCode, ErrorRetry, ManagedError};
pub use ids::{
    AgentName, Fingerprint, HistoryCursor, HistoryDirection, IdempotencyKey, ListCursor, ManagedId,
    ValidationError,
};
pub use principal::{
    ChildRequest, ParentScope, Principal, RemoteAccess, check_attenuation, check_visible,
};
pub use state::{
    CancelAction, DeliveryDecision, IdempotencyResolution, plan_cancel, plan_delivery,
    resolve_idempotency,
};
pub use types::{
    Agent, AgentStatus, DeleteMode, Delivery, ExtensionSettings, HarnessCapability, HistoryItem,
    HistoryItemKind, HistoryTool, Isolation, Submission, SubmissionError, SubmissionReply,
    SubmissionState, WorkspacesMode,
};

/// The MCP extension identifier (SEP-2133).
pub const EXTENSION_ID: &str = "dev.leostera.mcp/managed-agents";

/// The MCP Tasks extension identifier (§8).
pub const TASKS_EXTENSION_ID: &str = "io.modelcontextprotocol/tasks";

/// Specification §13 normative limits.
pub mod limits {
    pub const ID_MIN_LEN: usize = 1;
    pub const ID_MAX_LEN: usize = 128;
    pub const KEY_MIN_LEN: usize = 8;
    pub const KEY_MAX_LEN: usize = 128;
    pub const NAME_MIN_LEN: usize = 1;
    pub const NAME_MAX_LEN: usize = 80;
    pub const TEXT_MIN_LEN: usize = 1;
    pub const TEXT_MAX_LEN: usize = 100_000;
    pub const INSTRUCTIONS_MAX_LEN: usize = 100_000;
    pub const MIN_QUEUE_CAPACITY: usize = 8;
    pub const MAX_QUEUE_CAPACITY: usize = 32;
    pub const MAX_WAIT_MS: u64 = 30_000;
    pub const LIST_LIMIT_DEFAULT: usize = 50;
    pub const LIST_LIMIT_MAX: usize = 100;
    pub const HISTORY_LIMIT_DEFAULT: usize = 50;
    pub const HISTORY_LIMIT_MAX: usize = 200;
    pub const IDEMPOTENCY_RETENTION_SECS: i64 = 24 * 60 * 60;
}
