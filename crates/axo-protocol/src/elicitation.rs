//! Elicitations (RFD0029): an agent asks the person, and only the person answers.
//!
//! axod owns each one. `axod mcp` asks with `axo.elicitation.request` on `axod.sock` and waits;
//! the person's answer reaches axod through the relay, from a signed-in person's client, or from
//! Axo.app on this Mac, both as `axo.elicitation.resolve`. On `axod.sock` only Axo.app, by code
//! signature, answers one.

use serde::{Deserialize, Serialize};

use crate::SessionId;

/// The longest message an agent may ask, in characters.
pub const MAX_MESSAGE_CHARS: usize = 1_000;
/// Pending at once on this Mac; more are refused until one settles.
pub const MAX_PENDING: usize = 32;
/// The default and longest finite wait for an agent's question, in milliseconds.
pub const TIMEOUT_MS: u64 = 5 * 60_000;
/// 9999-12-31T23:59:59.999Z. Older clients require a numeric expiry on every question.
pub const NO_EXPIRY: u64 = 253_402_300_799_999;

/// What the person is asked: yes or no, a structured MCP form, an out-of-band MCP URL, or sealed
/// values for a window form on this Mac.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ElicitationKind {
    Confirm,
    /// Values the agent must not see (RFD0029, the side channel for input): a client seals them
    /// to this Mac's input key, and axod fills them into the window itself.
    Input,
    /// Standard MCP form-mode elicitation (`requestedSchema` flat object of primitives).
    Form,
    /// Standard MCP URL-mode elicitation (out-of-band `https://` URL).
    Url,
}

/// The most fields one input request asks for.
pub const MAX_INPUT_FIELDS: usize = 8;
/// The longest value the person may enter in one field, in characters.
pub const MAX_INPUT_CHARS: usize = 1_000;
/// The most properties a standard MCP form-mode `requestedSchema` may declare.
pub const MAX_FORM_PROPERTIES: usize = 16;
/// The longest string value accepted in an MCP form-mode answer, in characters.
pub const MAX_FORM_STRING_CHARS: usize = 2_000;
/// The most items accepted in an MCP form-mode multi-select array answer.
pub const MAX_FORM_ARRAY_ITEMS: usize = 64;
/// The longest URL accepted in an MCP URL-mode elicitation, in characters.
pub const MAX_URL_CHARS: usize = 2_048;

/// A flat JSON object returned by an accepted MCP form-mode elicitation.
pub type ElicitationContent = serde_json::Map<String, serde_json::Value>;

/// Only the relay may put this on the wire, in a separate host-to-account notification.
#[cfg(unix)]
#[derive(Clone, PartialEq)]
pub struct RelayFormAnswer(pub ElicitationContent);

#[cfg(unix)]
impl std::fmt::Debug for RelayFormAnswer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RelayFormAnswer([redacted])")
    }
}

/// Standard MCP form-mode elicitation request payload.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormRequest {
    pub requested_schema: serde_json::Value,
}

/// Standard MCP URL-mode elicitation request payload.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UrlRequest {
    pub url: String,
}

/// What a field is for: the person's form gives it the matching autofill hint and entry.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InputFieldKind {
    Username,
    Email,
    Password,
    /// A one-time code.
    Code,
    Text,
}

/// One field the person fills, as axod read it in the window.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputField {
    /// `f0`, `f1`, …: the key of its value in the sealed answer.
    pub id: String,
    pub label: String,
    pub kind: InputFieldKind,
}

/// Where an input request's values go, all of it axod's own reading of the window, never the
/// agent's words.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputRequest {
    pub app: String,
    pub window: String,
    /// The page's origin, from the browser's web area; absent outside a browser.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    pub fields: Vec<InputField>,
    /// The button pressed after filling, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit: Option<String>,
    /// This Mac's input key: base64 of an uncompressed P-256 point. Clients pin it per Mac and
    /// seal the values to it.
    pub key: String,
}

/// Values sealed to a Mac's input key (HPKE base mode; see `axo-seal`), as base64. The plaintext
/// is `{ "values": { "<field id>": "<value>" } }`, bound to `requestId\norigin`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Sealed {
    pub enc: String,
    pub ciphertext: String,
}

/// Who asks. An agent's question is its own words; a tool's is the tool's reading of what it is
/// about to do, and only axod's own `axod mcp` (by code signature) may ask as one.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Asker {
    #[default]
    Agent,
    /// The computer-use gate, before an action it flagged or one the agent asked about.
    ComputerUse,
}

