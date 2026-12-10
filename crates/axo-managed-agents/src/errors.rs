//! Specification §12 error model: typed codes paired with fixed retry guidance.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Whether resending the same tool call input can succeed (§12).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorRetry {
    /// The call did not take effect.
    Safe,
    /// It may have taken effect; only keyed calls (§7.3) are safe to resend.
    Unknown,
    /// The same input will fail the same way.
    Never,
}

/// Normative error codes of `dev.leostera.mcp/managed-agents` (§12).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    UnknownAgent,
    UnknownSubmission,
    Unsupported,
    Busy,
    AgentUnavailable,
    Archived,
    IdempotencyConflict,
    LimitExceeded,
    RateLimited,
    Forbidden,
    Internal,
}

impl ErrorCode {
    /// Every error code, in specification table order.
    pub const ALL: [Self; 11] = [
        Self::UnknownAgent,
        Self::UnknownSubmission,
        Self::Unsupported,
        Self::Busy,
        Self::AgentUnavailable,
        Self::Archived,
        Self::IdempotencyConflict,
        Self::LimitExceeded,
        Self::RateLimited,
        Self::Forbidden,
        Self::Internal,
    ];

    /// The fixed retry hint required by §12 for this error code.
    pub const fn retry(self) -> ErrorRetry {
        match self {
            Self::Busy | Self::AgentUnavailable | Self::RateLimited => ErrorRetry::Safe,
            Self::Internal => ErrorRetry::Unknown,
            Self::UnknownAgent
            | Self::UnknownSubmission
            | Self::Unsupported
            | Self::Archived
            | Self::IdempotencyConflict
            | Self::LimitExceeded
            | Self::Forbidden => ErrorRetry::Never,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnknownAgent => "unknownAgent",
            Self::UnknownSubmission => "unknownSubmission",
            Self::Unsupported => "unsupported",
            Self::Busy => "busy",
            Self::AgentUnavailable => "agentUnavailable",
            Self::Archived => "archived",
            Self::IdempotencyConflict => "idempotencyConflict",
            Self::LimitExceeded => "limitExceeded",
            Self::RateLimited => "rateLimited",
            Self::Forbidden => "forbidden",
            Self::Internal => "internal",
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A structured tool failure matching §12 (`structuredContent.error`).
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedError {
    pub code: ErrorCode,
    pub message: String,
    pub retry: ErrorRetry,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Map<String, Value>>,
}

impl ManagedError {
    /// Constructs a §12 error with the normative retry hint derived from `code`.
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retry: code.retry(),
            retry_after_ms: None,
            data: None,
        }
    }

    pub fn with_retry_after_ms(mut self, retry_after_ms: u64) -> Self {
        self.retry_after_ms = Some(retry_after_ms);
        self
    }

    pub fn with_limit(mut self, limit_name: impl Into<String>) -> Self {
        let mut data = self.data.unwrap_or_default();
        data.insert("limit".to_owned(), Value::String(limit_name.into()));
        self.data = Some(data);
        self
    }

    /// Serializes as `{ "error": { ... } }` for `structuredContent`.
    pub fn to_error_result(&self) -> Value {
        serde_json::json!({ "error": self })
    }
}

impl fmt::Display for ManagedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ManagedError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_error_code_carries_its_normative_retry_hint() {
        for code in ErrorCode::ALL {
            let err = ManagedError::new(code, "boom");
            assert_eq!(err.retry, code.retry());
            let json = err.to_error_result();
            assert_eq!(json["error"]["code"], code.as_str());
        }
        assert_eq!(ErrorCode::Busy.retry(), ErrorRetry::Safe);
        assert_eq!(ErrorCode::AgentUnavailable.retry(), ErrorRetry::Safe);
        assert_eq!(ErrorCode::RateLimited.retry(), ErrorRetry::Safe);
        assert_eq!(ErrorCode::Internal.retry(), ErrorRetry::Unknown);
        assert_eq!(ErrorCode::UnknownAgent.retry(), ErrorRetry::Never);
        assert_eq!(ErrorCode::IdempotencyConflict.retry(), ErrorRetry::Never);
    }

    #[test]
    fn limit_exceeded_records_limit_name_under_data() {
        let err = ManagedError::new(ErrorCode::LimitExceeded, "too many agents")
            .with_limit("agentsPerPrincipal");
        let json = err.to_error_result();
        assert_eq!(json["error"]["data"]["limit"], "agentsPerPrincipal");
        assert_eq!(json["error"]["retry"], "never");
    }
}
