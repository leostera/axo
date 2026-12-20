//! Host-side MCP server protocol implementations for:
//! - `dev.leostera.mcp/timers` (`timers_create_after`, `timers_create_interval`, `timers_list`, `timers_get`, `timers_cancel`)
//! - `dev.leostera.mcp/terminals` (`terminals_list`, `terminals_create`, `terminals_write`, `terminals_read`, `terminals_resize`, `terminals_signal`, `terminals_close`)
//! - `dev.leostera.mcp/computer-use` (`computer_capabilities`, `computer_list_apps`, `computer_list_windows`, `computer_get_window_state`, `computer_screenshot`, `computer_act`, `computer_run_steps`, `computer_request_input`)

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axo_managed_agents::{Principal, check_visible};
use axo_protocol::{Availability, PaneRole, SessionRecord, ShellRecord};
use axo_protocol::rpc::TerminalText;
use axo_protocol::timers::{AfterMillis, Delivery, IntervalMillis, TimerId, Timing};
use axo_protocol::{SessionId, ShellId, new_uuid_v4};
use axo_pty::process::WindowSize;
use axo_relay::computer::ComputerParams;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::agents::service::format_rfc3339;
use crate::core::Core;
use crate::ops;
use crate::timers::{McpCreateTimer, McpTimerError, Timers};

const MAX_WRITE_BYTES: usize = 65_536;
const DEFAULT_READ_LINES: usize = 200;
const MAX_READ_LINES: usize = 10_000;
const DEFAULT_COMPUTER_TIMEOUT_MS: u64 = 120_000;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProtocolError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
    pub(crate) retry: &'static str,
}

impl ProtocolError {
    fn never(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retry: "never",
        }
    }

    fn backoff(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retry: "afterBackoff",
        }
    }
}

pub(crate) type ProtocolResult = Result<Value, ProtocolError>;

fn now_rfc3339() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    format_rfc3339(ms)
}