/// One question to the person, as every client shows it.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Elicitation {
    /// A lowercase UUID.
    pub id: String,
    pub session_id: SessionId,
    pub kind: ElicitationKind,
    pub asked_by: Asker,
    /// A short display heading; all material scope stays in the message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The asker's words, shown as theirs.
    pub message: String,
    /// For `Input`: the fields, where they go, and the key to seal them to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<InputRequest>,
    /// For `Form`: standard MCP flat JSON Schema (`requestedSchema`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<FormRequest>,
    /// For `Url`: standard MCP out-of-band `https://` URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<UrlRequest>,
    /// Unix milliseconds.
    pub created_at: u64,
    pub expires_at: u64,
}

/// How an elicitation ends: the person's answer, or `Cancel` when nobody answered in time or the
/// asker went away.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ElicitationAction {
    Accept,
    Decline,
    Cancel,
}

/// What a person may answer: `Cancel` is never theirs to send.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ElicitationAnswer {
    Accept,
    Decline,
}

impl ElicitationAnswer {
    /// Its wire name, which a device signs (`axo_seal::answer_message`).
    pub fn as_str(self) -> &'static str {
        match self {
            ElicitationAnswer::Accept => "accept",
            ElicitationAnswer::Decline => "decline",
        }
    }
}

impl From<ElicitationAnswer> for ElicitationAction {
    fn from(answer: ElicitationAnswer) -> Self {
        match answer {
            ElicitationAnswer::Accept => ElicitationAction::Accept,
            ElicitationAnswer::Decline => ElicitationAction::Decline,
        }
    }
}

/// `axo.elicitation.request`'s parameters, from `axod mcp`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestElicitation {
    pub session_id: SessionId,
    /// Agent questions can wait until answered or withdrawn by specifying zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub message: String,
    #[serde(default)]
    pub asked_by: Asker,
    /// Standard MCP form-mode schema. Mutually exclusive with `url`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_schema: Option<serde_json::Value>,
    /// Standard MCP URL-mode target URL (`https://...`). Mutually exclusive with `requested_schema`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// `axo.elicitation.resolve`'s parameters on `axod.sock`, from Axo.app.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveElicitation {
    pub elicitation_id: String,
    pub action: ElicitationAnswer,
    /// An input request's values by field id. Axo.app sends them in the clear on this socket,
    /// which only it may answer on; remote clients seal them instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<std::collections::BTreeMap<String, String>>,
    /// Standard MCP form-mode accepted field values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<ElicitationContent>,
}

/// Legacy 0.73 answer proof, parsed during the coordinated client update (RFD0079).
/// It confers no authority; the authenticated account relay admits human answers.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceProof {
    /// Base64 of an uncompressed P-256 point.
    pub key: String,
    pub name: String,
    /// Base64 of the raw 64-byte r‖s ECDSA signature over SHA-256.
    pub signature: String,
}

/// What comes with a person's answer to an elicitation.
#[derive(Debug, Default)]
pub enum Reply {
    /// A confirm or URL answer, or a Decline.
    #[default]
    Bare,
    /// From the phone or the web, through the relay, for a sealed `Input` request.
    Sealed(Sealed),
    /// From Axo.app on this Mac, for a sealed `Input` request.
    Values(std::collections::BTreeMap<String, String>),
    /// Standard MCP form-mode accepted content (flat primitive values).
    Content(ElicitationContent),
}

/// `axo.elicitation.list`'s result: what waits for the person, oldest first.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Pending {
    pub elicitations: Vec<Elicitation>,
}

/// `axo.elicitation.resolve`'s result.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Resolved {
    pub resolved: bool,
}

/// Shared with `@axo/protocol`'s `ELICITATION_ERRORS`.
pub const NOT_PENDING: i64 = -32011;
/// Only a person answers: on `axod.sock`, only Axo.app.
pub const NOT_A_PERSON: i64 = -32012;
/// Only axod's own tools ask as a tool.
pub const NOT_A_TOOL: i64 = -32013;
/// An input answer that is missing, did not open, or does not fit its fields: the request still
/// waits for a good one.
pub const BAD_INPUT: i64 = -32014;
/// An answer without its device's signature over it: the request still waits.
pub const BAD_SIGNATURE: i64 = -32015;
/// An answer from a device the person has not allowed at this Mac, or one it signed before it was
/// allowed (RFD0077): the request still waits, and the device waits in Axo.app's Settings.
pub const UNKNOWN_DEVICE: i64 = -32016;

