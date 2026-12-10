//! Service operations for the Phase 2 managed-agents vertical slice (RFD0101):
//! `agents_list`, `agents_get`, `agents_create`, `agents_prompt`, and `agents_submission`.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axo_agent::AgentKind;
use axo_managed_agents::{
    Agent, AgentName, AgentStatus, Delivery, ErrorCode, Fingerprint, IdempotencyKey,
    IdempotencyResolution, ListCursor, ManagedError, ManagedId, Principal, Submission,
    SubmissionState, limits, resolve_idempotency,
};
use axo_protocol::commands::CommandId;
use axo_protocol::rpc::{ArchivedSessionRecord, PromptDelivery, PromptText, SessionName};
use axo_protocol::{Availability, PaneRole, SessionId, SessionRecord, SessionStatus, new_uuid_v4};
use axo_store::{NewSubmission, SubmissionRow};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::agents::tracker::{ReconcileReason, reconcile_session};
use crate::core::Core;
use crate::session::prompts::{self, Origin, PromptError, QUEUED_PROMPT_WAIT};
use crate::sessions;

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

fn session_record_to_agent(record: &SessionRecord) -> (Agent, i64) {
    let id_str = record.id.to_string();
    let display = record.manual_name.as_deref().unwrap_or(&record.name);
    let sort_ts = record.last_message_at.unwrap_or(record.created_at);
    let model = record
        .pi
        .as_ref()
        .and_then(|pi| pi.model.as_ref())
        .map(|m| format!("{}/{}", m.provider, m.id));
    let agent = Agent {
        id: ManagedId::parse(id_str.clone()).expect("UUID is valid ManagedId"),
        name: clamp_agent_name(display, &id_str),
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
    let agent = Agent {
        id: ManagedId::parse(id_str.clone()).expect("UUID is valid ManagedId"),
        name: clamp_agent_name(display, &id_str),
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

pub(crate) async fn list(
    core: &Arc<Core>,
    _principal: &Principal,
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

    let mut items: Vec<(Agent, i64)> = core
        .catalog
        .records()
        .iter()
        .map(session_record_to_agent)
        .collect();

    if want_archived {
        let archived = core
            .store
            .call(|db| axo_store::read_archived_sessions(db))
            .await
            .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;
        items.extend(archived.iter().map(archived_record_to_agent));
    }

    if let Some(statuses) = &params.status {
        items.retain(|(agent, _)| statuses.contains(&agent.status));
    } else {
        items.retain(|(agent, _)| agent.status != AgentStatus::Archived);
    }

    // Most recently active first; tie-break by id descending for stable cursors.
    items.sort_by(|(a, a_ts), (b, b_ts)| {
        b_ts.cmp(a_ts)
            .then_with(|| b.id.as_str().cmp(a.id.as_str()))
    });

    if let Some(cursor) = &cursor {
        items.retain(|(agent, ts)| {
            (*ts, agent.id.as_str()) < (cursor.sort_ts_ms, cursor.agent_id.as_str())
        });
    }

    let has_more = items.len() > limit;
    items.truncate(limit);
    let next_cursor = if has_more {
        items.last().map(|(agent, ts)| {
            ListCursor {
                sort_ts_ms: *ts,
                agent_id: agent.id.clone(),
            }
            .encode()
        })
    } else {
        None
    };

    let agents: Vec<Agent> = items.into_iter().map(|(a, _)| a).collect();
    let mut out = json!({ "agents": agents });
    if let Some(next_cursor) = next_cursor {
        out["nextCursor"] = json!(next_cursor);
    }
    Ok(out)
}

pub(crate) async fn get(
    core: &Arc<Core>,
    _principal: &Principal,
    params: GetParams,
) -> Result<Value, ManagedError> {
    let Some(session_id) = SessionId::parse(&params.agent_id) else {
        return Err(ManagedError::new(ErrorCode::UnknownAgent, "No such agent."));
    };
    let agent = find_agent(core, session_id).await?;
    Ok(json!({ "agent": agent }))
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

    // Phase 2 supports Pi only; other harnesses land in Phase 6.
    if params.harness != "pi" {
        return Err(ManagedError::new(
            ErrorCode::Unsupported,
            format!("unsupported harness: {}", params.harness),
        ));
    }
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

    let folder = match &params.workspace {
        Some(raw) => {
            let path = PathBuf::from(raw);
            if !path.is_absolute() {
                return Err(ManagedError::new(
                    ErrorCode::Unsupported,
                    "workspace must be an absolute path",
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
            canonical
        }
        None => core.home.clone(),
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

    let record = sessions::create_in(
        core,
        folder,
        sessions::Transcript::New,
        session_name,
        AgentKind::Pi,
    )
    .await
    .map_err(|e| ManagedError::new(ErrorCode::Internal, e.to_string()))?;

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

    // Check agent existence & status BEFORE recording anything (§5.4: refused never recorded).
    let agent = find_agent(core, session_id).await?;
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
                        initial_state: SubmissionState::Queued,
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
    _principal: &Principal,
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

    // Verify agent exists first (§5.5 / §10.1).
    let _ = find_agent(core, session_id).await?;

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