fn sha256_hex(input: &[u8]) -> String {
    let digest = Sha256::digest(input);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Resolves whether `principal` can see (and optionally mutate) `session_id`.
async fn check_session_access(
    core: &Core,
    principal: &Principal,
    session_id: SessionId,
    write: bool,
) -> Result<(), ProtocolError> {
    match principal {
        Principal::Person | Principal::LocalUser | Principal::RemoteOwner { .. } => Ok(()),
        Principal::Session {
            session_id: caller_sid,
        } => {
            if write && caller_sid != &session_id.to_string() {
                return Err(ProtocolError::never(
                    "unauthorized_scope",
                    format!("caller is not permitted to mutate session {session_id}"),
                ));
            }
            Ok(())
        }
        Principal::Remote { .. } => {
            let sid = session_id;
            let owner = core
                .store
                .read(move |db| axo_store::find_agent_owner_by_session(db, sid))
                .await
                .map_err(|e| ProtocolError::backoff("internal", e.to_string()))?
                .map(|row| row.principal);
            if check_visible(principal, owner.as_ref()).is_ok() {
                Ok(())
            } else {
                Err(ProtocolError::never(
                    if write {
                        "unauthorized_scope"
                    } else {
                        "unknown_terminal"
                    },
                    format!("caller is not permitted to access session {session_id}"),
                ))
            }
        }
    }
}

/// Dispatches any `timers_*`, `terminals_*`, `computer_*`, `elicitation_create`, or
/// managed-agent lifecycle extensions (`agents_update`, `agents_wake`, `agents_models`, `agents_configure`).
pub(crate) async fn dispatch(
    core: &Arc<Core>,
    principal: &Principal,
    name: &str,
    args: Value,
) -> Option<ProtocolResult> {
    if name.starts_with("timers_") {
        return Some(dispatch_timers(core, principal, name, args).await);
    }
    if name.starts_with("terminals_") {
        return Some(dispatch_terminals(core, principal, name, args).await);
    }
    if name.starts_with("computer_") {
        return Some(dispatch_computer(core, principal, name, args).await);
    }
    if name == "elicitation_create" {
        return Some(dispatch_elicitation_create(core, principal, args).await);
    }
    if matches!(
        name,
        "agents_update" | "agents_wake" | "agents_models" | "agents_configure"
    ) {
        return Some(dispatch_agent_ext(core, principal, name, args).await);
    }
    None
}

// ─── dev.leostera.mcp/timers ────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TimersCreateAfterArgs {
    text: String,
    delay_ms: u64,
    target: Option<String>,
    delivery: Option<String>,
    idempotency_key: Option<String>,
    metadata: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TimersCreateIntervalArgs {
    text: String,
    interval_ms: u64,
    target: Option<String>,
    delivery: Option<String>,
    max_firings: Option<u64>,
    idempotency_key: Option<String>,
    metadata: Option<Value>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TimersListArgs {
    target: Option<String>,
    #[serde(default)]
    include_retired: Option<bool>,
    cursor: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TimerIdArgs {
    timer_id: String,
}

fn parse_delivery(raw: Option<&str>) -> Result<Delivery, ProtocolError> {
    match raw {
        None | Some("followUp") => Ok(Delivery::FollowUp),
        Some("steer") => Ok(Delivery::Steer),
        Some("prompt") | Some("turn") => Ok(Delivery::Turn),
        Some(other) => Err(ProtocolError::never(
            "invalid_argument",
            format!("unsupported delivery: {other}"),
        )),
    }
}

fn resolve_timer_target(
    principal: &Principal,
    raw: Option<&str>,
) -> Result<SessionId, ProtocolError> {
    match raw {
        None | Some("self") => match principal {
            Principal::Session { session_id } => SessionId::parse(session_id)
                .ok_or_else(|| ProtocolError::never("target_unavailable", "invalid self session")),
            _ => Err(ProtocolError::never(
                "invalid_argument",
                "target session ID is required for non-session callers",
            )),
        },
        Some(s) => SessionId::parse(s).ok_or_else(|| {
            ProtocolError::never("invalid_argument", format!("invalid target session ID: {s}"))
        }),
    }
}

fn map_timer_error(err: McpTimerError) -> ProtocolError {
    match err {
        McpTimerError::InvalidArgument(m) => ProtocolError::never("invalid_argument", m),
        McpTimerError::QuotaExceeded(m) => ProtocolError::never("quota_exceeded", m),
        McpTimerError::TargetUnavailable(m) => ProtocolError::never("target_unavailable", m),
        McpTimerError::UnknownTimer(m) => ProtocolError::never("unknown_timer", m),
        McpTimerError::IdempotencyConflict(m) => ProtocolError::never("idempotency_conflict", m),
    }
}

async fn dispatch_timers(
    core: &Arc<Core>,
    principal: &Principal,
    name: &str,
    args: Value,
) -> ProtocolResult {
    match name {
        "timers_create_after" => {
            let req: TimersCreateAfterArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let delay = AfterMillis::try_from(req.delay_ms)
                .map_err(|e| ProtocolError::never("invalid_delay", e.0))?;
            let delivery = parse_delivery(req.delivery.as_deref())?;
            let target = resolve_timer_target(principal, req.target.as_deref())?;
            check_session_access(core, principal, target, false).await.map_err(|_| {
                ProtocolError::never("unauthorized", "caller cannot schedule timer for target")
            })?;
            let fingerprint = sha256_hex(
                format!("after|{}|{}|{:?}|{}", target, req.delay_ms, delivery, req.text).as_bytes(),
            );
            let timer = Timers::create_mcp(
                core,
                principal,
                McpCreateTimer {
                    target,
                    text: req.text,
                    delivery,
                    timing: Timing::After(delay),
                    max_firings: None,
                    idempotency_key: req.idempotency_key,
                    request_fingerprint: fingerprint,
                    metadata: req.metadata,
                },
            )
            .map_err(map_timer_error)?;
            Ok(json!({ "timer": timer }))
        }
        "timers_create_interval" => {
            let req: TimersCreateIntervalArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let interval = IntervalMillis::try_from(req.interval_ms)
                .map_err(|e| ProtocolError::never("invalid_interval", e.0))?;
            if req.max_firings == Some(0) {
                return Err(ProtocolError::never(
                    "invalid_argument",
                    "maxFirings must be >= 1",
                ));
            }
            let delivery = parse_delivery(req.delivery.as_deref())?;
            let target = resolve_timer_target(principal, req.target.as_deref())?;
            check_session_access(core, principal, target, false).await.map_err(|_| {
                ProtocolError::never("unauthorized", "caller cannot schedule timer for target")
            })?;
            let fingerprint = sha256_hex(
                format!(
                    "interval|{}|{}|{:?}|{:?}|{}",
                    target, req.interval_ms, delivery, req.max_firings, req.text
                )
                .as_bytes(),
            );
            let timer = Timers::create_mcp(
                core,
                principal,
                McpCreateTimer {
                    target,
                    text: req.text,
                    delivery,
                    timing: Timing::Interval(interval),
                    max_firings: req.max_firings,
                    idempotency_key: req.idempotency_key,
                    request_fingerprint: fingerprint,
                    metadata: req.metadata,
                },
            )
            .map_err(map_timer_error)?;
            Ok(json!({ "timer": timer }))
        }
        "timers_list" => {
            let req: TimersListArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let _ = req.include_retired;
            let _ = req.cursor;
            let target = match req.target.as_deref() {
                None => None,
                Some(raw) => Some(resolve_timer_target(principal, Some(raw))?),
            };
            let limit = req.limit.unwrap_or(50).clamp(1, 200);
            let mut timers = core.timers.list_mcp(principal, target);
            timers.truncate(limit);
            Ok(json!({ "timers": timers }))
        }
        "timers_get" => {
            let req: TimerIdArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let id = TimerId::try_from(req.timer_id)
                .map_err(|_| ProtocolError::never("unknown_timer", "unknown timer"))?;
            let timer = core.timers.get_mcp(principal, &id).map_err(map_timer_error)?;
            Ok(json!({ "timer": timer }))
        }
        "timers_cancel" => {
            let req: TimerIdArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let id = TimerId::try_from(req.timer_id)
                .map_err(|_| ProtocolError::never("unknown_timer", "unknown timer"))?;
            core.timers
                .cancel_mcp(principal, &id)
                .map_err(map_timer_error)
        }
        other => Err(ProtocolError::never(
            "invalid_argument",
            format!("unknown timer tool: {other}"),
        )),
    }
}

// ─── dev.leostera.mcp/terminals ─────────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalsListArgs {
    scope: Option<String>,
    include_exited: Option<bool>,
    cursor: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalsCreateArgs {
    scope: Option<String>,
    title: Option<String>,
    cwd: Option<String>,
    command: Option<String>,
    args: Option<Vec<String>>,
    env: Option<Map<String, Value>>,
    cols: Option<u32>,
    rows: Option<u32>,
    metadata: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalsWriteArgs {
    terminal_id: String,
    data: String,
    encoding: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalsReadArgs {
    terminal_id: String,
    lines: Option<usize>,
    include_ansi: Option<bool>,
    since_seq: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalsResizeArgs {
    terminal_id: String,
    cols: u32,
    rows: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalsSignalArgs {
    terminal_id: String,
    signal: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalsCloseArgs {
    terminal_id: String,
    force: Option<bool>,
}

fn format_terminal_id(session_id: SessionId, shell_id: ShellId) -> String {
    format!("{}:{}", session_id, shell_id.get())
}

fn parse_terminal_id(raw: &str) -> Result<(SessionId, ShellId), ProtocolError> {
    let Some((sid_raw, shell_raw)) = raw.rsplit_once(':') else {
        return Err(ProtocolError::never(
            "unknown_terminal",
            format!("invalid terminalId (expected <sessionId>:<shellId>): {raw}"),
        ));
    };
    let sid = SessionId::parse(sid_raw).ok_or_else(|| {
        ProtocolError::never("unknown_terminal", format!("unknown terminal: {raw}"))
    })?;
    let shell_num: i64 = shell_raw.parse().map_err(|_| {
        ProtocolError::never("unknown_terminal", format!("unknown terminal: {raw}"))
    })?;
    let shell_id = ShellId::try_from(shell_num).map_err(|_| {
        ProtocolError::never("unknown_terminal", format!("unknown terminal: {raw}"))
    })?;
    Ok((sid, shell_id))
}

fn shell_is_open_terminal(shell: &ShellRecord) -> bool {
    shell.process_id > 0 || shell.availability == Availability::Available
}

fn shell_to_terminal_json(
    session: &SessionRecord,
    shell: &ShellRecord,
    writable: bool,
    cols: u16,
    rows: u16,
) -> Value {
    let created_at = format_rfc3339(session.created_at.saturating_mul(1000) as i64);
    let updated_at = now_rfc3339();
    let status = if shell_is_open_terminal(shell) {
        "running"
    } else {
        "exited"
    };
    let mut map = Map::new();
    map.insert(
        "id".into(),
        json!(format_terminal_id(session.id, shell.id)),
    );
    map.insert("scope".into(), json!(session.id.to_string()));
    map.insert("title".into(), json!(session.name));
    map.insert(
        "cwd".into(),
        json!(shell.initial_pwd.to_string_lossy().to_string()),
    );
    map.insert("cols".into(), json!(cols));
    map.insert("rows".into(), json!(rows));
    map.insert("status".into(), json!(status));
    map.insert("writable".into(), json!(writable));
    map.insert("createdAt".into(), json!(created_at));
    map.insert("updatedAt".into(), json!(updated_at));
    Value::Object(map)
}

fn decode_base64(input: &str) -> Result<Vec<u8>, ProtocolError> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.len() % 4 != 0 {
        return Err(ProtocolError::never(
            "invalid_argument",
            "invalid base64 payload length",
        ));
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let a = val(chunk[0]).ok_or_else(|| ProtocolError::never("invalid_argument", "invalid base64"))?;
        let b = val(chunk[1]).ok_or_else(|| ProtocolError::never("invalid_argument", "invalid base64"))?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]).ok_or_else(|| ProtocolError::never("invalid_argument", "invalid base64"))?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3]).ok_or_else(|| ProtocolError::never("invalid_argument", "invalid base64"))?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

async fn dispatch_terminals(
    core: &Arc<Core>,
    principal: &Principal,
    name: &str,
    args: Value,
) -> ProtocolResult {
    match name {
        "terminals_list" => {
            let req: TerminalsListArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let _ = req.cursor;
            let include_exited = req.include_exited.unwrap_or(false);
            let limit = req.limit.unwrap_or(50).clamp(1, 200);
            let scope_filter = match req.scope.as_deref() {
                None => None,
                Some("self") => match principal {
                    Principal::Session { session_id } => SessionId::parse(session_id),
                    _ => None,
                },
                Some(raw) => Some(SessionId::parse(raw).ok_or_else(|| {
                    ProtocolError::never("invalid_argument", format!("invalid scope: {raw}"))
                })?),
            };
            let records = core.catalog.records();
            let mut terminals = Vec::new();
            for session in &records {
                if let Some(target) = scope_filter {
                    if session.id != target {
                        continue;
                    }
                }
                if check_session_access(core, principal, session.id, false)
                    .await
                    .is_err()
                {
                    continue;
                }
                let writable = check_session_access(core, principal, session.id, true)
                    .await
                    .is_ok();
                for shell in &session.shells {
                    if shell.role != PaneRole::Terminal {
                        continue;
                    }
                    if !include_exited && !shell_is_open_terminal(shell) {
                        continue;
                    }
                    terminals.push(shell_to_terminal_json(session, shell, writable, 80, 24));
                    if terminals.len() >= limit {
                        break;
                    }
                }
                if terminals.len() >= limit {
                    break;
                }
            }
            Ok(json!({ "terminals": terminals }))
        }
        "terminals_create" => {
            let req: TerminalsCreateArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let _ = (req.title, req.cwd, req.command, req.args, req.env, req.metadata);
            let sid = match req.scope.as_deref() {
                None | Some("self") => match principal {
                    Principal::Session { session_id } => SessionId::parse(session_id).ok_or_else(|| {
                        ProtocolError::never("invalid_argument", "invalid self session")
                    })?,
                    _ => {
                        // Pick first open session if none specified for owner callers.
                        core.catalog
                            .records()
                            .into_iter()
                            .next()
                            .map(|r| r.id)
                            .ok_or_else(|| {
                                ProtocolError::never(
                                    "invalid_argument",
                                    "scope (sessionId) is required when no session is open",
                                )
                            })?
                    }
                },
                Some(raw) => SessionId::parse(raw).ok_or_else(|| {
                    ProtocolError::never("invalid_argument", format!("invalid scope: {raw}"))
                })?,
            };
            check_session_access(core, principal, sid, true).await?;
            let shell = ops::create_shell(core, sid).await.map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    ProtocolError::never("unknown_terminal", format!("session not open: {sid}"))
                } else {
                    ProtocolError::backoff("internal", e.to_string())
                }
            })?;
            let cols = req.cols.unwrap_or(80).clamp(10, 500) as u16;
            let rows = req.rows.unwrap_or(24).clamp(2, 300) as u16;
            if req.cols.is_some() || req.rows.is_some() {
                if let Some(ws) = WindowSize::new(u32::from(rows), u32::from(cols)) {
                    let _ = ops::resize(core, sid, shell.id, ws).await;
                }
            }
            let session = core
                .catalog
                .records()
                .into_iter()
                .find(|r| r.id == sid)
                .ok_or_else(|| ProtocolError::never("unknown_terminal", "session closed"))?;
            Ok(json!({
                "terminal": shell_to_terminal_json(&session, &shell, true, cols, rows)
            }))
        }
        "terminals_write" => {
            let req: TerminalsWriteArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let (sid, shell_id) = parse_terminal_id(&req.terminal_id)?;
            check_session_access(core, principal, sid, true).await?;
            let bytes = match req.encoding.as_deref() {
                None | Some("utf8") => req.data.into_bytes(),
                Some("base64") => decode_base64(&req.data)?,
                Some(other) => {
                    return Err(ProtocolError::never(
                        "invalid_argument",
                        format!("unsupported encoding: {other}"),
                    ));
                }
            };
            if bytes.len() > MAX_WRITE_BYTES {
                return Err(ProtocolError::never(
                    "write_too_large",
                    format!("write exceeds maximum of {MAX_WRITE_BYTES} bytes"),
                ));
            }
            let text_str = String::from_utf8(bytes.clone()).map_err(|_| {
                ProtocolError::never("invalid_argument", "terminal write must be valid UTF-8")
            })?;
            let text = TerminalText::try_from(text_str)
                .map_err(|e| ProtocolError::never("invalid_argument", e.0))?;
            ops::write_text(core, sid, shell_id, text)
                .await
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::NotFound => {
                        ProtocolError::never("unknown_terminal", "terminal is not open")
                    }
                    std::io::ErrorKind::BrokenPipe => {
                        ProtocolError::never("terminal_exited", "terminal has exited")
                    }
                    _ => ProtocolError::backoff("internal", e.to_string()),
                })?;
            Ok(json!({
                "terminalId": format_terminal_id(sid, shell_id),
                "bytesWritten": bytes.len(),
            }))
        }
        "terminals_read" => {
            let req: TerminalsReadArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let _ = (req.include_ansi, req.since_seq);
            let (sid, shell_id) = parse_terminal_id(&req.terminal_id)?;
            check_session_access(core, principal, sid, false).await?;
            let lines = req.lines.unwrap_or(DEFAULT_READ_LINES);
            if !(1..=MAX_READ_LINES).contains(&lines) {
                return Err(ProtocolError::never(
                    "invalid_argument",
                    format!("lines must be between 1 and {MAX_READ_LINES}"),
                ));
            }
            let screen = ops::screen(core, sid, shell_id, lines)
                .await
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::NotFound => {
                        ProtocolError::never("unknown_terminal", "terminal is not open")
                    }
                    _ => ProtocolError::backoff("internal", e.to_string()),
                })?;
            let line_count = screen.text.lines().count();
            let last_col = screen.text.lines().last().map_or(0, |l| l.chars().count());
            let running = core
                .catalog
                .records()
                .into_iter()
                .find(|s| s.id == sid)
                .and_then(|s| s.shells.into_iter().find(|sh| sh.id == shell_id))
                .is_some_and(|sh| shell_is_open_terminal(&sh));
            let seq = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(1);
            Ok(json!({
                "terminalId": format_terminal_id(sid, shell_id),
                "screen": screen.text,
                "scrollbackLines": line_count,
                "cols": 80,
                "rows": 24,
                "cursor": { "row": line_count.min(23), "col": last_col.min(79) },
                "status": if running { "running" } else { "exited" },
                "seq": seq,
            }))
        }
        "terminals_resize" => {
            let req: TerminalsResizeArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let (sid, shell_id) = parse_terminal_id(&req.terminal_id)?;
            check_session_access(core, principal, sid, true).await?;
            if !(10..=500).contains(&req.cols) || !(2..=300).contains(&req.rows) {
                return Err(ProtocolError::never(
                    "invalid_size",
                    "cols must be 10..500 and rows must be 2..300",
                ));
            }
            let ws = WindowSize::new(req.rows, req.cols)
                .ok_or_else(|| ProtocolError::never("invalid_size", "invalid terminal size"))?;
            ops::resize(core, sid, shell_id, ws)
                .await
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::NotFound => {
                        ProtocolError::never("unknown_terminal", "terminal is not open")
                    }
                    _ => ProtocolError::backoff("internal", e.to_string()),
                })?;
            let session = core
                .catalog
                .records()
                .into_iter()
                .find(|s| s.id == sid)
                .ok_or_else(|| ProtocolError::never("unknown_terminal", "terminal is not open"))?;
            let shell = session
                .shells
                .iter()
                .find(|sh| sh.id == shell_id)
                .ok_or_else(|| ProtocolError::never("unknown_terminal", "terminal is not open"))?;
            Ok(json!({
                "terminal": shell_to_terminal_json(
                    &session,
                    shell,
                    true,
                    req.cols as u16,
                    req.rows as u16,
                )
            }))
        }
        "terminals_signal" => {
            let req: TerminalsSignalArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let (sid, shell_id) = parse_terminal_id(&req.terminal_id)?;
            check_session_access(core, principal, sid, true).await?;
            let ctrl_seq = match req.signal.as_str() {
                "SIGINT" => Some("\u{0003}"),
                "EOF" => Some("\u{0004}"),
                "SIGQUIT" => Some("\u{001c}"),
                "SIGTERM" | "SIGKILL" | "SIGHUP" => None,
                other => {
                    return Err(ProtocolError::never(
                        "invalid_argument",
                        format!("unsupported signal: {other}"),
                    ));
                }
            };
            if let Some(seq) = ctrl_seq {
                let text = TerminalText::try_from(seq.to_string())
                    .map_err(|e| ProtocolError::never("invalid_argument", e.0))?;
                ops::write_text(core, sid, shell_id, text)
                    .await
                    .map_err(|e| match e.kind() {
                        std::io::ErrorKind::NotFound => {
                            ProtocolError::never("unknown_terminal", "terminal is not open")
                        }
                        _ => ProtocolError::backoff("internal", e.to_string()),
                    })?;
            } else {
                #[cfg(unix)]
                {
                    let pid = core
                        .catalog
                        .records()
                        .into_iter()
                        .find(|s| s.id == sid)
                        .and_then(|s| s.shells.into_iter().find(|sh| sh.id == shell_id))
                        .map(|sh| sh.process_id)
                        .ok_or_else(|| {
                            ProtocolError::never("unknown_terminal", "terminal is not open")
                        })?;
                    if pid == 0 {
                        return Err(ProtocolError::never(
                            "terminal_exited",
                            "terminal has already exited",
                        ));
                    }
                    let sig = match req.signal.as_str() {
                        "SIGTERM" => libc::SIGTERM,
                        "SIGKILL" => libc::SIGKILL,
                        "SIGHUP" => libc::SIGHUP,
                        _ => libc::SIGTERM,
                    };
                    // SAFETY: sending POSIX signal to the terminal process group / process.
                    unsafe {
                        let pgid = -(pid as libc::pid_t);
                        if libc::kill(pgid, sig) != 0 {
                            let _ = libc::kill(pid as libc::pid_t, sig);
                        }
                    }
                }
            }
            Ok(json!({
                "terminalId": format_terminal_id(sid, shell_id),
                "signaled": true,
            }))
        }
        "terminals_close" => {
            let req: TerminalsCloseArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let _ = req.force;
            let (sid, shell_id) = parse_terminal_id(&req.terminal_id)?;
            check_session_access(core, principal, sid, true).await?;
            ops::close_shell(core, sid, shell_id)
                .await
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::NotFound => {
                        ProtocolError::never("unknown_terminal", "terminal is not open")
                    }
                    _ => ProtocolError::backoff("internal", e.to_string()),
                })?;
            Ok(json!({
                "terminalId": format_terminal_id(sid, shell_id),
                "closed": true,
            }))
        }
        other => Err(ProtocolError::never(
            "invalid_argument",
            format!("unknown terminal tool: {other}"),
        )),
    }
}

