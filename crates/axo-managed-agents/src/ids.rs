//! Validated identifiers, names, deterministic request fingerprints, and opaque cursors.
//!
//! Boundary values are parsed into dedicated types once rather than re-validated downstream.

use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::limits;
use crate::types::Delivery;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidationError(pub &'static str);

impl fmt::Display for ValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for ValidationError {}

fn is_allowed_id_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':')
}

/// An opaque identifier: 1..=128 ASCII bytes from `A-Z a-z 0-9 _ - . :` (§4).
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Deserialize, Serialize)]
#[serde(try_from = "String", into = "String")]
pub struct ManagedId(String);

impl ManagedId {
    pub fn parse(value: impl Into<String>) -> Result<Self, ValidationError> {
        let value = value.into();
        let len = value.len();
        if !(limits::ID_MIN_LEN..=limits::ID_MAX_LEN).contains(&len) {
            return Err(ValidationError("id must be 1 to 128 characters"));
        }
        if !value.bytes().all(is_allowed_id_byte) {
            return Err(ValidationError(
                "id may contain only A-Z, a-z, 0-9, _, -, ., :",
            ));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for ManagedId {
    type Error = ValidationError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

impl From<ManagedId> for String {
    fn from(id: ManagedId) -> Self {
        id.0
    }
}

impl fmt::Display for ManagedId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Client-supplied `idempotencyKey` or `requestId`: 8..=128 characters from `A-Z a-z 0-9 _ - . :` (§5.3, §5.4).
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Deserialize, Serialize)]
#[serde(try_from = "String", into = "String")]
pub struct IdempotencyKey(String);

impl IdempotencyKey {
    pub fn parse(value: impl Into<String>) -> Result<Self, ValidationError> {
        let value = value.into();
        let len = value.len();
        if !(limits::KEY_MIN_LEN..=limits::KEY_MAX_LEN).contains(&len) {
            return Err(ValidationError("key must be 8 to 128 characters"));
        }
        if !value.bytes().all(is_allowed_id_byte) {
            return Err(ValidationError(
                "key may contain only A-Z, a-z, 0-9, _, -, ., :",
            ));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for IdempotencyKey {
    type Error = ValidationError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

impl From<IdempotencyKey> for String {
    fn from(key: IdempotencyKey) -> Self {
        key.0
    }
}

impl fmt::Display for IdempotencyKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Display name for an agent: 1..=80 characters (§4.1, §5.3).
#[derive(Clone, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(try_from = "String", into = "String")]
pub struct AgentName(String);

impl AgentName {
    pub fn parse(value: impl Into<String>) -> Result<Self, ValidationError> {
        let value = value.into();
        let chars = value.chars().count();
        if !(limits::NAME_MIN_LEN..=limits::NAME_MAX_LEN).contains(&chars) {
            return Err(ValidationError("name must be 1 to 80 characters"));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for AgentName {
    type Error = ValidationError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

impl From<AgentName> for String {
    fn from(name: AgentName) -> Self {
        name.0
    }
}

impl fmt::Display for AgentName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Canonical lowercase SHA-256 hex digest of a keyed request's inputs (§7).
#[derive(Clone, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(try_from = "String", into = "String")]
pub struct Fingerprint(String);

impl Fingerprint {
    pub fn parse(hex: impl Into<String>) -> Result<Self, ValidationError> {
        let hex = hex.into();
        if hex.len() != 64 || !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(ValidationError(
                "fingerprint must be 64 lowercase hex characters",
            ));
        }
        Ok(Self(hex))
    }

    /// Deterministic fingerprint for `agents_create` inputs (§7.1).
    pub fn for_create(
        harness: &str,
        name: Option<&str>,
        model: Option<&str>,
        instructions: Option<&str>,
        workspace: Option<&str>,
    ) -> Self {
        let mut hasher = Sha256::new();
        hash_tagged(&mut hasher, "create:v1");
        hash_str(&mut hasher, harness);
        hash_opt_str(&mut hasher, name);
        hash_opt_str(&mut hasher, model);
        hash_opt_str(&mut hasher, instructions);
        hash_opt_str(&mut hasher, workspace);
        Self(hex_lower(&hasher.finalize()))
    }

    /// Deterministic fingerprint for `agents_prompt` inputs (§7.2).
    pub fn for_prompt(text: &str, delivery: Delivery) -> Self {
        let mut hasher = Sha256::new();
        hash_tagged(&mut hasher, "prompt:v1");
        hash_str(&mut hasher, text);
        hash_str(&mut hasher, delivery.as_str());
        Self(hex_lower(&hasher.finalize()))
    }

    /// Deterministic fingerprint for `dev.leostera.mcp/sessions` keyed operations (§7).
    pub fn for_session_op(tag: &str, payload: &serde_json::Value) -> Self {
        let mut hasher = Sha256::new();
        hash_tagged(&mut hasher, tag);
        hash_canonical_json(&mut hasher, payload);
        Self(hex_lower(&hasher.finalize()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for Fingerprint {
    type Error = ValidationError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

impl From<Fingerprint> for String {
    fn from(fp: Fingerprint) -> Self {
        fp.0
    }
}

impl fmt::Display for Fingerprint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

fn hash_tagged(hasher: &mut Sha256, tag: &str) {
    hasher.update(tag.as_bytes());
    hasher.update([0u8]);
}

fn hash_str(hasher: &mut Sha256, s: &str) {
    hasher.update((s.len() as u64).to_be_bytes());
    hasher.update(s.as_bytes());
}

fn hash_opt_str(hasher: &mut Sha256, opt: Option<&str>) {
    match opt {
        None => hasher.update([0u8]),
        Some(s) => {
            hasher.update([1u8]);
            hash_str(hasher, s);
        }
    }
}

fn hash_canonical_json(hasher: &mut Sha256, value: &serde_json::Value) {
    match value {
        serde_json::Value::Null => hasher.update(b"n"),
        serde_json::Value::Bool(b) => hasher.update(if *b { b"t" } else { b"f" }),
        serde_json::Value::Number(n) => {
            hasher.update(b"#");
            hash_str(hasher, &n.to_string());
        }
        serde_json::Value::String(s) => {
            hasher.update(b"s");
            hash_str(hasher, s);
        }
        serde_json::Value::Array(items) => {
            hasher.update(b"[");
            hasher.update((items.len() as u64).to_be_bytes());
            for item in items {
                hash_canonical_json(hasher, item);
            }
        }
        serde_json::Value::Object(map) => {
            hasher.update(b"{");
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_unstable();
            hasher.update((keys.len() as u64).to_be_bytes());
            for k in keys {
                hash_str(hasher, k);
                hash_canonical_json(hasher, &map[k]);
            }
        }
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Cursor for `agents_list` pagination: `(last_activity_ms, agent_id)` in descending order.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ListCursor {
    pub sort_ts_ms: i64,
    pub agent_id: ManagedId,
}

impl ListCursor {
    pub fn encode(&self) -> String {
        format!("l1:{}:{}", self.sort_ts_ms, self.agent_id)
    }

    pub fn decode(raw: &str) -> Result<Self, ValidationError> {
        let rest = raw
            .strip_prefix("l1:")
            .ok_or(ValidationError("invalid list cursor version"))?;
        let (ts_raw, id_raw) = rest
            .split_once(':')
            .ok_or(ValidationError("malformed list cursor"))?;
        let sort_ts_ms = ts_raw
            .parse::<i64>()
            .map_err(|_| ValidationError("invalid list cursor timestamp"))?;
        let agent_id = ManagedId::parse(id_raw)?;
        Ok(Self {
            sort_ts_ms,
            agent_id,
        })
    }
}

/// Reading direction for `agents_history` (§5.6).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoryDirection {
    Start,
    End,
}

impl HistoryDirection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::End => "end",
        }
    }
}

/// Cursor for `agents_history` pagination: preserves reading direction and item index.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct HistoryCursor {
    pub direction: HistoryDirection,
    pub index: usize,
}

impl HistoryCursor {
    pub fn encode(self) -> String {
        format!("h1:{}:{}", self.direction.as_str(), self.index)
    }

    pub fn decode(raw: &str) -> Result<Self, ValidationError> {
        let rest = raw
            .strip_prefix("h1:")
            .ok_or(ValidationError("invalid history cursor version"))?;
        let (dir_raw, idx_raw) = rest
            .split_once(':')
            .ok_or(ValidationError("malformed history cursor"))?;
        let direction = match dir_raw {
            "start" => HistoryDirection::Start,
            "end" => HistoryDirection::End,
            _ => return Err(ValidationError("invalid history cursor direction")),
        };
        let index = idx_raw
            .parse::<usize>()
            .map_err(|_| ValidationError("invalid history cursor index"))?;
        Ok(Self { direction, index })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_keys_enforce_character_set_and_bounds() {
        assert!(ManagedId::parse("agt_1:foo.bar-9").is_ok());
        assert!(ManagedId::parse("").is_err());
        assert!(ManagedId::parse("a".repeat(129)).is_err());
        assert!(ManagedId::parse("bad space").is_err());
        assert!(ManagedId::parse("bad/slash").is_err());

        assert!(IdempotencyKey::parse("1234567").is_err());
        assert!(IdempotencyKey::parse("12345678").is_ok());
        assert!(IdempotencyKey::parse("k_7Qm2vR8sLx4Zp9Tn").is_ok());
        assert!(IdempotencyKey::parse("a".repeat(129)).is_err());
    }

    #[test]
    fn fingerprints_are_deterministic_and_distinguish_field_boundaries() {
        let a = Fingerprint::for_create("pi", Some("ab"), Some("c"), None, None);
        let b = Fingerprint::for_create("pi", Some("a"), Some("bc"), None, None);
        assert_ne!(a, b, "length-prefixing must prevent boundary ambiguity");
        assert_eq!(
            a,
            Fingerprint::for_create("pi", Some("ab"), Some("c"), None, None)
        );
        assert_ne!(
            Fingerprint::for_create("pi", None, None, None, None),
            Fingerprint::for_create("pi", Some(""), None, None, None)
        );

        let p1 = Fingerprint::for_prompt("hello", Delivery::FollowUp);
        let p2 = Fingerprint::for_prompt("hello", Delivery::Steer);
        let p3 = Fingerprint::for_prompt("hello!", Delivery::FollowUp);
        assert_ne!(p1, p2);
        assert_ne!(p1, p3);
        assert_eq!(Fingerprint::parse(p1.as_str()).unwrap(), p1);
    }

    #[test]
    fn cursors_round_trip_across_edge_values() {
        // Property sweep across timestamps (including negative, 0, i64::MAX) and colon-bearing ids.
        let timestamps = [i64::MIN, -1, 0, 1_700_000_000_000, i64::MAX];
        let ids = ["a", "agt_5b7d9f1a", "ns:sub:id-1.2_3"];
        for &ts in &timestamps {
            for &id in &ids {
                let cursor = ListCursor {
                    sort_ts_ms: ts,
                    agent_id: ManagedId::parse(id).unwrap(),
                };
                let encoded = cursor.encode();
                assert_eq!(ListCursor::decode(&encoded).unwrap(), cursor);
            }
        }
        assert!(ListCursor::decode("bad").is_err());
        assert!(ListCursor::decode("l1:notanint:agt_1").is_err());

        for dir in [HistoryDirection::Start, HistoryDirection::End] {
            for idx in [0usize, 1, 42, 999_999, usize::MAX] {
                let cursor = HistoryCursor {
                    direction: dir,
                    index: idx,
                };
                assert_eq!(HistoryCursor::decode(&cursor.encode()).unwrap(), cursor);
            }
        }
        assert!(HistoryCursor::decode("h1:middle:0").is_err());
        assert!(HistoryCursor::decode("h1:start:-1").is_err());
    }
}
