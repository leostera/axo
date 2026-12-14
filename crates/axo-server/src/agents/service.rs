//! Service operations for `dev.leostera.mcp/managed-agents` (RFD0101):
//! `agents_list`, `agents_get`, `agents_create`, `agents_prompt`, `agents_submission`,
//! `agents_history`, `agents_cancel`, and `agents_delete`.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axo_agent::AgentKind;
use axo_managed_agents::{
    Agent, AgentName, AgentStatus, DeleteMode, Delivery, ErrorCode, Fingerprint, HistoryCursor,
    HistoryDirection, IdempotencyKey, IdempotencyResolution, ListCursor, ManagedError, ManagedId,
    Principal, Submission, SubmissionState, check_visible, limits, resolve_idempotency,
};
use axo_protocol::commands::{CommandId, StopTarget};
use axo_protocol::rpc::{ArchivedSessionRecord, PromptDelivery, PromptText, SessionName};
use axo_protocol::{Availability, PaneRole, SessionId, SessionRecord, SessionStatus, new_uuid_v4};
use axo_store::{NewSubmission, SubmissionRow};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::agents::history;
use crate::agents::tracker::{ReconcileReason, reconcile_session};
use crate::core::Core;
use crate::ops;
use crate::session::prompts::{self, Origin, PromptError, QUEUED_PROMPT_WAIT};
use crate::sessions;