/// `axo.elicitation.request`'s result: how it ended.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationOutcome {
    pub id: String,
    pub action: ElicitationAction,
    /// Present when an MCP form-mode elicitation is accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<ElicitationContent>,
}

/// Validates an MCP URL-mode target URL: must be a well-formed `https://` URL with a host,
/// no userinfo credentials, and no control/whitespace characters.
pub fn validate_elicitation_url(raw: &str) -> Result<String, String> {
    let url = raw.trim();
    if url.is_empty() || url.chars().count() > MAX_URL_CHARS {
        return Err(format!("url must be 1 to {MAX_URL_CHARS} characters"));
    }
    if url
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("url must not contain whitespace or control characters".into());
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return Err("url must use https://".into());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("url must include a host".into());
    }
    if authority.contains('@') {
        return Err("url must not embed credentials".into());
    }
    let host = authority
        .strip_prefix('[')
        .and_then(|s| s.split(']').next())
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(""));
    if host.is_empty() {
        return Err("url must include a non-empty host".into());
    }
    Ok(url.to_owned())
}

fn enum_options(prop: &serde_json::Map<String, serde_json::Value>) -> Result<Option<Vec<String>>, String> {
    if let Some(raw) = prop.get("enum") {
        let arr = raw
            .as_array()
            .ok_or_else(|| "enum must be an array of strings".to_owned())?;
        if arr.is_empty() {
            return Err("enum must not be empty".into());
        }
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item
                .as_str()
                .ok_or_else(|| "enum entries must be strings".to_owned())?;
            out.push(s.to_owned());
        }
        return Ok(Some(out));
    }
    if let Some(raw) = prop.get("oneOf") {
        let arr = raw
            .as_array()
            .ok_or_else(|| "oneOf must be an array".to_owned())?;
        if arr.is_empty() {
            return Err("oneOf must not be empty".into());
        }
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let obj = item
                .as_object()
                .ok_or_else(|| "oneOf entries must be objects".to_owned())?;
            let s = obj
                .get("const")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "oneOf entries must have string const".to_owned())?;
            out.push(s.to_owned());
        }
        return Ok(Some(out));
    }
    Ok(None)
}

fn array_enum_options(prop: &serde_json::Map<String, serde_json::Value>) -> Result<Vec<String>, String> {
    let items = prop
        .get("items")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "array property must define an items object".to_owned())?;
    if let Some(raw) = items.get("enum") {
        let arr = raw
            .as_array()
            .ok_or_else(|| "items.enum must be an array of strings".to_owned())?;
        if arr.is_empty() {
            return Err("items.enum must not be empty".into());
        }
        return arr
            .iter()
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "items.enum entries must be strings".to_owned())
            })
            .collect();
    }
    if let Some(raw) = items.get("anyOf") {
        let arr = raw
            .as_array()
            .ok_or_else(|| "items.anyOf must be an array".to_owned())?;
        if arr.is_empty() {
            return Err("items.anyOf must not be empty".into());
        }
        return arr
            .iter()
            .map(|v| {
                v.as_object()
                    .and_then(|o| o.get("const"))
                    .and_then(|c| c.as_str())
                    .map(str::to_owned)
                    .ok_or_else(|| "items.anyOf entries must have string const".to_owned())
            })
            .collect();
    }
    Err("array property items must declare enum or anyOf".into())
}