// ─── dev.leostera.mcp/computer-use ──────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComputerListWindowsArgs {
    pid: Option<i64>,
    app_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComputerGetWindowStateArgs {
    pid: i64,
    window_id: u64,
    query: Option<String>,
    include_screenshot: Option<bool>,
    max_elements: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComputerScreenshotArgs {
    display_id: Option<u64>,
    region: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComputerActArgs {
    action: Value,
    #[serde(default)]
    confirm: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComputerStepInput {
    action: Value,
    #[serde(default)]
    confirm: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComputerRunStepsArgs {
    pid: Option<i64>,
    window_id: Option<u64>,
    steps: Vec<ComputerStepInput>,
    observe: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComputerRequestInputArgs {
    target: Value,
    reason: Option<String>,
}

fn translate_action_to_cua(
    action: &Value,
    default_pid: Option<i64>,
    default_window_id: Option<u64>,
) -> Result<(String, Value), ProtocolError> {
    let obj = action
        .as_object()
        .ok_or_else(|| ProtocolError::never("invalid_argument", "action must be an object"))?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| ProtocolError::never("invalid_argument", "action.kind is required"))?;
    let mut cua_args = Map::new();
    if let Some(pid) = obj.get("pid").and_then(Value::as_i64).or(default_pid) {
        cua_args.insert("pid".into(), json!(pid));
    }
    if let Some(wid) = obj
        .get("windowId")
        .and_then(Value::as_u64)
        .or(default_window_id)
    {
        cua_args.insert("window_id".into(), json!(wid));
    }
    if let Some(target) = obj.get("target").and_then(Value::as_object) {
        if let Some(tok) = target.get("elementToken").and_then(Value::as_str) {
            cua_args.insert("element_token".into(), json!(tok));
        }
        if let Some(role) = target.get("role").and_then(Value::as_str) {
            cua_args.insert("role".into(), json!(role));
        }
        if let Some(name) = target.get("name").and_then(Value::as_str) {
            cua_args.insert("name".into(), json!(name));
        }
        if let Some(idx) = target.get("index").and_then(Value::as_u64) {
            cua_args.insert("index".into(), json!(idx));
        }
        if let Some(x) = target.get("x") {
            cua_args.insert("x".into(), x.clone());
        }
        if let Some(y) = target.get("y") {
            cua_args.insert("y".into(), y.clone());
        }
    }
    match kind {
        "click" | "double_click" | "right_click" => {}
        "type_text" => {
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| ProtocolError::never("invalid_argument", "type_text requires text"))?;
            cua_args.insert("text".into(), json!(text));
        }
        "set_value" => {
            let value = obj
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| ProtocolError::never("invalid_argument", "set_value requires value"))?;
            cua_args.insert("value".into(), json!(value));
        }
        "press_key" => {
            let key = obj
                .get("key")
                .and_then(Value::as_str)
                .ok_or_else(|| ProtocolError::never("invalid_argument", "press_key requires key"))?;
            cua_args.insert("key".into(), json!(key));
        }
        "hotkey" => {
            let keys = obj
                .get("keys")
                .and_then(Value::as_array)
                .ok_or_else(|| ProtocolError::never("invalid_argument", "hotkey requires keys"))?;
            cua_args.insert("keys".into(), Value::Array(keys.clone()));
        }
        "scroll" => {
            if let Some(dx) = obj.get("deltaX") {
                cua_args.insert("delta_x".into(), dx.clone());
            }
            if let Some(dy) = obj.get("deltaY") {
                cua_args.insert("delta_y".into(), dy.clone());
            }
        }
        "drag" => {
            if let Some(from) = obj.get("from") {
                cua_args.insert("from".into(), from.clone());
            }
            if let Some(to) = obj.get("to") {
                cua_args.insert("to".into(), to.clone());
            }
        }
        "invoke_menu" => {
            let path = obj
                .get("path")
                .and_then(Value::as_array)
                .ok_or_else(|| ProtocolError::never("invalid_argument", "invoke_menu requires path"))?;
            cua_args.insert("path".into(), Value::Array(path.clone()));
        }
        "launch_app" => {
            let app = obj
                .get("app")
                .and_then(Value::as_str)
                .ok_or_else(|| ProtocolError::never("invalid_argument", "launch_app requires app"))?;
            cua_args.insert("app".into(), json!(app));
        }
        "bring_to_front" => {}
        "set_window_frame" => {
            let frame = obj.get("frame").ok_or_else(|| {
                ProtocolError::never("invalid_argument", "set_window_frame requires frame")
            })?;
            if let Some(f) = frame.as_object() {
                for k in ["x", "y", "width", "height"] {
                    if let Some(v) = f.get(k) {
                        cua_args.insert(k.into(), v.clone());
                    }
                }
            }
        }
        other => {
            return Err(ProtocolError::never(
                "unsupported_action",
                format!("unsupported computer action kind: {other}"),
            ));
        }
    }
    Ok((kind.to_string(), Value::Object(cua_args)))
}

fn pick_computer_session(core: &Core, principal: &Principal) -> Result<SessionId, ProtocolError> {
    if let Principal::Session { session_id } = principal {
        if let Some(sid) = SessionId::parse(session_id) {
            return Ok(sid);
        }
    }
    core.catalog
        .records()
        .into_iter()
        .next()
        .map(|s| s.id)
        .ok_or_else(|| {
            ProtocolError::never(
                "permission_denied",
                "no open host session is available to present human safety confirmations",
            )
        })
}

async fn run_cua_remote(
    core: &Arc<Core>,
    principal: &Principal,
    tool: &str,
    args: Value,
    confirm: bool,
) -> Result<Value, ProtocolError> {
    let session_id = pick_computer_session(core, principal)?;
    let call_id = new_uuid_v4().unwrap_or_else(|_| "mcp-computer".into());
    let from = match principal {
        Principal::Person | Principal::LocalUser => "local user".to_string(),
        Principal::Session { session_id } => format!("session {session_id}"),
        Principal::RemoteOwner { .. } => "account MCP client".to_string(),
        Principal::Remote { .. } => "remote MCP client".to_string(),
    };
    let params = ComputerParams {
        account_id: String::new(),
        call_id,
        tool: tool.to_string(),
        args,
        confirm,
        session_id,
        from,
        timeout_ms: DEFAULT_COMPUTER_TIMEOUT_MS,
    };
    core.computer
        .remote(core.as_ref(), &params)
        .await
        .map_err(|err| {
            let msg = err.message;
            let code = if msg.to_ascii_lowercase().contains("declin") {
                "gate_declined"
            } else if msg.to_ascii_lowercase().contains("time") {
                "gate_timeout"
            } else if msg.to_ascii_lowercase().contains("lock") {
                "screen_locked"
            } else if msg.to_ascii_lowercase().contains("permission")
                || msg.to_ascii_lowercase().contains("grant")
            {
                "permission_denied"
            } else {
                "unsupported_action"
            };
            ProtocolError::never(code, msg)
        })
}

fn unwrap_cua_result(raw: Value) -> Result<Value, ProtocolError> {
    if raw.get("isError").and_then(Value::as_bool) == Some(true) {
        let msg = raw["content"]
            .as_array()
            .and_then(|a| a.first())
            .and_then(|c| c.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("computer tool failed")
            .to_string();
        return Err(ProtocolError::never("internal", msg));
    }
    Ok(raw)
}

async fn dispatch_computer(
    core: &Arc<Core>,
    principal: &Principal,
    name: &str,
    args: Value,
) -> ProtocolResult {
    match name {
        "computer_capabilities" => {
            let status = tokio::task::spawn_blocking(axo_computer_use::ComputerUse::status)
                .await
                .unwrap_or_else(|_| json!({ "available": false }));
            let platform = if cfg!(target_os = "macos") {
                "macos"
            } else if cfg!(target_os = "linux") {
                "linux"
            } else {
                "windows"
            };
            let accessibility = status["accessibility"].as_bool().unwrap_or(false);
            let screen_recording = status["screenRecording"].as_bool().unwrap_or(false);
            let input_side = status["requestInput"].as_bool().unwrap_or(false);
            Ok(json!({
                "capabilities": {
                    "platform": platform,
                    "backgroundExecution": cfg!(target_os = "macos"),
                    "accessibility": accessibility,
                    "screenCapture": screen_recording,
                    "inputSideChannel": input_side,
                    "sudoSideChannel": cfg!(target_os = "linux"),
                    "maxSteps": 32,
                    "supportedActions": [
                        "click",
                        "double_click",
                        "right_click",
                        "type_text",
                        "set_value",
                        "press_key",
                        "hotkey",
                        "scroll",
                        "drag",
                        "invoke_menu",
                        "launch_app",
                        "bring_to_front",
                        "set_window_frame"
                    ]
                },
                "permissions": {
                    "accessibility": if accessibility { "granted" } else { "denied" },
                    "screenCapture": if screen_recording { "granted" } else { "denied" }
                }
            }))
        }
        "computer_list_apps" => {
            let raw = unwrap_cua_result(
                run_cua_remote(core, principal, "list_apps", json!({}), false).await?,
            )?;
            let apps = raw["structuredContent"]["apps"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            Ok(json!({ "apps": apps, "raw": raw["structuredContent"] }))
        }
        "computer_list_windows" => {
            let req: ComputerListWindowsArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let mut cua_args = Map::new();
            if let Some(pid) = req.pid {
                cua_args.insert("pid".into(), json!(pid));
            }
            if let Some(app_name) = req.app_name {
                cua_args.insert("app_name".into(), json!(app_name));
            }
            let raw = unwrap_cua_result(
                run_cua_remote(core, principal, "list_windows", Value::Object(cua_args), false)
                    .await?,
            )?;
            let windows = raw["structuredContent"]["windows"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            Ok(json!({ "windows": windows, "raw": raw["structuredContent"] }))
        }
        "computer_get_window_state" => {
            let req: ComputerGetWindowStateArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let mut cua_args = Map::new();
            cua_args.insert("pid".into(), json!(req.pid));
            cua_args.insert("window_id".into(), json!(req.window_id));
            if let Some(query) = req.query {
                cua_args.insert("query".into(), json!(query));
            }
            if let Some(inc) = req.include_screenshot {
                cua_args.insert("include_screenshot".into(), json!(inc));
            }
            if let Some(max) = req.max_elements {
                cua_args.insert("max_elements".into(), json!(max));
            }
            let raw = unwrap_cua_result(
                run_cua_remote(
                    core,
                    principal,
                    "get_window_state",
                    Value::Object(cua_args),
                    false,
                )
                .await?,
            )?;
            Ok(raw["structuredContent"].clone())
        }
        "computer_screenshot" => {
            let req: ComputerScreenshotArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let mut cua_args = Map::new();
            if let Some(d) = req.display_id {
                cua_args.insert("display_id".into(), json!(d));
            }
            if let Some(r) = req.region {
                cua_args.insert("region".into(), r);
            }
            let raw = unwrap_cua_result(
                run_cua_remote(core, principal, "screenshot", Value::Object(cua_args), false)
                    .await?,
            )?;
            Ok(raw)
        }
        "computer_act" => {
            let req: ComputerActArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let (tool, cua_args) = translate_action_to_cua(&req.action, None, None)?;
            let raw = unwrap_cua_result(
                run_cua_remote(core, principal, &tool, cua_args, req.confirm).await?,
            )?;
            let summary = raw["content"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("action applied")
                .to_string();
            Ok(json!({
                "applied": true,
                "gateDecision": if req.confirm { "approved" } else { "allowed" },
                "summary": summary,
            }))
        }
        "computer_run_steps" => {
            let req: ComputerRunStepsArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            if req.steps.is_empty() || req.steps.len() > 32 {
                return Err(ProtocolError::never(
                    "invalid_argument",
                    "steps must contain between 1 and 32 actions",
                ));
            }
            let mut translated = Vec::with_capacity(req.steps.len());
            let mut any_confirm = false;
            for step in &req.steps {
                let (tool, cua_args) =
                    translate_action_to_cua(&step.action, req.pid, req.window_id)?;
                if step.confirm {
                    any_confirm = true;
                }
                translated.push(json!({
                    "tool": tool,
                    "args": cua_args,
                    "confirm": step.confirm,
                }));
            }
            let mut run_args = Map::new();
            if let Some(pid) = req.pid {
                run_args.insert("pid".into(), json!(pid));
            }
            if let Some(wid) = req.window_id {
                run_args.insert("window_id".into(), json!(wid));
            }
            run_args.insert("steps".into(), Value::Array(translated));
            if let Some(obs) = req.observe {
                run_args.insert("observe".into(), obs);
            }
            let raw = unwrap_cua_result(
                run_cua_remote(
                    core,
                    principal,
                    "run_steps",
                    Value::Object(run_args),
                    any_confirm,
                )
                .await?,
            )?;
            Ok(json!({
                "completedSteps": req.steps.len(),
                "results": [{
                    "applied": true,
                    "gateDecision": if any_confirm { "approved" } else { "allowed" },
                    "summary": raw["content"]
                        .as_array()
                        .and_then(|a| a.first())
                        .and_then(|c| c.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or("steps completed"),
                }],
            }))
        }
        "computer_request_input" => {
            let req: ComputerRequestInputArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let _ = req.reason;
            let target = req.target.as_object().ok_or_else(|| {
                ProtocolError::never("invalid_argument", "target must be an object")
            })?;
            let cua_args = match target.get("kind").and_then(Value::as_str) {
                Some("gui") => {
                    let pid = target.get("pid").and_then(Value::as_i64).ok_or_else(|| {
                        ProtocolError::never("invalid_argument", "gui target requires pid")
                    })?;
                    let wid = target
                        .get("windowId")
                        .and_then(Value::as_u64)
                        .ok_or_else(|| {
                            ProtocolError::never("invalid_argument", "gui target requires windowId")
                        })?;
                    let fields = target
                        .get("fields")
                        .and_then(Value::as_array)
                        .ok_or_else(|| {
                            ProtocolError::never("invalid_argument", "gui target requires fields")
                        })?;
                    let mut m = Map::new();
                    m.insert("pid".into(), json!(pid));
                    m.insert("window_id".into(), json!(wid));
                    m.insert("fields".into(), Value::Array(fields.clone()));
                    if let Some(sub) = target.get("submit").and_then(Value::as_str) {
                        m.insert("submit".into(), json!(sub));
                    }
                    Value::Object(m)
                }
                Some("sudo") => {
                    let argv = target
                        .get("argv")
                        .and_then(Value::as_array)
                        .ok_or_else(|| {
                            ProtocolError::never("invalid_argument", "sudo target requires argv")
                        })?;
                    let first = argv.first().and_then(Value::as_str).unwrap_or_default();
                    if !first.starts_with('/') {
                        return Err(ProtocolError::never(
                            "invalid_argument",
                            "sudo argv[0] must be an absolute executable path",
                        ));
                    }
                    json!({ "target": { "kind": "sudo", "argv": argv } })
                }
                other => {
                    return Err(ProtocolError::never(
                        "invalid_argument",
                        format!("unsupported request_input target kind: {other:?}"),
                    ));
                }
            };
            let raw = run_cua_remote(core, principal, "request_input", cua_args, false).await?;
            // Receipt ONLY — never forward any secret values.
            let sc = &raw["structuredContent"];
            let mut receipt = Map::new();
            receipt.insert(
                "filled".into(),
                json!(sc["filled"].as_bool().unwrap_or(false)),
            );
            if let Some(fields) = sc.get("fieldsFilled").or_else(|| sc.get("fields")) {
                if fields.is_array() {
                    receipt.insert("fieldsFilled".into(), fields.clone());
                }
            }
            if let Some(sub) = sc.get("submitted").and_then(Value::as_bool) {
                receipt.insert("submitted".into(), json!(sub));
            }
            if let Some(code) = sc.get("exitCode").and_then(Value::as_i64) {
                receipt.insert("exitCode".into(), json!(code));
            }
            if let Some(reason) = sc.get("reason").and_then(Value::as_str) {
                receipt.insert("reason".into(), json!(reason));
            }
            Ok(Value::Object(receipt))
        }
        other => Err(ProtocolError::never(
            "invalid_argument",
            format!("unknown computer tool: {other}"),
        )),
    }
}

// ─── Standard MCP Elicitation (`elicitation_create`) ────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ElicitationCreateArgs {
    message: String,
    mode: Option<String>,
    requested_schema: Option<Value>,
    url: Option<String>,
    title: Option<String>,
    session_id: Option<String>,
    timeout_ms: Option<u64>,
}

async fn dispatch_elicitation_create(
    core: &Arc<Core>,
    principal: &Principal,
    args: Value,
) -> ProtocolResult {
    use axo_protocol::elicitation::{Asker, RequestElicitation};

    let req: ElicitationCreateArgs = serde_json::from_value(args)
        .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;

    if req.message.trim().is_empty() {
        return Err(ProtocolError::never(
            "invalid_argument",
            "message must not be blank",
        ));
    }
    if let Some(mode) = req.mode.as_deref() {
        match mode {
            "form" => {
                if req.url.is_some() {
                    return Err(ProtocolError::never(
                        "invalid_argument",
                        "mode=\"form\" cannot also specify url",
                    ));
                }
            }
            "url" => {
                if req.url.is_none() {
                    return Err(ProtocolError::never(
                        "invalid_argument",
                        "mode=\"url\" requires an https:// url",
                    ));
                }
                if req.requested_schema.is_some() {
                    return Err(ProtocolError::never(
                        "invalid_argument",
                        "mode=\"url\" cannot also specify requestedSchema",
                    ));
                }
            }
            other => {
                return Err(ProtocolError::never(
                    "invalid_argument",
                    format!("unsupported elicitation mode: {other} (expected \"form\" or \"url\")"),
                ));
            }
        }
    }

    let session_id = match req.session_id.as_deref() {
        Some(raw) => {
            let sid = SessionId::parse(raw).ok_or_else(|| {
                ProtocolError::never("invalid_argument", format!("invalid sessionId: {raw}"))
            })?;
            check_session_access(core, principal, sid, false).await?;
            sid
        }
        None => pick_computer_session(core, principal)?,
    };

    let request = RequestElicitation {
        session_id,
        timeout_ms: req.timeout_ms,
        title: req.title,
        message: req.message,
        asked_by: Asker::Agent,
        requested_schema: req.requested_schema,
        url: req.url,
    };

    let outcome = core
        .questions
        .request(core.as_ref(), request)
        .await
        .map_err(|err| ProtocolError::never("invalid_argument", err.message))?;

    serde_json::to_value(outcome)
        .map_err(|e| ProtocolError::never("internal", e.to_string()))
}

// ─── Managed Agents v2 extensions (`agents_update`, `agents_wake`, `agents_models`, `agents_configure`) ───

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentsUpdateArgs {
    agent_id: String,
    name: Option<String>,
    emoji: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentsWakeArgs {
    agent_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentsModelsArgs {
    agent_id: Option<String>,
    harness: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentsConfigureArgs {
    agent_id: String,
    provider: Option<String>,
    model_id: Option<String>,
    thinking_level: Option<String>,
}

fn parse_thinking_level(raw: &str) -> Result<axo_protocol::ThinkingLevel, ProtocolError> {
    use axo_protocol::ThinkingLevel;
    match raw {
        "off" => Ok(ThinkingLevel::Off),
        "minimal" => Ok(ThinkingLevel::Minimal),
        "low" => Ok(ThinkingLevel::Low),
        "medium" => Ok(ThinkingLevel::Medium),
        "high" => Ok(ThinkingLevel::High),
        "xhigh" => Ok(ThinkingLevel::Xhigh),
        "max" => Ok(ThinkingLevel::Max),
        other => Err(ProtocolError::never(
            "invalid_argument",
            format!("unknown thinkingLevel: {other} (expected off|minimal|low|medium|high|xhigh|max)"),
        )),
    }
}

async fn dispatch_agent_ext(
    core: &Arc<Core>,
    principal: &Principal,
    name: &str,
    args: Value,
) -> ProtocolResult {
    match name {
        "agents_update" => {
            let req: AgentsUpdateArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            if req.name.is_none() && req.emoji.is_none() {
                return Err(ProtocolError::never(
                    "invalid_argument",
                    "agents_update requires at least one of name or emoji",
                ));
            }
            let sid = SessionId::parse(&req.agent_id).ok_or_else(|| {
                ProtocolError::never("unknownAgent", "No such agent.")
            })?;
            check_session_access(core, principal, sid, true)
                .await
                .map_err(|_| ProtocolError::never("unknownAgent", "No such agent."))?;
            let record = ops::describe(core, sid, req.name, req.emoji)
                .await
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::InvalidInput => {
                        ProtocolError::never("invalid_argument", e.to_string())
                    }
                    std::io::ErrorKind::NotFound => {
                        ProtocolError::never("unknownAgent", "No such agent.")
                    }
                    _ => ProtocolError::never("internal", e.to_string()),
                })?;
            let (agent, _) = crate::agents::service::session_record_to_agent(&record);
            Ok(json!({ "agent": agent }))
        }
        "agents_wake" => {
            let req: AgentsWakeArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let sid = SessionId::parse(&req.agent_id).ok_or_else(|| {
                ProtocolError::never("unknownAgent", "No such agent.")
            })?;
            check_session_access(core, principal, sid, true)
                .await
                .map_err(|_| ProtocolError::never("unknownAgent", "No such agent."))?;
            let wake_requested = ops::wake(core, sid, None).await.map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    ProtocolError::never("unknownAgent", "No such agent.")
                } else {
                    ProtocolError::never("agentUnavailable", e.to_string())
                }
            })?;
            let record = core.catalog.record(sid).ok_or_else(|| {
                ProtocolError::never("unknownAgent", "No such agent.")
            })?;
            let (agent, _) = crate::agents::service::session_record_to_agent(&record);
            Ok(json!({
                "agent": agent,
                "wakeRequested": wake_requested,
            }))
        }
        "agents_models" => {
            let req: AgentsModelsArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            if let Some(agent_id) = req.agent_id.as_deref() {
                let sid = SessionId::parse(agent_id).ok_or_else(|| {
                    ProtocolError::never("unknownAgent", "No such agent.")
                })?;
                check_session_access(core, principal, sid, false)
                    .await
                    .map_err(|_| ProtocolError::never("unknownAgent", "No such agent."))?;
                let record = core.catalog.record(sid).ok_or_else(|| {
                    ProtocolError::never("unknownAgent", "No such agent.")
                })?;
                let current = record.pi.as_ref().map(|pi| {
                    let mut m = Map::new();
                    if let Some(model) = &pi.model {
                        m.insert("provider".into(), json!(model.provider));
                        m.insert("modelId".into(), json!(model.id));
                    }
                    m.insert("thinkingLevel".into(), json!(pi.thinking_level.as_str()));
                    Value::Object(m)
                });
                let models = match ops::pi_models(core, sid).await {
                    Ok(live) if !live.is_empty() => live,
                    _ => axo_agent::catalog::models(&core.home, record.agent)
                        .await
                        .unwrap_or_default(),
                };
                let mut out = Map::new();
                out.insert("harness".into(), json!(record.agent.as_str()));
                if let Some(cur) = current {
                    out.insert("current".into(), cur);
                }
                out.insert("models".into(), json!(models));
                return Ok(Value::Object(out));
            }
            let harness_raw = req.harness.as_deref().unwrap_or("pi");
            let kind: axo_agent::AgentKind = harness_raw.parse().map_err(|_| {
                ProtocolError::never(
                    "invalid_argument",
                    format!("unsupported harness: {harness_raw}"),
                )
            })?;
            let models = axo_agent::catalog::models(&core.home, kind)
                .await
                .map_err(|_| {
                    ProtocolError::never(
                        "agentUnavailable",
                        format!("could not read model catalog for {harness_raw}"),
                    )
                })?;
            Ok(json!({
                "harness": kind.as_str(),
                "models": models,
            }))
        }
        "agents_configure" => {
            let req: AgentsConfigureArgs = serde_json::from_value(args)
                .map_err(|e| ProtocolError::never("invalid_argument", e.to_string()))?;
            let model_pair = match (req.provider.clone(), req.model_id.clone()) {
                (Some(p), Some(m)) => Some((p, m)),
                (None, None) => None,
                _ => {
                    return Err(ProtocolError::never(
                        "invalid_argument",
                        "agents_configure requires both provider and modelId when changing model",
                    ));
                }
            };
            let thinking = req
                .thinking_level
                .as_deref()
                .map(parse_thinking_level)
                .transpose()?;
            if model_pair.is_none() && thinking.is_none() {
                return Err(ProtocolError::never(
                    "invalid_argument",
                    "agents_configure requires model (provider + modelId) or thinkingLevel",
                ));
            }
            let sid = SessionId::parse(&req.agent_id).ok_or_else(|| {
                ProtocolError::never("unknownAgent", "No such agent.")
            })?;
            check_session_access(core, principal, sid, true)
                .await
                .map_err(|_| ProtocolError::never("unknownAgent", "No such agent."))?;
            ops::set_model(core, sid, model_pair.clone(), thinking)
                .await
                .map_err(|e| ProtocolError::never("agentUnavailable", e.to_string()))?;
            let record = core.catalog.record(sid).ok_or_else(|| {
                ProtocolError::never("unknownAgent", "No such agent.")
            })?;
            let (agent, _) = crate::agents::service::session_record_to_agent(&record);
            let mut applied = Map::new();
            if let Some((p, m)) = model_pair {
                applied.insert("provider".into(), json!(p));
                applied.insert("modelId".into(), json!(m));
            }
            if let Some(level) = thinking {
                applied.insert("thinkingLevel".into(), json!(level.as_str()));
            }
            Ok(json!({
                "agent": agent,
                "applied": Value::Object(applied),
            }))
        }
        other => Err(ProtocolError::never(
            "invalid_argument",
            format!("unknown agent extension tool: {other}"),
        )),
    }
}
