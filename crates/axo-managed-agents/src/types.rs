//! Domain objects and capability declarations of `dev.leostera.mcp/managed-agents` (§3, §4).

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::ids::{AgentName, IdempotencyKey, ManagedId, ValidationError};

/// How a submission joins a running conversation (§6).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Delivery {
    FollowUp,
    Steer,
    Turn,
    Interrupt,
}

impl Delivery {
    pub const ALL: [Self; 4] = [Self::FollowUp, Self::Steer, Self::Turn, Self::Interrupt];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FollowUp => "followUp",
            Self::Steer => "steer",
            Self::Turn => "turn",
            Self::Interrupt => "interrupt",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, ValidationError> {
        match raw {
            "followUp" => Ok(Self::FollowUp),
            "steer" => Ok(Self::Steer),
            "turn" => Ok(Self::Turn),
            "interrupt" => Ok(Self::Interrupt),
            _ => Err(ValidationError("unknown delivery mode")),
        }
    }
}

impl fmt::Display for Delivery {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// What the server confines its agents to (§11). Ordered from weakest to strongest.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Isolation {
    None = 0,
    Workspace = 1,
    Sandbox = 2,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspacesMode {
    None,
    Path,
    Named,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DeleteMode {
    Archive,
    Erase,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessCapability {
    pub id: ManagedId,
    pub deliveries: Vec<Delivery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instructions: Option<bool>,
}

/// Extension settings declared under `capabilities.extensions["dev.leostera.mcp/managed-agents"]` (§3).
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionSettings {
    pub harnesses: Vec<HarnessCapability>,
    pub isolation: Isolation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspaces: Option<WorkspacesMode>,
    pub delete: Vec<DeleteMode>,
    pub history: Vec<String>,
}

impl ExtensionSettings {
    /// Verifies §3 capability invariants: at least one harness with at least one delivery,
    /// at least one delete mode, and `"messages"` in `history`.
    pub fn validate(&self) -> Result<(), ValidationError> {
        if self.harnesses.is_empty() {
            return Err(ValidationError("harnesses must be non-empty"));
        }
        if self.harnesses.iter().any(|h| h.deliveries.is_empty()) {
            return Err(ValidationError("every harness must declare at least one delivery"));
        }
        if self.delete.is_empty() {
            return Err(ValidationError("delete modes must be non-empty"));
        }
        if !self.history.iter().any(|format| format == "messages") {
            return Err(ValidationError("history must include \"messages\""));
        }
        Ok(())
    }

    pub fn harness(&self, id: &str) -> Option<&HarnessCapability> {
        self.harnesses.iter().find(|h| h.id.as_str() == id)
    }
}

/// Lifecycle status of a hosted agent (§4.1).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentStatus {
    Starting,
    Idle,
    Working,
    InputRequired,
    Unavailable,
    Archived,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: ManagedId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<ManagedId>,
    pub name: AgentName,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    pub harness: ManagedId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub status: AgentStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<String>,
    #[serde(rename = "_meta", skip_serializing_if = "Option::is_none")]
    pub meta: Option<Map<String, Value>>,
}

/// State of a prompt submission (§4.2).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SubmissionState {
    Queued,
    Running,
    Completed,
    Cancelled,
    Failed,
    Dropped,
}

impl SubmissionState {
    pub const ALL: [Self; 6] = [
        Self::Queued,
        Self::Running,
        Self::Completed,
        Self::Cancelled,
        Self::Failed,
        Self::Dropped,
    ];

    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Cancelled | Self::Failed | Self::Dropped
        )
    }

    pub const fn is_open(self) -> bool {
        !self.is_terminal()
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::Failed => "failed",
            Self::Dropped => "dropped",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, ValidationError> {
        match raw {
            "queued" => Ok(Self::Queued),
            "running" => Ok(Self::Running),
            "completed" => Ok(Self::Completed),
            "cancelled" => Ok(Self::Cancelled),
            "failed" => Ok(Self::Failed),
            "dropped" => Ok(Self::Dropped),
            _ => Err(ValidationError("unknown submission state")),
        }
    }
}

impl fmt::Display for SubmissionState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionReply {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionError {
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Submission {
    pub id: ManagedId,
    pub agent_id: ManagedId,
    pub request_id: IdempotencyKey,
    pub delivery: Delivery,
    pub state: SubmissionState,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<SubmissionReply>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<SubmissionError>,
    #[serde(rename = "_meta", skip_serializing_if = "Option::is_none")]
    pub meta: Option<Map<String, Value>>,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryItemKind {
    User,
    Assistant,
    ToolCall,
    ToolResult,
    Notice,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTool {
    pub call_id: ManagedId,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    pub id: ManagedId,
    pub at: String,
    pub kind: HistoryItemKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submission_id: Option<ManagedId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<HistoryTool>,
    #[serde(rename = "_meta", skip_serializing_if = "Option::is_none")]
    pub meta: Option<Map<String, Value>>,
}