/// Validates a standard MCP form-mode `requestedSchema`: flat JSON Schema object of primitives
/// (`string`, `number`, `integer`, `boolean`, or multi-select string-enum `array`).
pub fn validate_requested_schema(schema: &serde_json::Value) -> Result<(), String> {
    let obj = schema
        .as_object()
        .ok_or_else(|| "requestedSchema must be a JSON object".to_owned())?;
    if obj.get("type").and_then(|v| v.as_str()) != Some("object") {
        return Err("requestedSchema.type must be \"object\"".into());
    }
    let props = obj
        .get("properties")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "requestedSchema.properties must be an object".to_owned())?;
    if props.is_empty() || props.len() > MAX_FORM_PROPERTIES {
        return Err(format!(
            "requestedSchema.properties must have 1 to {MAX_FORM_PROPERTIES} fields"
        ));
    }
    for (key, value) in props {
        if key.is_empty() || key.chars().count() > 64 || key.chars().any(char::is_control) {
            return Err(format!("invalid field key {key:?}"));
        }
        let prop = value
            .as_object()
            .ok_or_else(|| format!("property {key:?} must be an object"))?;
        if prop.contains_key("$ref") {
            return Err(format!("property {key:?} must not use $ref"));
        }
        let ty = prop
            .get("type")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("property {key:?} must declare a primitive type"))?;
        match ty {
            "string" => {
                let _ = enum_options(prop)?;
                if let Some(fmt) = prop.get("format") {
                    let s = fmt
                        .as_str()
                        .ok_or_else(|| format!("property {key:?} format must be a string"))?;
                    if !matches!(s, "email" | "uri" | "date" | "date-time") {
                        return Err(format!("unsupported string format {s:?} on {key:?}"));
                    }
                }
            }
            "number" | "integer" | "boolean" => {}
            "array" => {
                let _ = array_enum_options(prop)?;
            }
            other => {
                return Err(format!(
                    "unsupported property type {other:?} on {key:?}; MCP elicitations allow only flat primitives and enum arrays"
                ));
            }
        }
    }
    if let Some(req) = obj.get("required") {
        let arr = req
            .as_array()
            .ok_or_else(|| "requestedSchema.required must be an array of field names".to_owned())?;
        for item in arr {
            let name = item
                .as_str()
                .ok_or_else(|| "requestedSchema.required entries must be strings".to_owned())?;
            if !props.contains_key(name) {
                return Err(format!(
                    "requestedSchema.required names unknown property {name:?}"
                ));
            }
        }
    }
    Ok(())
}