/// Maximum child agents a single Session principal may own at once (§10.2 / §10.3).
const MAX_CHILDREN_PER_SESSION: usize = 16;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListParams {
    pub(crate) status: Option<Vec<AgentStatus>>,
    pub(crate) limit: Option<usize>,
    pub(crate) cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GetParams {
    pub(crate) agent_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateParams {
    pub(crate) idempotency_key: String,
    pub(crate) harness: String,
    pub(crate) name: Option<String>,
    pub(crate) emoji: Option<String>,
    pub(crate) session_id: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) instructions: Option<String>,
    pub(crate) workspace: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PromptParams {
    pub(crate) agent_id: String,
    pub(crate) request_id: String,
    pub(crate) text: String,
    pub(crate) delivery: Option<Delivery>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SubmissionParams {
    pub(crate) agent_id: String,
    pub(crate) submission_id: String,
    pub(crate) wait_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryParams {
    pub(crate) agent_id: String,
    pub(crate) from: Option<HistoryDirection>,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<usize>,
    pub(crate) format: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CancelParams {
    pub(crate) agent_id: String,
    pub(crate) submission_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteParams {
    pub(crate) agent_id: String,
    pub(crate) mode: DeleteMode,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskParams {
    pub(crate) task_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskListParams {
    pub(crate) limit: Option<usize>,
}

/// Formats a Unix epoch timestamp in seconds as RFC 3339 UTC (`YYYY-MM-DDTHH:MM:SSZ`).
pub(crate) fn format_rfc3339(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rest = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = rest / 3600;
    let minute = (rest % 3600) / 60;
    let second = rest % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Howard Hinnant's civil-from-days algorithm.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

fn harness_id(agent: axo_protocol::agent::AgentKind) -> ManagedId {
    let raw = match agent {
        axo_protocol::agent::AgentKind::Pi => "pi",
        axo_protocol::agent::AgentKind::Codex => "codex",
        axo_protocol::agent::AgentKind::OpenCode => "opencode",
        axo_protocol::agent::AgentKind::ClaudeCode => "claude-code",
    };
    ManagedId::parse(raw).expect("static harness id is valid")
}

fn open_session_status(record: &SessionRecord) -> AgentStatus {
    match record.status {
        SessionStatus::Starting => AgentStatus::Starting,
        SessionStatus::Ready => AgentStatus::Idle,
        SessionStatus::Working => AgentStatus::Working,
        SessionStatus::NeedsAttention => AgentStatus::InputRequired,
        SessionStatus::Unavailable => {
            // A dormant Pi wakes automatically when prompted, so report it as idle.
            let is_dormant = record
                .shells
                .iter()
                .find(|s| s.role == PaneRole::Pi)
                .is_some_and(|s| matches!(s.availability, Availability::Dormant));
            if is_dormant {
                AgentStatus::Idle
            } else {
                AgentStatus::Unavailable
            }
        }
    }
}

fn clamp_agent_name(raw: &str, fallback_id: &str) -> AgentName {
    let trimmed: String = raw.chars().take(limits::NAME_MAX_LEN).collect();
    AgentName::parse(trimmed)
        .or_else(|_| AgentName::parse(fallback_id.chars().take(limits::NAME_MAX_LEN).collect::<String>()))
        .expect("fallback agent id is a valid name")
}

pub(crate) fn session_record_to_agent(record: &SessionRecord) -> (Agent, i64) {
    let id_str = record.id.to_string();
    let display = record.manual_name.as_deref().unwrap_or(&record.name);
    let sort_ts = record.last_message_at.unwrap_or(record.created_at);
    let model = record
        .pi
        .as_ref()
        .and_then(|pi| pi.model.as_ref())
        .map(|m| format!("{}/{}", m.provider, m.id));
    let id = ManagedId::parse(id_str.clone()).expect("UUID is valid ManagedId");
    let agent = Agent {
        id: id.clone(),
        session_id: Some(id),
        name: clamp_agent_name(display, &id_str),
        emoji: record.emoji.clone(),
        harness: harness_id(record.agent),
        model,
        status: open_session_status(record),
        workspace: Some(record.folder.display().to_string()),
        created_at: format_rfc3339(record.created_at),
        updated_at: format_rfc3339(sort_ts),
        last_activity_at: record.last_message_at.map(format_rfc3339),
        meta: None,
    };
    (agent, sort_ts)
}

fn archived_record_to_agent(record: &ArchivedSessionRecord) -> (Agent, i64) {
    let id_str = record.id.to_string();
    let display = record.name.as_str();
    let sort_ts = record
        .last_message_at
        .or(record.archived_at)
        .unwrap_or(0);
    let id = ManagedId::parse(id_str.clone()).expect("UUID is valid ManagedId");
    let agent = Agent {
        id: id.clone(),
        session_id: Some(id),
        name: clamp_agent_name(display, &id_str),
        emoji: None,
        harness: ManagedId::parse("pi").expect("static harness id"),
        model: None,
        status: AgentStatus::Archived,
        workspace: Some(record.folder.display().to_string()),
        created_at: format_rfc3339(sort_ts),
        updated_at: format_rfc3339(record.archived_at.unwrap_or(sort_ts)),
        last_activity_at: record.last_message_at.map(format_rfc3339),
        meta: None,
    };
    (agent, sort_ts)
}

fn submission_row_to_wire(row: &SubmissionRow) -> Submission {
    Submission {
        id: row.id.clone(),
        agent_id: ManagedId::parse(row.session_id.to_string()).expect("UUID is valid ManagedId"),
        request_id: row.request_id.clone(),
        delivery: row.delivery,
        state: row.state,
        created_at: format_rfc3339(row.created_at),
        updated_at: format_rfc3339(row.updated_at),
        reply: row.reply.clone(),
        error: row.error.clone(),
        meta: None,
    }
}

fn to_prompt_delivery(delivery: Delivery) -> PromptDelivery {
    match delivery {
        Delivery::FollowUp => PromptDelivery::FollowUp,
        Delivery::Steer => PromptDelivery::Steer,
        Delivery::Turn => PromptDelivery::Turn,
        Delivery::Interrupt => PromptDelivery::Interrupt,
    }
}

/// Whether `kind`'s adapter genuinely supports `delivery` (RFD0072 / RFD0101 Phase 6).
pub(crate) fn supports_delivery(kind: AgentKind, delivery: Delivery) -> bool {
    let caps = kind.capabilities().deliveries;
    match delivery {
        Delivery::Turn => true,
        Delivery::FollowUp => caps.follow_up,
        Delivery::Steer => caps.steer,
        Delivery::Interrupt => caps.interrupt,
    }
}

pub(crate) async fn list(
    core: &Arc<Core>,
    principal: &Principal,
    params: ListParams,
) -> Result<Value, ManagedError> {
    let limit = params.limit.unwrap_or(limits::LIST_LIMIT_DEFAULT);
    if !(1..=limits::LIST_LIMIT_MAX).contains(&limit) {
        return Err(
            ManagedError::new(ErrorCode::LimitExceeded, "limit must be between 1 and 100")
                .with_limit("listLimit"),
        );
    }
    let cursor = params
        .cursor
        .as_deref()
        .map(ListCursor::decode)
        .transpose()
        .map_err(|e| ManagedError::new(ErrorCode::Unsupported, e.0))?;

    let want_archived = params
        .status
        .as_ref()
        .is_some_and(|statuses| statuses.contains(&AgentStatus::Archived));

    let owned_filter: Option<HashSet<SessionId>> = if principal.can_see(None) {
        None
    } else {
        let principal = principal.clone();
        let ids = core
            .store
            .call(move |db| axo_store::list_session_ids_owned_by(db, &principal))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
        Some(ids.into_iter().collect())
    };

    let status_matches = |status: AgentStatus| -> bool {
        match &params.status {
            Some(statuses) => statuses.contains(&status),
            None => status != AgentStatus::Archived,
        }
    };

    enum ListSource {
        Open(usize),
        Archived(usize),
    }

    let open_records = core.catalog.records();
    let archived_records = if want_archived {
        core.store
            .call(|db| axo_store::read_archived_sessions(db))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?
    } else {
        Vec::new()
    };

    // Filter by ownership, status, and keyset cursor BEFORE materializing full `Agent` structs
    // so listing a single page stays O(N) scan + O(limit) allocation even with 10k+ sessions.
    let mut candidates: Vec<(i64, String, ListSource)> = Vec::new();
    for (idx, record) in open_records.iter().enumerate() {
        if owned_filter
            .as_ref()
            .is_some_and(|owned| !owned.contains(&record.id))
        {
            continue;
        }
        if !status_matches(open_session_status(record)) {
            continue;
        }
        let sort_ts = record.last_message_at.unwrap_or(record.created_at);
        let id_str = record.id.to_string();
        if let Some(c) = &cursor {
            if (sort_ts, id_str.as_str()) >= (c.sort_ts_ms, c.agent_id.as_str()) {
                continue;
            }
        }
        candidates.push((sort_ts, id_str, ListSource::Open(idx)));
    }
    for (idx, record) in archived_records.iter().enumerate() {
        if owned_filter
            .as_ref()
            .is_some_and(|owned| !owned.contains(&record.id))
        {
            continue;
        }
        if !status_matches(AgentStatus::Archived) {
            continue;
        }
        let sort_ts = record.last_message_at.or(record.archived_at).unwrap_or(0);
        let id_str = record.id.to_string();
        if let Some(c) = &cursor {
            if (sort_ts, id_str.as_str()) >= (c.sort_ts_ms, c.agent_id.as_str()) {
                continue;
            }
        }
        candidates.push((sort_ts, id_str, ListSource::Archived(idx)));
    }

    let cmp_desc = |a: &(i64, String, ListSource), b: &(i64, String, ListSource)| {
        b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1))
    };

    // Most recently active first; tie-break by id descending for stable cursors.
    // Partial selection keeps work O(N + limit log limit) even at 10k+ active sessions.
    let has_more = candidates.len() > limit;
    if has_more {
        candidates.select_nth_unstable_by(limit, cmp_desc);
        candidates.truncate(limit);
    }
    candidates.sort_by(cmp_desc);

    let mut agents: Vec<Agent> = Vec::with_capacity(candidates.len());
    let mut last_key: Option<(i64, ManagedId)> = None;
    for (sort_ts, _, source) in candidates {
        let (agent, _) = match source {
            ListSource::Open(idx) => session_record_to_agent(&open_records[idx]),
            ListSource::Archived(idx) => archived_record_to_agent(&archived_records[idx]),
        };
        last_key = Some((sort_ts, agent.id.clone()));
        agents.push(agent);
    }

    let next_cursor = if has_more {
        last_key.map(|(sort_ts_ms, agent_id)| {
            ListCursor {
                sort_ts_ms,
                agent_id,
            }
            .encode()
        })
    } else {
        None
    };

    let mut out = json!({ "agents": agents });
    if let Some(next_cursor) = next_cursor {
        out["nextCursor"] = json!(next_cursor);
    }
    Ok(out)
}

pub(crate) async fn get(
    core: &Arc<Core>,
    principal: &Principal,
    params: GetParams,
) -> Result<Value, ManagedError> {
    let Some(session_id) = SessionId::parse(&params.agent_id) else {
        return Err(ManagedError::new(ErrorCode::UnknownAgent, "No such agent."));
    };
    let agent = find_visible_agent(core, principal, session_id).await?;
    Ok(json!({ "agent": agent }))
}

/// Enforces §10.1 visibility before loading an agent; unseen agents always return `unknownAgent`.
async fn ensure_visible(
    core: &Arc<Core>,
    principal: &Principal,
    session_id: SessionId,
) -> Result<(), ManagedError> {
    if principal.can_see(None) {
        return Ok(());
    }
    let owner = core
        .store
        .call(move |db| axo_store::find_agent_owner_by_session(db, session_id))
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
    check_visible(principal, owner.as_ref().map(|o| &o.principal))
}

async fn find_visible_agent(
    core: &Arc<Core>,
    principal: &Principal,
    session_id: SessionId,
) -> Result<Agent, ManagedError> {
    ensure_visible(core, principal, session_id).await?;
    find_agent(core, session_id).await
}

async fn find_agent(core: &Arc<Core>, session_id: SessionId) -> Result<Agent, ManagedError> {
    if let Some(record) = core.catalog.record(session_id) {
        return Ok(session_record_to_agent(&record).0);
    }
    let archived = core
        .store
        .call(|db| axo_store::read_archived_sessions(db))
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
    archived
        .iter()
        .find(|r| r.id == session_id)
        .map(|r| archived_record_to_agent(r).0)
        .ok_or_else(|| ManagedError::new(ErrorCode::UnknownAgent, "No such agent."))
}

pub(crate) async fn create(
    core: &Arc<Core>,
    principal: &Principal,
    params: CreateParams,
) -> Result<Value, ManagedError> {
    let idem_key = IdempotencyKey::parse(params.idempotency_key)
        .map_err(|e| ManagedError::new(ErrorCode::Unsupported, e.0))?;

    // Phase 6: Accept every harness Axo's agent crate implements (pi, codex, opencode, claude-code).
    let agent_kind: AgentKind = params.harness.parse().map_err(|_| {
        ManagedError::new(
            ErrorCode::Unsupported,
            format!("unsupported harness: {}", params.harness),
        )
    })?;
    if params.model.is_some() {
        return Err(ManagedError::new(
            ErrorCode::Unsupported,
            "selecting a model at creation is not supported by this server yet",
        ));
    }
    if params.instructions.is_some() {
        return Err(ManagedError::new(
            ErrorCode::Unsupported,
            "custom instructions are not supported by this harness",
        ));
    }
    let session_name = match &params.name {
        Some(raw) => {
            let parsed = SessionName::parse(raw.clone())
                .map_err(|e| ManagedError::new(ErrorCode::Unsupported, e.to_string()))?;
            Some(parsed)
        }
        None => None,
    };

    // §10.2: Child agent attenuation when a Session creates another agent.
    let parent_workspace: Option<PathBuf> = match principal {
        Principal::Session {
            session_id: parent_id,
        } => {
            let parent_sid = SessionId::parse(parent_id).ok_or_else(|| {
                ManagedError::new(ErrorCode::Forbidden, "calling Session ID is invalid")
            })?;
            let parent_record = core.catalog.record(parent_sid).ok_or_else(|| {
                ManagedError::new(ErrorCode::Forbidden, "calling Session is not open")
            })?;
            Some(
                parent_record
                    .folder
                    .canonicalize()
                    .unwrap_or(parent_record.folder),
            )
        }
        _ => None,
    };

    let folder = match &params.workspace {
        Some(raw) => {
            let path = PathBuf::from(raw);
            if !path.is_absolute() {
                return Err(ManagedError::new(
                    ErrorCode::Unsupported,
                    "workspace must be an absolute path",
                ));
            }
            let normalized = path
                .canonicalize()
                .unwrap_or_else(|_| normalize_lexical(&path));
            if let Some(parent_ws) = &parent_workspace
                && !normalized.starts_with(parent_ws)
            {
                return Err(ManagedError::new(
                    ErrorCode::Forbidden,
                    "child agent workspace must be within its creator's workspace",
                ));
            }
            let canonical = path.canonicalize().map_err(|_| {
                ManagedError::new(ErrorCode::Unsupported, "workspace directory does not exist")
            })?;
            if !canonical.is_dir() {
                return Err(ManagedError::new(
                    ErrorCode::Unsupported,
                    "workspace must be a directory",
                ));
            }
            if let Some(parent_ws) = &parent_workspace
                && !canonical.starts_with(parent_ws)
            {
                return Err(ManagedError::new(
                    ErrorCode::Forbidden,
                    "child agent workspace must be within its creator's workspace",
                ));
            }
            canonical
        }
        None => parent_workspace.unwrap_or_else(|| core.home.clone()),
    };

    let fingerprint = Fingerprint::for_create(
        &params.harness,
        params.name.as_deref(),
        params.model.as_deref(),
        params.instructions.as_deref(),
        params.workspace.as_deref(),
    );

    // §7.1: Check existing (principal, idempotencyKey) before creating anything.
    let existing = {
        let principal = principal.clone();
        let key = idem_key.clone();
        core.store
            .call(move |db| axo_store::find_agent_owner_by_idempotency_key(db, &principal, &key))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?
    };
    if let Some(owner_row) = existing {
        let Some(existing_fp) = &owner_row.fingerprint else {
            return Err(ManagedError::new(
                ErrorCode::Internal,
                "stored agent owner row missing fingerprint",
            ));
        };
        return match resolve_idempotency(existing_fp, &fingerprint) {
            IdempotencyResolution::Replay => {
                let agent = find_agent(core, owner_row.session_id).await?;
                Ok(json!({ "agent": agent, "created": false }))
            }
            IdempotencyResolution::Conflict => Err(ManagedError::new(
                ErrorCode::IdempotencyConflict,
                "idempotencyKey was already used for a different request",
            )),
        };
    }

    // §10.2 / §10.3: Bound how many open child agents a Session principal may create.
    if matches!(principal, Principal::Session { .. }) {
        let p = principal.clone();
        let owned = core
            .store
            .call(move |db| axo_store::list_session_ids_owned_by(db, &p))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
        let live_children = owned
            .into_iter()
            .filter(|id| core.catalog.record(*id).is_some())
            .count();
        if live_children >= MAX_CHILDREN_PER_SESSION {
            return Err(ManagedError::new(
                ErrorCode::LimitExceeded,
                format!("session may own at most {MAX_CHILDREN_PER_SESSION} active child agents"),
            )
            .with_limit("agents"));
        }
    }

    let record = if let Some(raw_sid) = params.session_id.as_deref() {
        let target_sid = SessionId::parse(raw_sid).ok_or_else(|| {
            ManagedError::new(ErrorCode::Unsupported, format!("invalid sessionId: {raw_sid}"))
        })?;
        // Verify visibility before attaching compute to an existing durable session log.
        let owner = core
            .store
            .read(move |db| axo_store::find_agent_owner_by_session(db, target_sid))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?
            .map(|row| row.principal);
        check_visible(principal, owner.as_ref())?;
        sessions::attach_compute(
            core,
            target_sid,
            agent_kind,
            session_name.as_ref().map(|n| n.as_str().to_owned()),
        )
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => {
                ManagedError::new(ErrorCode::UnknownAgent, format!("unknown sessionId: {raw_sid}"))
            }
            _ => ManagedError::new(ErrorCode::Internal, e.to_string()),
        })?
    } else {
        sessions::create_in(
            core,
            folder,
            sessions::Transcript::New,
            session_name,
            agent_kind,
        )
        .await
        .map_err(|e| {
            let missing_harness = e.kind() == std::io::ErrorKind::NotFound
                || e.get_ref()
                    .and_then(|inner| inner.downcast_ref::<axo_agent::discovery::DiscoveryError>())
                    .is_some()
                || e.to_string().contains("is not installed");
            let code = if missing_harness {
                ErrorCode::AgentUnavailable
            } else {
                ErrorCode::Internal
            };
            ManagedError::new(code, e.to_string())
        })?
    };

    let record = if let Some(emoji) = params.emoji.clone() {
        ops::describe(core, record.id, None, Some(emoji))
            .await
            .unwrap_or(record)
    } else {
        record
    };

    let owner_result = {
        let principal = principal.clone();
        let key = idem_key.clone();
        let fp = fingerprint.clone();
        let session_id = record.id;
        core.store
            .call(move |db| axo_store::record_agent_owner(db, session_id, &principal, Some((&key, &fp))))
            .await
    };
    if let Err(err) = owner_result {
        log::warn!(
            "event=managed_agents.record_owner_failed session_id={} reason={err}",
            record.id
        );
        return Err(ManagedError::new(ErrorCode::Internal, err.to_string()));
    }

    let (agent, _) = session_record_to_agent(&record);
    Ok(json!({ "agent": agent, "created": true }))
}

pub(crate) async fn prompt(
    core: &Arc<Core>,
    principal: &Principal,
    params: PromptParams,
) -> Result<Value, ManagedError> {
    let Some(session_id) = SessionId::parse(&params.agent_id) else {
        return Err(ManagedError::new(ErrorCode::UnknownAgent, "No such agent."));
    };
    let request_id = IdempotencyKey::parse(params.request_id)
        .map_err(|e| ManagedError::new(ErrorCode::Unsupported, e.0))?;
    if params.text.is_empty() || params.text.len() > limits::TEXT_MAX_LEN {
        return Err(
            ManagedError::new(ErrorCode::LimitExceeded, "text must be 1 to 100,000 characters")
                .with_limit("promptText"),
        );
    }
    let delivery = params.delivery.unwrap_or(Delivery::FollowUp);
    let fingerprint = Fingerprint::for_prompt(&params.text, delivery);

    // §10.1: Enforce agent visibility BEFORE checking ledger or status so unseen agents always
    // return `unknownAgent`.
    let agent = find_visible_agent(core, principal, session_id).await?;

    // §7.2: Check idempotency ledger first.
    if let Some(existing) = lookup_submission(core, principal, session_id, &request_id).await? {
        return match resolve_idempotency(&existing.fingerprint, &fingerprint) {
            IdempotencyResolution::Replay => {
                reconcile_session(core, session_id, ReconcileReason::Progress).await;
                let refreshed = lookup_submission(core, principal, session_id, &request_id)
                    .await?
                    .unwrap_or(existing);
                Ok(json!({
                    "submission": submission_row_to_wire(&refreshed),
                    "duplicate": true,
                }))
            }
            IdempotencyResolution::Conflict => Err(ManagedError::new(
                ErrorCode::IdempotencyConflict,
                "requestId was already used with different text or delivery",
            )),
        };
    }

    // Check per-harness delivery support BEFORE recording anything (§5.4 / Phase 6).
    if let Some(record) = core.catalog.record(session_id)
        && !supports_delivery(record.agent, delivery)
    {
        return Err(ManagedError::new(
            ErrorCode::Unsupported,
            format!(
                "harness '{}' does not support delivery '{}'",
                record.agent.as_str(),
                match delivery {
                    Delivery::FollowUp => "followUp",
                    Delivery::Steer => "steer",
                    Delivery::Turn => "turn",
                    Delivery::Interrupt => "interrupt",
                }
            ),
        ));
    }

    // Check agent status BEFORE recording anything (§5.4: refused never recorded).
    match agent.status {
        AgentStatus::Archived => {
            return Err(ManagedError::new(ErrorCode::Archived, "Agent is archived."));
        }
        AgentStatus::Unavailable => {
            return Err(ManagedError::new(
                ErrorCode::AgentUnavailable,
                "Agent is currently unavailable.",
            ));
        }
        AgentStatus::Working | AgentStatus::InputRequired => {
            if delivery == Delivery::Turn {
                return Err(ManagedError::new(
                    ErrorCode::Busy,
                    "Agent is already running a turn.",
                ));
            }
        }
        AgentStatus::Starting | AgentStatus::Idle => {}
    }

    let open_count = core
        .store
        .call(move |db| axo_store::list_open_submissions_for_session(db, session_id))
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?
        .into_iter()
        .filter(|s| s.state == SubmissionState::Queued)
        .count();
    if delivery == Delivery::FollowUp && open_count >= limits::MAX_QUEUE_CAPACITY {
        return Err(ManagedError::new(
            ErrorCode::Busy,
            "Agent queue is full.",
        ));
    }

    let prompt_text = PromptText::parse(params.text)
        .map_err(|e| ManagedError::new(ErrorCode::Unsupported, e.to_string()))?;

    let sub_uuid = new_uuid_v4().map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
    let sub_id = ManagedId::parse(format!("sub_{sub_uuid}"))
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.0))?;
    let command_id = CommandId::try_from(
        new_uuid_v4().map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?,
    )
    .map_err(|e| ManagedError::new(ErrorCode::Internal, e))?;

    let initial_state = if delivery == Delivery::Turn {
        SubmissionState::Running
    } else {
        SubmissionState::Queued
    };

    // §7.2: Record durably in SQLite BEFORE dispatching to Pi.
    let insert_result = {
        let sub_id = sub_id.clone();
        let principal = principal.clone();
        let request_id = request_id.clone();
        let fingerprint = fingerprint.clone();
        let command_id = command_id.clone();
        core.store
            .call(move |db| {
                axo_store::insert_submission(
                    db,
                    NewSubmission {
                        id: &sub_id,
                        session_id,
                        principal: &principal,
                        request_id: &request_id,
                        fingerprint: &fingerprint,
                        delivery,
                        command_id: &command_id,
                        initial_state,
                    },
                )
            })
            .await
    };
    let row = match insert_result {
        Ok(row) => row,
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            // Concurrent resend won the race: resolve cleanly from the ledger.
            let existing = lookup_submission(core, principal, session_id, &request_id)
                .await?
                .ok_or_else(|| ManagedError::new(ErrorCode::Internal, "ledger race vanished"))?;
            return match resolve_idempotency(&existing.fingerprint, &fingerprint) {
                IdempotencyResolution::Replay => Ok(json!({
                    "submission": submission_row_to_wire(&existing),
                    "duplicate": true,
                })),
                IdempotencyResolution::Conflict => Err(ManagedError::new(
                    ErrorCode::IdempotencyConflict,
                    "requestId was already used with different text or delivery",
                )),
            };
        }
        Err(err) => return Err(ManagedError::new(ErrorCode::Internal, err.to_string())),
    };

    // Dispatch to Pi via the existing prompt path with our ledger's CommandId.
    let outgoing = prompts::Outgoing {
        session_id,
        text: prompt_text,
        delivery: to_prompt_delivery(delivery),
        origin: Origin::from_principal(principal),
    };
    let dispatched = sessions::prompt(
        core,
        outgoing,
        Some(command_id),
        Vec::new(),
        QUEUED_PROMPT_WAIT,
    )
    .await;

    if let Err(err) = dispatched {
        if err.not_taken() {
            // §5.4: Refused submission is NEVER left recorded in the ledger.
            let id_to_delete = row.id.clone();
            let _ = core
                .store
                .call(move |db| axo_store::delete_submission(db, &id_to_delete))
                .await;
        }
        return Err(map_prompt_error(err));
    }

    // §6: An accepted `interrupt` cancels any submission currently running on this agent.
    if delivery == Delivery::Interrupt {
        let new_id = row.id.clone();
        let open = core
            .store
            .call(move |db| axo_store::list_open_submissions_for_session(db, session_id))
            .await
            .unwrap_or_default();
        let mut cancelled_any = false;
        for other in open {
            if other.id != new_id && other.state == SubmissionState::Running {
                let id = other.id.clone();
                if let Ok(true) = core
                    .store
                    .call(move |db| {
                        axo_store::transition_submission(
                            db,
                            &id,
                            SubmissionState::Cancelled,
                            None,
                            None,
                        )
                    })
                    .await
                {
                    cancelled_any = true;
                }
            }
        }
        if cancelled_any {
            core.submissions.notify();
        }
    }

    // Reconcile immediately in case Pi already wrote its `axo.command` receipt synchronously.
    reconcile_session(core, session_id, ReconcileReason::Progress).await;
    let latest = {
        let id = row.id.clone();
        core.store
            .call(move |db| axo_store::get_submission(db, session_id, &id))
            .await
            .ok()
            .flatten()
            .unwrap_or(row)
    };
    Ok(json!({ "submission": submission_row_to_wire(&latest) }))
}

pub(crate) async fn submission(
    core: &Arc<Core>,
    principal: &Principal,
    params: SubmissionParams,
) -> Result<Value, ManagedError> {
    let Some(session_id) = SessionId::parse(&params.agent_id) else {
        return Err(ManagedError::new(ErrorCode::UnknownAgent, "No such agent."));
    };
    let sub_id = ManagedId::parse(params.submission_id)
        .map_err(|_| ManagedError::new(ErrorCode::UnknownSubmission, "No such submission."))?;
    let wait_ms = params.wait_ms.unwrap_or(0);
    if wait_ms > limits::MAX_WAIT_MS {
        return Err(
            ManagedError::new(ErrorCode::LimitExceeded, "waitMs must be at most 30,000")
                .with_limit("waitMs"),
        );
    }

    // Verify agent exists and is visible first (§5.5 / §10.1).
    let _ = find_visible_agent(core, principal, session_id).await?;

    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    loop {
        // Register waiter BEFORE checking state so no wakeup between check and await is missed.
        let notified = core.submissions.notified();
        reconcile_session(core, session_id, ReconcileReason::Progress).await;
        let id_clone = sub_id.clone();
        let row = core
            .store
            .call(move |db| axo_store::get_submission(db, session_id, &id_clone))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?
            .ok_or_else(|| {
                ManagedError::new(ErrorCode::UnknownSubmission, "No such submission.")
            })?;

        if row.state.is_terminal() || Instant::now() >= deadline {
            return Ok(json!({ "submission": submission_row_to_wire(&row) }));
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        // Wake immediately on tracker event, or re-check transcript periodically in case a Pi
        // wrote to disk without emitting a separate event.
        let step = remaining.min(Duration::from_millis(100));
        let _ = tokio::time::timeout(step, notified).await;
    }
}

pub(crate) async fn history(
    core: &Arc<Core>,
    principal: &Principal,
    params: HistoryParams,
) -> Result<Value, ManagedError> {
    let Some(session_id) = SessionId::parse(&params.agent_id) else {
        return Err(ManagedError::new(ErrorCode::UnknownAgent, "No such agent."));
    };
    if let Some(format) = params.format.as_deref()
        && format != "messages"
    {
        return Err(ManagedError::new(
            ErrorCode::Unsupported,
            format!("unsupported history format: {format}"),
        ));
    }
    let limit = params.limit.unwrap_or(limits::HISTORY_LIMIT_DEFAULT);
    if limit == 0 || limit > limits::HISTORY_LIMIT_MAX {
        return Err(ManagedError::new(
            ErrorCode::LimitExceeded,
            format!("limit must be between 1 and {}", limits::HISTORY_LIMIT_MAX),
        )
        .with_limit("historyLimit"));
    }
    let cursor = params
        .cursor
        .as_deref()
        .map(|raw| {
            HistoryCursor::decode(raw)
                .map_err(|e| ManagedError::new(ErrorCode::Unsupported, e.0))
        })
        .transpose()?;
    let from = params.from.unwrap_or(HistoryDirection::End);

    let _ = find_visible_agent(core, principal, session_id).await?;

    let transcript = transcript_path_for(core, session_id).await;
    let subs = core
        .store
        .call(move |db| axo_store::list_submissions_for_session(db, session_id))
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
    let sub_by_cmd: HashMap<String, ManagedId> = subs
        .into_iter()
        .map(|row| (row.command_id.as_str().to_ascii_lowercase(), row.id))
        .collect();

    let all_items = match transcript {
        Some(path) => tokio::task::spawn_blocking(move || history::read_messages(&path, &sub_by_cmd))
            .await
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let (items, next_cursor) = history::paginate(all_items, from, cursor, limit);
    let mut out = json!({ "items": items });
    if let Some(next_cursor) = next_cursor {
        out["nextCursor"] = json!(next_cursor);
    }
    Ok(out)
}

pub(crate) async fn cancel(
    core: &Arc<Core>,
    principal: &Principal,
    params: CancelParams,
) -> Result<Value, ManagedError> {
    let Some(session_id) = SessionId::parse(&params.agent_id) else {
        return Err(ManagedError::new(ErrorCode::UnknownAgent, "No such agent."));
    };
    let agent = find_visible_agent(core, principal, session_id).await?;

    if let Some(raw_sub_id) = params.submission_id {
        let sub_id = ManagedId::parse(raw_sub_id)
            .map_err(|_| ManagedError::new(ErrorCode::UnknownSubmission, "No such submission."))?;
        reconcile_session(core, session_id, ReconcileReason::Progress).await;
        let id_clone = sub_id.clone();
        let row = core
            .store
            .call(move |db| axo_store::get_submission(db, session_id, &id_clone))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?
            .ok_or_else(|| {
                ManagedError::new(ErrorCode::UnknownSubmission, "No such submission.")
            })?;

        // §5.7: Terminal submissions are a safe no-op and NEVER stop any newer turn.
        if row.state.is_terminal() {
            return Ok(json!({
                "stopped": false,
                "submission": submission_row_to_wire(&row),
            }));
        }
        if agent.status == AgentStatus::Archived {
            return Ok(json!({
                "stopped": false,
                "submission": submission_row_to_wire(&row),
            }));
        }

        let target = StopTarget::new(None, None, vec![row.command_id.clone()])
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e))?;
        let stopped = ops::stop_turn(core, session_id, target)
            .await
            .map_err(|e| ManagedError::new(ErrorCode::AgentUnavailable, e.to_string()))?;

        if stopped {
            let id_clone = row.id.clone();
            let _ = core
                .store
                .call(move |db| {
                    axo_store::transition_submission(
                        db,
                        &id_clone,
                        SubmissionState::Cancelled,
                        None,
                        None,
                    )
                })
                .await;
            core.submissions.notify();
        } else {
            reconcile_session(core, session_id, ReconcileReason::Progress).await;
        }

        let id_clone = row.id.clone();
        let latest = core
            .store
            .call(move |db| axo_store::get_submission(db, session_id, &id_clone))
            .await
            .ok()
            .flatten()
            .unwrap_or(row);
        return Ok(json!({
            "stopped": stopped,
            "submission": submission_row_to_wire(&latest),
        }));
    }

    // §5.7: Untargeted cancel stops whatever turn is currently running, leaving queued prompts queued.
    if agent.status == AgentStatus::Archived {
        return Ok(json!({ "stopped": false }));
    }
    reconcile_session(core, session_id, ReconcileReason::Progress).await;
    // Snapshot which submissions were running BEFORE sending cancel so a queued submission that
    // starts immediately after the abort is never marked cancelled.
    let running_before: Vec<ManagedId> = core
        .store
        .call(move |db| axo_store::list_open_submissions_for_session(db, session_id))
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|row| row.state == SubmissionState::Running)
        .map(|row| row.id)
        .collect();
    let stopped = ops::cancel_turn(core, session_id)
        .await
        .map_err(|e| ManagedError::new(ErrorCode::AgentUnavailable, e.to_string()))?;
    if stopped {
        for id in running_before {
            let _ = core
                .store
                .call(move |db| {
                    axo_store::transition_submission(
                        db,
                        &id,
                        SubmissionState::Cancelled,
                        None,
                        None,
                    )
                })
                .await;
        }
        core.submissions.notify();
    }
    Ok(json!({ "stopped": stopped }))
}

pub(crate) async fn delete(
    core: &Arc<Core>,
    principal: &Principal,
    params: DeleteParams,
) -> Result<Value, ManagedError> {
    let Some(session_id) = SessionId::parse(&params.agent_id) else {
        return Err(ManagedError::new(ErrorCode::UnknownAgent, "No such agent."));
    };
    if params.mode != DeleteMode::Archive {
        return Err(ManagedError::new(
            ErrorCode::Unsupported,
            "only archive delete mode is declared by this server",
        ));
    }
    let agent = find_visible_agent(core, principal, session_id).await?;
    if agent.status == AgentStatus::Archived {
        // §5.8: Deleting an already-archived agent with `archive` is idempotent.
        return Ok(json!({ "agent": agent }));
    }

    ops::close_session(core, session_id)
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
    reconcile_session(core, session_id, ReconcileReason::Archived).await;

    let archived = find_agent(core, session_id).await?;
    Ok(json!({ "agent": archived }))
}

/// Reads an MCP Task (`taskId == submissionId`) backed directly by `submissions` (§8).
pub(crate) async fn task_get(
    core: &Arc<Core>,
    principal: &Principal,
    params: TaskParams,
) -> Result<Value, ManagedError> {
    let sub_id = ManagedId::parse(params.task_id)
        .map_err(|_| ManagedError::new(ErrorCode::UnknownSubmission, "unknown task"))?;
    let id_clone = sub_id.clone();
    let row = core
        .store
        .call(move |db| axo_store::get_submission_by_id(db, &id_clone))
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?
        .ok_or_else(|| ManagedError::new(ErrorCode::UnknownSubmission, "unknown task"))?;

    // §10.1: Enforce agent visibility so another principal cannot probe task IDs.
    ensure_visible(core, principal, row.session_id)
        .await
        .map_err(|_| ManagedError::new(ErrorCode::UnknownSubmission, "unknown task"))?;

    reconcile_session(core, row.session_id, ReconcileReason::Progress).await;
    let id_clone = sub_id.clone();
    let latest = core
        .store
        .call(move |db| axo_store::get_submission_by_id(db, &id_clone))
        .await
        .ok()
        .flatten()
        .unwrap_or(row);
    Ok(json!({ "submission": submission_row_to_wire(&latest) }))
}

/// Cancels an MCP Task (`taskId == submissionId`), delegating to [`cancel`] (§8).
pub(crate) async fn task_cancel(
    core: &Arc<Core>,
    principal: &Principal,
    params: TaskParams,
) -> Result<Value, ManagedError> {
    let sub_id = ManagedId::parse(params.task_id.clone())
        .map_err(|_| ManagedError::new(ErrorCode::UnknownSubmission, "unknown task"))?;
    let id_clone = sub_id.clone();
    let row = core
        .store
        .call(move |db| axo_store::get_submission_by_id(db, &id_clone))
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?
        .ok_or_else(|| ManagedError::new(ErrorCode::UnknownSubmission, "unknown task"))?;

    ensure_visible(core, principal, row.session_id)
        .await
        .map_err(|_| ManagedError::new(ErrorCode::UnknownSubmission, "unknown task"))?;

    let _ = cancel(
        core,
        principal,
        CancelParams {
            agent_id: row.session_id.to_string(),
            submission_id: Some(params.task_id),
        },
    )
    .await?;

    let id_clone = sub_id.clone();
    let latest = core
        .store
        .call(move |db| axo_store::get_submission_by_id(db, &id_clone))
        .await
        .ok()
        .flatten()
        .unwrap_or(row);
    Ok(json!({ "submission": submission_row_to_wire(&latest) }))
}

/// Lists recent MCP Tasks visible to `principal` (§8).
pub(crate) async fn task_list(
    core: &Arc<Core>,
    principal: &Principal,
    params: TaskListParams,
) -> Result<Value, ManagedError> {
    let limit = params.limit.unwrap_or(50).clamp(1, 100);
    let owned_filter: Option<HashSet<SessionId>> = if principal.can_see(None) {
        None
    } else {
        let p = principal.clone();
        let ids = core
            .store
            .call(move |db| axo_store::list_session_ids_owned_by(db, &p))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
        Some(ids.into_iter().collect())
    };
    let fetch_limit = if owned_filter.is_some() { 500 } else { limit };
    let rows = core
        .store
        .call(move |db| axo_store::list_recent_submissions(db, fetch_limit))
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
    let submissions: Vec<Submission> = rows
        .iter()
        .filter(|r| owned_filter.as_ref().is_none_or(|owned| owned.contains(&r.session_id)))
        .take(limit)
        .map(submission_row_to_wire)
        .collect();
    Ok(json!({ "submissions": submissions }))
}

async fn transcript_path_for(core: &Arc<Core>, session_id: SessionId) -> Option<PathBuf> {
    if let Some(record) = core.catalog.record(session_id) {
        return record.pi_session_file;
    }
    core.store
        .call(move |db| axo_store::read_archived_sessions(db))
        .await
        .ok()
        .and_then(|rows| rows.into_iter().find(|r| r.id == session_id))
        .and_then(|r| r.pi_session_file)
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

async fn lookup_submission(
    core: &Arc<Core>,
    principal: &Principal,
    session_id: SessionId,
    request_id: &IdempotencyKey,
) -> Result<Option<SubmissionRow>, ManagedError> {
    let principal = principal.clone();
    let request_id = request_id.clone();
    core.store
        .call(move |db| axo_store::find_submission_by_request_id(db, &principal, session_id, &request_id))
        .await
        .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))
}

fn map_prompt_error(error: PromptError) -> ManagedError {
    match error {
        PromptError::Busy | PromptError::QueueFull => {
            ManagedError::new(ErrorCode::Busy, error.to_string())
        }
        PromptError::RateLimited => {
            ManagedError::new(ErrorCode::RateLimited, error.to_string()).with_retry_after_ms(5_000)
        }
        PromptError::NoPi | PromptError::Unavailable(_) => {
            ManagedError::new(ErrorCode::AgentUnavailable, error.to_string())
        }
        PromptError::Invalid(msg) => ManagedError::new(ErrorCode::Unsupported, msg),
        PromptError::NotThatSession => {
            ManagedError::new(ErrorCode::Forbidden, error.to_string())
        }
        PromptError::Dropped => ManagedError::new(ErrorCode::Internal, error.to_string()),
    }
}