/// Validates an accepted MCP form-mode answer object against its `requestedSchema`.
pub fn validate_form_content(
    schema: &serde_json::Value,
    content: &ElicitationContent,
) -> Result<(), String> {
    validate_requested_schema(schema)?;
    let obj = schema.as_object().expect("validated object");
    let props = obj["properties"].as_object().expect("validated properties");

    for key in content.keys() {
        if !props.contains_key(key) {
            return Err(format!("unexpected form field {key:?}"));
        }
    }
    if let Some(required) = obj.get("required").and_then(|v| v.as_array()) {
        for req in required {
            let name = req.as_str().expect("validated string");
            match content.get(name) {
                Some(v) if !v.is_null() => {}
                _ => return Err(format!("missing required form field {name:?}")),
            }
        }
    }
    for (key, value) in content {
        let prop = props[key].as_object().expect("validated prop object");
        let ty = prop["type"].as_str().expect("validated type");
        match ty {
            "string" => {
                let s = value
                    .as_str()
                    .ok_or_else(|| format!("field {key:?} must be a string"))?;
                let len = s.chars().count();
                if len > MAX_FORM_STRING_CHARS {
                    return Err(format!(
                        "field {key:?} exceeds {MAX_FORM_STRING_CHARS} characters"
                    ));
                }
                if let Some(min) = prop.get("minLength").and_then(|v| v.as_u64())
                    && (len as u64) < min
                {
                    return Err(format!("field {key:?} must be at least {min} characters"));
                }
                if let Some(max) = prop.get("maxLength").and_then(|v| v.as_u64())
                    && (len as u64) > max
                {
                    return Err(format!("field {key:?} must be at most {max} characters"));
                }
                if let Some(options) = enum_options(prop)?
                    && !options.iter().any(|opt| opt == s)
                {
                    return Err(format!("field {key:?} must be one of the allowed options"));
                }
            }
            "integer" => {
                let n = value
                    .as_i64()
                    .ok_or_else(|| format!("field {key:?} must be an integer"))?;
                if let Some(min) = prop.get("minimum").and_then(|v| v.as_f64())
                    && (n as f64) < min
                {
                    return Err(format!("field {key:?} must be >= {min}"));
                }
                if let Some(max) = prop.get("maximum").and_then(|v| v.as_f64())
                    && (n as f64) > max
                {
                    return Err(format!("field {key:?} must be <= {max}"));
                }
            }
            "number" => {
                let n = value
                    .as_f64()
                    .filter(|n| n.is_finite())
                    .ok_or_else(|| format!("field {key:?} must be a finite number"))?;
                if let Some(min) = prop.get("minimum").and_then(|v| v.as_f64())
                    && n < min
                {
                    return Err(format!("field {key:?} must be >= {min}"));
                }
                if let Some(max) = prop.get("maximum").and_then(|v| v.as_f64())
                    && n > max
                {
                    return Err(format!("field {key:?} must be <= {max}"));
                }
            }
            "boolean" => {
                if !value.is_boolean() {
                    return Err(format!("field {key:?} must be a boolean"));
                }
            }
            "array" => {
                let arr = value
                    .as_array()
                    .ok_or_else(|| format!("field {key:?} must be an array"))?;
                if arr.len() > MAX_FORM_ARRAY_ITEMS {
                    return Err(format!(
                        "field {key:?} exceeds {MAX_FORM_ARRAY_ITEMS} items"
                    ));
                }
                if let Some(min) = prop.get("minItems").and_then(|v| v.as_u64())
                    && (arr.len() as u64) < min
                {
                    return Err(format!("field {key:?} must have at least {min} items"));
                }
                if let Some(max) = prop.get("maxItems").and_then(|v| v.as_u64())
                    && (arr.len() as u64) > max
                {
                    return Err(format!("field {key:?} must have at most {max} items"));
                }
                let allowed = array_enum_options(prop)?;
                let mut seen = std::collections::HashSet::new();
                for item in arr {
                    let s = item
                        .as_str()
                        .ok_or_else(|| format!("field {key:?} items must be strings"))?;
                    if !allowed.iter().any(|opt| opt == s) {
                        return Err(format!("field {key:?} contains disallowed option {s:?}"));
                    }
                    if !seen.insert(s) {
                        return Err(format!("field {key:?} contains duplicate option {s:?}"));
                    }
                }
            }
            _ => unreachable!("validated property type"),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn elicitations_use_the_worker_s_field_names() {
        let elicitation = Elicitation {
            id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f5a".into(),
            session_id: SessionId::from_u128(1),
            kind: ElicitationKind::Confirm,
            asked_by: Asker::ComputerUse,
            title: None,
            message: "Delete the branch?".into(),
            input: None,
            form: None,
            url: None,
            created_at: 1,
            expires_at: 2,
        };
        assert_eq!(
            serde_json::to_value(&elicitation).unwrap(),
            json!({
                "id": "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f5a",
                "sessionId": "00000000-0000-0000-0000-000000000001",
                "kind": "confirm",
                "askedBy": "computerUse",
                "message": "Delete the branch?",
                "createdAt": 1,
                "expiresAt": 2,
            })
        );
        assert!(serde_json::from_value::<ElicitationAnswer>(json!("cancel")).is_err());
        for answer in [ElicitationAnswer::Accept, ElicitationAnswer::Decline] {
            assert_eq!(serde_json::to_value(answer).unwrap(), answer.as_str());
        }
    }

    #[test]
    fn validates_mcp_form_schemas_and_content() {
        let schema = json!({
            "type": "object",
            "properties": {
                "env": { "type": "string", "enum": ["staging", "prod"] },
                "replicas": { "type": "integer", "minimum": 1, "maximum": 10 },
                "dryRun": { "type": "boolean" },
                "regions": { "type": "array", "items": { "type": "string", "enum": ["us", "eu"] } }
            },
            "required": ["env", "replicas"]
        });
        assert!(validate_requested_schema(&schema).is_ok());

        let ok_content = serde_json::from_value::<ElicitationContent>(json!({
            "env": "staging",
            "replicas": 3,
            "dryRun": true,
            "regions": ["us", "eu"]
        }))
        .unwrap();
        assert!(validate_form_content(&schema, &ok_content).is_ok());

        let bad_enum = serde_json::from_value::<ElicitationContent>(json!({
            "env": "dev",
            "replicas": 3
        }))
        .unwrap();
        assert!(validate_form_content(&schema, &bad_enum).is_err());

        let nested = json!({
            "type": "object",
            "properties": { "nested": { "type": "object", "properties": {} } }
        });
        assert!(validate_requested_schema(&nested).is_err());
    }

    #[test]
    fn validates_mcp_elicitation_urls() {
        assert_eq!(
            validate_elicitation_url("https://axo.leostera.dev/auth/start").unwrap(),
            "https://axo.leostera.dev/auth/start"
        );
        assert!(validate_elicitation_url("http://example.com").is_err());
        assert!(validate_elicitation_url("javascript:alert(1)").is_err());
        assert!(validate_elicitation_url("https://user:pass@example.com").is_err());
    }
}
