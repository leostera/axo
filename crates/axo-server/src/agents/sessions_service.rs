//! Service operations for `dev.leostera.mcp/sessions`:
//! - Core: `sessions_list`, `sessions_get`, `sessions_create`, `sessions_read`,
//!   `sessions_append`, `sessions_delete` (`archive` | `erase`).
//! - Algebra & query: `sessions_fork`, `sessions_merge` (`append` | `squash`),
//!   `sessions_rebase`, `sessions_redact`, `sessions_translate`, `sessions_search`.
//!
//! Backed directly by Axo's SQLite catalog (`sessions`, `session_metadata`, `session_idempotency`)
//! and each session's Pi JSONL transcript file, so every existing Axo session and every newly
//! created log-only session share one durable append-only representation.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axo_managed_agents::sessions::{
    AppendableEntryKind, Entry, EntryAuthor, EntryAuthorRole, EntryKind,
    EntryProvenance, EntryRedaction, EntryTool, MergeStrategy, NewEntry, ReadCursor,
    RedactionRules, SearchCursor, SearchMatch, Session, SessionError, SessionErrorCode,
    SessionParent, SessionRelation, SessionStatus, session_limits, validate_labels,
    validate_new_entry,
};
use axo_managed_agents::{
    DeleteMode, Fingerprint, IdempotencyKey, IdempotencyResolution, ListCursor, ManagedId,
    Principal, check_visible, resolve_idempotency,
};
use axo_protocol::{SessionId, new_uuid_v4};
use axo_store::{SessionMetadataRow, SessionSummaryRow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::agents::service::format_rfc3339;
use crate::core::Core;
use crate::ops;

const MAX_CHILDREN_PER_SESSION: usize = 16;
const MAX_FIELD_BYTES: usize = 64 * 1024;

// ─── Parameter structs ──────────────────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LabelFilter {
    pub(crate) key: String,
    pub(crate) value: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ListParams {
    pub(crate) status: Option<Vec<SessionStatus>>,
    pub(crate) parent_session_id: Option<String>,
    pub(crate) label: Option<LabelFilter>,
    pub(crate) limit: Option<usize>,
    pub(crate) cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GetParams {
    pub(crate) session_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateParams {
    pub(crate) idempotency_key: String,
    pub(crate) name: Option<String>,
    pub(crate) workspace: Option<String>,
    pub(crate) labels: Option<BTreeMap<String, String>>,
    pub(crate) entries: Option<Vec<NewEntry>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReadParams {
    pub(crate) session_id: String,
    pub(crate) from: Option<ReadDirection>,
    pub(crate) after_seq: Option<u64>,
    pub(crate) before_seq: Option<u64>,
    pub(crate) kinds: Option<Vec<EntryKind>>,
    pub(crate) limit: Option<usize>,
    pub(crate) cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReadDirection {
    Start,
    End,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AppendParams {
    pub(crate) session_id: String,
    pub(crate) request_id: String,
    pub(crate) expected_head: Option<u64>,
    pub(crate) entries: Vec<NewEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DeleteParams {
    pub(crate) session_id: String,
    pub(crate) mode: DeleteMode,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ForkParams {
    pub(crate) idempotency_key: String,
    pub(crate) source_session_id: String,
    pub(crate) at_seq: Option<u64>,
    pub(crate) name: Option<String>,
    pub(crate) workspace: Option<String>,
    pub(crate) labels: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MergeParams {
    pub(crate) request_id: String,
    pub(crate) target_session_id: String,
    pub(crate) source_session_id: String,
    pub(crate) from_seq: Option<u64>,
    pub(crate) through_seq: Option<u64>,
    pub(crate) expected_head: Option<u64>,
    pub(crate) strategy: MergeStrategy,
    pub(crate) summary: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RebaseParams {
    pub(crate) idempotency_key: String,
    pub(crate) source_session_id: String,
    pub(crate) onto_session_id: String,
    pub(crate) onto_seq: Option<u64>,
    pub(crate) from_seq: Option<u64>,
    pub(crate) through_seq: Option<u64>,
    pub(crate) name: Option<String>,
    pub(crate) workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RedactParams {
    pub(crate) idempotency_key: String,
    pub(crate) source_session_id: String,
    pub(crate) at_seq: Option<u64>,
    pub(crate) name: Option<String>,
    pub(crate) rules: RedactionRules,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TranslateParams {
    pub(crate) session_id: String,
    pub(crate) target_format: String,
    pub(crate) from_seq: Option<u64>,
    pub(crate) through_seq: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SearchParams {
    pub(crate) query: String,
    pub(crate) session_id: Option<String>,
    pub(crate) status: Option<Vec<SessionStatus>>,
    pub(crate) kinds: Option<Vec<EntryKind>>,
    pub(crate) limit: Option<usize>,
    pub(crate) cursor: Option<String>,
}

// ─── Core operations (§5.1) ─────────────────────────────────────────────────

pub(crate) async fn list(
    core: &Arc<Core>,
    principal: &Principal,
    params: ListParams,
) -> Result<Value, SessionError> {
    let limit = params.limit.unwrap_or(session_limits::LIST_LIMIT_DEFAULT);
    if !(1..=session_limits::LIST_LIMIT_MAX).contains(&limit) {
        return Err(SessionError::limit_exceeded(
            "listLimit",
            "limit must be between 1 and 100",
        ));
    }
    let cursor = params
        .cursor
        .as_deref()
        .map(ListCursor::decode)
        .transpose()
        .map_err(|e| SessionError::new(SessionErrorCode::Unsupported, e.0))?;

    let owned_filter: Option<HashSet<SessionId>> = if principal.can_see(None) {
        None
    } else {
        let p = principal.clone();
        let mut ids: HashSet<SessionId> = core
            .store
            .call(move |db| axo_store::list_session_ids_owned_by(db, &p))
            .await
            .map_err(internal_err)?
            .into_iter()
            .collect();
        if let Principal::Session { session_id } = principal
            && let Some(sid) = SessionId::parse(session_id.as_str())
        {
            ids.insert(sid);
        }
        Some(ids)
    };

    let (summaries, all_meta) = core
        .store
        .call(|db| {
            let summaries = axo_store::read_all_session_summaries(db)?;
            let meta = axo_store::read_all_session_metadata(db)?;
            Ok((summaries, meta))
        })
        .await
        .map_err(internal_err)?;

    let status_matches = |archived: bool| -> bool {
        let s = if archived {
            SessionStatus::Archived
        } else {
            SessionStatus::Active
        };
        match &params.status {
            Some(wanted) => wanted.contains(&s),
            None => s == SessionStatus::Active,
        }
    };

    struct Candidate {
        idx: usize,
        sort_ts_ms: i64,
        raw_id: String,
    }

    let mut candidates = Vec::new();
    for (idx, row) in summaries.iter().enumerate() {
        if !status_matches(row.archived) {
            continue;
        }
        if let Some(owned) = &owned_filter
            && !owned.contains(&row.id)
        {
            continue;
        }
        let meta = all_meta.get(&row.id);
        if let Some(parent_filter) = &params.parent_session_id {
            let matches_parent = meta
                .and_then(|m| m.parent.as_ref())
                .is_some_and(|p| p.session_id.as_str() == parent_filter);
            if !matches_parent {
                continue;
            }
        }
        if let Some(label_filter) = &params.label {
            let matches_label = meta
                .and_then(|m| m.labels.get(&label_filter.key))
                .is_some_and(|v| match &label_filter.value {
                    Some(expected) => v == expected,
                    None => true,
                });
            if !matches_label {
                continue;
            }
        }
        let sort_ts = row
            .last_message_at
            .or(row.archived_at)
            .unwrap_or(row.created_at);
        let raw_id = row.id.to_string();
        if let Some(c) = &cursor {
            let after = sort_ts < c.sort_ts_ms
                || (sort_ts == c.sort_ts_ms && raw_id.as_str() < c.agent_id.as_str());
            if !after {
                continue;
            }
        }
        candidates.push(Candidate {
            idx,
            sort_ts_ms: sort_ts,
            raw_id,
        });
    }

    let cmp = |a: &Candidate, b: &Candidate| {
        b.sort_ts_ms
            .cmp(&a.sort_ts_ms)
            .then_with(|| b.raw_id.cmp(&a.raw_id))
    };
    let has_more = candidates.len() > limit;
    if candidates.len() > limit {
        candidates.select_nth_unstable_by(limit, cmp);
        candidates.truncate(limit);
    }
    candidates.sort_unstable_by(cmp);

    let mut sessions = Vec::with_capacity(candidates.len());
    for cand in &candidates {
        let row = &summaries[cand.idx];
        let meta = all_meta.get(&row.id).cloned().unwrap_or_default();
        let path = transcript_path_for_summary(core, row);
        let (head, head_digest) = count_head_and_digest(&path);
        sessions.push(summary_to_wire(row, &meta, head, head_digest));
    }

    let next_cursor = if has_more {
        candidates.last().map(|last| {
            ListCursor {
                sort_ts_ms: last.sort_ts_ms,
                agent_id: ManagedId::parse(last.raw_id.clone()).expect("UUID is valid ManagedId"),
            }
            .encode()
        })
    } else {
        None
    };

    let mut out = json!({ "sessions": sessions });
    if let Some(c) = next_cursor {
        out["nextCursor"] = json!(c);
    }
    Ok(out)
}

pub(crate) async fn get(
    core: &Arc<Core>,
    principal: &Principal,
    params: GetParams,
) -> Result<Value, SessionError> {
    let session_id = parse_session_id(&params.session_id)?;
    let (row, meta) = load_visible_session(core, principal, session_id).await?;
    let path = transcript_path_for_summary(core, &row);
    let (head, head_digest) = count_head_and_digest(&path);
    Ok(json!({ "session": summary_to_wire(&row, &meta, head, head_digest) }))
}

pub(crate) async fn create(
    core: &Arc<Core>,
    principal: &Principal,
    params: CreateParams,
) -> Result<Value, SessionError> {
    let key = validate_key(&params.idempotency_key)?;
    if let Some(labels) = &params.labels {
        validate_labels(labels)?;
    }
    let initial_entries = params.entries.as_deref().unwrap_or(&[]);
    if initial_entries.len() > session_limits::APPEND_BATCH_MAX {
        return Err(SessionError::limit_exceeded(
            "maxAppendBatch",
            format!(
                "at most {} entries may be appended at once",
                session_limits::APPEND_BATCH_MAX
            ),
        ));
    }
    for entry in initial_entries {
        validate_new_entry(entry)?;
    }

    let fingerprint = Fingerprint::for_session_op(
        "sessions_create:v1",
        &json!({
            "name": params.name,
            "workspace": params.workspace,
            "labels": params.labels,
            "entries": params.entries,
        }),
    );

    if let Some(replay) =
        check_idempotency(core, principal, "create", "", key.as_str(), &fingerprint).await?
    {
        return Ok(replay);
    }

    enforce_child_quota(core, principal).await?;
    let workspace = resolve_workspace(core, principal, params.workspace.as_deref()).await?;
    let session_id = new_session_id()?;
    let name = clamp_session_name(
        params.name.as_deref().unwrap_or("Session"),
        &session_id.to_string(),
    );
    let transcript_path = core
        .pi_directories
        .transcripts
        .join(format!("{session_id}.jsonl"));

    let now_secs = now_unix_secs();
    let now_iso = format_rfc3339(now_secs);
    let entries = materialize_entries(1, initial_entries, &now_iso, None);
    write_fresh_transcript(&transcript_path, session_id, &workspace, &now_iso, &entries)
        .map_err(internal_err)?;

    let metadata = SessionMetadataRow {
        parent: None,
        labels: params.labels.unwrap_or_default(),
    };
    let owner_tag = owner_tag_for(principal);
    let name_clone = name.clone();
    let ws_clone = workspace.clone();
    let path_clone = transcript_path.clone();
    let meta_clone = metadata.clone();
    let has_entries = !entries.is_empty();
    let created_at = core
        .store
        .call(move |db| {
            axo_store::insert_log_session(
                db,
                session_id,
                &name_clone,
                &ws_clone,
                &path_clone,
                owner_tag.as_deref(),
                Some(&meta_clone),
                has_entries,
            )
        })
        .await
        .map_err(internal_err)?;

    let row = SessionSummaryRow {
        id: session_id,
        name,
        initial_pwd: workspace,
        archived: false,
        created_at,
        archived_at: None,
        last_message_at: has_entries.then_some(created_at),
        pi_session_file: Some(transcript_path),
    };
    let head = entries.len() as u64;
    let head_digest = compute_entries_digest(&entries);
    let result = json!({ "session": summary_to_wire(&row, &metadata, head, head_digest) });

    save_idempotency(
        core,
        principal,
        "create",
        "",
        key.as_str(),
        &fingerprint,
        &result,
    )
    .await?;
    Ok(result)
}

pub(crate) async fn read(
    core: &Arc<Core>,
    principal: &Principal,
    params: ReadParams,
) -> Result<Value, SessionError> {
    let session_id = parse_session_id(&params.session_id)?;
    let limit = params.limit.unwrap_or(session_limits::READ_LIMIT_DEFAULT);
    if !(1..=session_limits::READ_LIMIT_MAX).contains(&limit) {
        return Err(SessionError::limit_exceeded(
            "readLimit",
            "limit must be between 1 and 200",
        ));
    }
    let (row, _meta) = load_visible_session(core, principal, session_id).await?;
    let path = transcript_path_for_summary(core, &row);
    let all_entries = read_canonical_entries(&path);
    let head = all_entries.len() as u64;

    let decoded_cursor = match &params.cursor {
        Some(raw) => Some(ReadCursor::decode(raw).ok_or_else(|| {
            SessionError::new(SessionErrorCode::Unsupported, "malformed read cursor")
        })?),
        None => None,
    };

    let from_end = decoded_cursor
        .map(|c| c.from_end)
        .unwrap_or(params.from == Some(ReadDirection::End));

    let kind_filter: Option<HashSet<EntryKind>> = params
        .kinds
        .map(|ks| ks.into_iter().collect());

    let mut filtered: Vec<Entry> = all_entries
        .into_iter()
        .filter(|e| {
            if let Some(after) = params.after_seq
                && e.seq <= after
            {
                return false;
            }
            if let Some(before) = params.before_seq
                && e.seq >= before
            {
                return false;
            }
            if let Some(c) = decoded_cursor {
                if c.from_end {
                    if e.seq >= c.boundary_seq {
                        return false;
                    }
                } else if e.seq <= c.boundary_seq {
                    return false;
                }
            }
            if let Some(ks) = &kind_filter
                && !ks.contains(&e.kind)
            {
                return false;
            }
            true
        })
        .collect();

    let (items, next_cursor) = if from_end {
        let has_more = filtered.len() > limit;
        let start = filtered.len().saturating_sub(limit);
        let page: Vec<Entry> = filtered.drain(start..).collect();
        let cursor = if has_more {
            page.first().map(|first| {
                ReadCursor {
                    from_end: true,
                    boundary_seq: first.seq,
                }
                .encode()
            })
        } else {
            None
        };
        (page, cursor)
    } else {
        let has_more = filtered.len() > limit;
        filtered.truncate(limit);
        let cursor = if has_more {
            filtered.last().map(|last| {
                ReadCursor {
                    from_end: false,
                    boundary_seq: last.seq,
                }
                .encode()
            })
        } else {
            None
        };
        (filtered, cursor)
    };

    let mut out = json!({
        "sessionId": session_id.to_string(),
        "head": head,
        "items": items,
    });
    if let Some(c) = next_cursor {
        out["nextCursor"] = json!(c);
    }
    Ok(out)
}

pub(crate) async fn append(
    core: &Arc<Core>,
    principal: &Principal,
    params: AppendParams,
) -> Result<Value, SessionError> {
    let session_id = parse_session_id(&params.session_id)?;
    let key = validate_key(&params.request_id)?;
    if params.entries.is_empty() {
        return Err(SessionError::new(
            SessionErrorCode::Unsupported,
            "entries must contain at least one item",
        ));
    }
    if params.entries.len() > session_limits::APPEND_BATCH_MAX {
        return Err(SessionError::limit_exceeded(
            "maxAppendBatch",
            format!(
                "at most {} entries may be appended at once",
                session_limits::APPEND_BATCH_MAX
            ),
        ));
    }
    for entry in &params.entries {
        validate_new_entry(entry)?;
    }

    let (mut row, meta) = load_visible_session(core, principal, session_id).await?;
    let scope_id = session_id.to_string();
    let fingerprint = Fingerprint::for_session_op(
        "sessions_append:v1",
        &json!({
            "sessionId": scope_id,
            "expectedHead": params.expected_head,
            "entries": params.entries,
        }),
    );

    if let Some(replay) =
        check_idempotency(core, principal, "append", &scope_id, key.as_str(), &fingerprint).await?
    {
        return Ok(replay);
    }

    if row.archived {
        return Err(SessionError::new(
            SessionErrorCode::Archived,
            "session is archived and read-only",
        ));
    }

    let path = transcript_path_for_summary(core, &row);
    let mut existing = read_canonical_entries(&path);
    let current_head = existing.len() as u64;
    if let Some(expected) = params.expected_head
        && expected != current_head
    {
        return Err(SessionError::new(
            SessionErrorCode::HeadConflict,
            format!("expected head {expected}, but current head is {current_head}"),
        ));
    }

    let now_secs = now_unix_secs();
    let now_iso = format_rfc3339(now_secs);
    let appended = materialize_entries(current_head + 1, &params.entries, &now_iso, None);
    ensure_transcript_header(&path, session_id, &row.initial_pwd, &now_iso).map_err(internal_err)?;
    append_canonical_entries(&path, &appended).map_err(internal_err)?;

    let path_clone = path.clone();
    core.store
        .call(move |db| {
            axo_store::ensure_session_transcript_path(db, session_id, &path_clone)?;
            axo_store::record_session_message(db, session_id, now_secs)
        })
        .await
        .map_err(internal_err)?;

    row.last_message_at = Some(now_secs);
    existing.extend(appended.iter().cloned());
    let new_head = existing.len() as u64;
    let head_digest = compute_entries_digest(&existing);
    let result = json!({
        "session": summary_to_wire(&row, &meta, new_head, head_digest),
        "appended": appended,
    });

    save_idempotency(
        core,
        principal,
        "append",
        &scope_id,
        key.as_str(),
        &fingerprint,
        &result,
    )
    .await?;
    Ok(result)
}

pub(crate) async fn delete(
    core: &Arc<Core>,
    principal: &Principal,
    params: DeleteParams,
) -> Result<Value, SessionError> {
    let session_id = parse_session_id(&params.session_id)?;
    let (row, meta) = load_visible_session(core, principal, session_id).await?;
    let path = transcript_path_for_summary(core, &row);

    match params.mode {
        DeleteMode::Archive => {
            if !row.archived {
                // Close live agent/PTY if running; otherwise archive the catalog row directly.
                if core.catalog.records().iter().any(|r| r.id == session_id) {
                    ops::close_session(core, session_id)
                        .await
                        .map_err(|e| SessionError::new(SessionErrorCode::Internal, e.to_string()))?;
                } else {
                    core.store
                        .call(move |db| axo_store::archive_session(db, session_id, "mcp_sessions_archive"))
                        .await
                        .map_err(internal_err)?;
                }
            }
            let updated = core
                .store
                .call(move |db| axo_store::read_session_summary(db, session_id))
                .await
                .map_err(internal_err)?
                .unwrap_or(row);
            let (head, head_digest) = count_head_and_digest(&path);
            Ok(json!({ "session": summary_to_wire(&updated, &meta, head, head_digest) }))
        }
        DeleteMode::Erase => {
            if !row.archived && core.catalog.records().iter().any(|r| r.id == session_id) {
                let _ = ops::close_session(core, session_id).await;
            }
            core.store
                .call(move |db| axo_store::erase_session_completely(db, session_id))
                .await
                .map_err(internal_err)?;
            let _ = fs::remove_file(&path);
            let assignment = crate::session_context::path(core, session_id);
            let _ = fs::remove_file(assignment.with_extension("md"));
            let _ = fs::remove_file(assignment);
            Ok(json!({ "deleted": true }))
        }
    }
}

// ─── Log algebra & query operations (§5.2) ──────────────────────────────────

pub(crate) async fn fork(
    core: &Arc<Core>,
    principal: &Principal,
    params: ForkParams,
) -> Result<Value, SessionError> {
    let key = validate_key(&params.idempotency_key)?;
    if let Some(labels) = &params.labels {
        validate_labels(labels)?;
    }
    let source_id = parse_session_id(&params.source_session_id)?;
    let (source_row, _source_meta) = load_visible_session(core, principal, source_id).await?;

    let fingerprint = Fingerprint::for_session_op(
        "sessions_fork:v1",
        &json!({
            "sourceSessionId": params.source_session_id,
            "atSeq": params.at_seq,
            "name": params.name,
            "workspace": params.workspace,
            "labels": params.labels,
        }),
    );
    if let Some(replay) =
        check_idempotency(core, principal, "fork", "", key.as_str(), &fingerprint).await?
    {
        return Ok(replay);
    }

    enforce_child_quota(core, principal).await?;
    let source_path = transcript_path_for_summary(core, &source_row);
    let source_entries = read_canonical_entries(&source_path);
    let source_head = source_entries.len() as u64;
    let at_seq = params.at_seq.unwrap_or(source_head);
    if at_seq > source_head {
        return Err(SessionError::new(
            SessionErrorCode::UnknownEntry,
            format!("atSeq {at_seq} exceeds source head {source_head}"),
        ));
    }

    let workspace = match params.workspace.as_deref() {
        Some(ws) => resolve_workspace(core, principal, Some(ws)).await?,
        None => resolve_workspace(
            core,
            principal,
            Some(&source_row.initial_pwd.display().to_string()),
        )
        .await?,
    };
    let copied: Vec<Entry> = source_entries
        .into_iter()
        .take(at_seq as usize)
        .collect();

    let new_id = new_session_id()?;
    let default_name = format!("{} (fork)", source_row.name);
    let name = clamp_session_name(
        params.name.as_deref().unwrap_or(&default_name),
        &new_id.to_string(),
    );
    let transcript_path = core
        .pi_directories
        .transcripts
        .join(format!("{new_id}.jsonl"));
    let now_iso = format_rfc3339(now_unix_secs());
    write_fresh_transcript(&transcript_path, new_id, &workspace, &now_iso, &copied)
        .map_err(internal_err)?;

    let parent = SessionParent {
        session_id: ManagedId::parse(source_id.to_string()).expect("UUID is valid ManagedId"),
        at_seq,
        relation: SessionRelation::Fork,
        onto_session_id: None,
        onto_seq: None,
    };
    let metadata = SessionMetadataRow {
        parent: Some(parent),
        labels: params.labels.unwrap_or_default(),
    };
    let owner_tag = owner_tag_for(principal);
    let name_clone = name.clone();
    let ws_clone = workspace.clone();
    let path_clone = transcript_path.clone();
    let meta_clone = metadata.clone();
    let has_entries = !copied.is_empty();
    let created_at = core
        .store
        .call(move |db| {
            axo_store::insert_log_session(
                db,
                new_id,
                &name_clone,
                &ws_clone,
                &path_clone,
                owner_tag.as_deref(),
                Some(&meta_clone),
                has_entries,
            )
        })
        .await
        .map_err(internal_err)?;

    let row = SessionSummaryRow {
        id: new_id,
        name,
        initial_pwd: workspace,
        archived: false,
        created_at,
        archived_at: None,
        last_message_at: has_entries.then_some(created_at),
        pi_session_file: Some(transcript_path),
    };
    let head = copied.len() as u64;
    let head_digest = compute_entries_digest(&copied);
    let result = json!({ "session": summary_to_wire(&row, &metadata, head, head_digest) });

    save_idempotency(
        core,
        principal,
        "fork",
        "",
        key.as_str(),
        &fingerprint,
        &result,
    )
    .await?;
    Ok(result)
}

pub(crate) async fn merge(
    core: &Arc<Core>,
    principal: &Principal,
    params: MergeParams,
) -> Result<Value, SessionError> {
    let key = validate_key(&params.request_id)?;
    let target_id = parse_session_id(&params.target_session_id)?;
    let source_id = parse_session_id(&params.source_session_id)?;

    if params.strategy == MergeStrategy::Squash
        && params.summary.as_deref().is_none_or(|s| s.is_empty())
    {
        return Err(SessionError::new(
            SessionErrorCode::Unsupported,
            "summary is required when strategy is squash",
        ));
    }
    if let Some(summary) = &params.summary
        && summary.len() > session_limits::TEXT_MAX_LEN
    {
        return Err(SessionError::limit_exceeded(
            "text",
            "merge summary exceeds max text length",
        ));
    }

    let (mut target_row, target_meta) = load_visible_session(core, principal, target_id).await?;
    let (source_row, _source_meta) = load_visible_session(core, principal, source_id).await?;

    let scope_id = target_id.to_string();
    let fingerprint = Fingerprint::for_session_op(
        "sessions_merge:v1",
        &json!({
            "targetSessionId": scope_id,
            "sourceSessionId": params.source_session_id,
            "fromSeq": params.from_seq,
            "throughSeq": params.through_seq,
            "expectedHead": params.expected_head,
            "strategy": params.strategy,
            "summary": params.summary,
        }),
    );
    if let Some(replay) =
        check_idempotency(core, principal, "merge", &scope_id, key.as_str(), &fingerprint).await?
    {
        return Ok(replay);
    }

    if target_row.archived {
        return Err(SessionError::new(
            SessionErrorCode::Archived,
            "target session is archived and read-only",
        ));
    }

    let target_path = transcript_path_for_summary(core, &target_row);
    let source_path = transcript_path_for_summary(core, &source_row);
    let mut target_entries = read_canonical_entries(&target_path);
    let current_head = target_entries.len() as u64;
    if let Some(expected) = params.expected_head
        && expected != current_head
    {
        return Err(SessionError::new(
            SessionErrorCode::HeadConflict,
            format!("expected head {expected}, but current head is {current_head}"),
        ));
    }

    let source_entries = read_canonical_entries(&source_path);
    let source_head = source_entries.len() as u64;
    let from_seq = params.from_seq.unwrap_or(1);
    let through_seq = params.through_seq.unwrap_or(source_head);
    if from_seq < 1 || (source_head > 0 && from_seq > source_head) || through_seq > source_head {
        return Err(SessionError::new(
            SessionErrorCode::UnknownEntry,
            format!("invalid source range {from_seq}..={through_seq} for head {source_head}"),
        ));
    }
    if source_head > 0 && from_seq > through_seq {
        return Err(SessionError::new(
            SessionErrorCode::UnknownEntry,
            "fromSeq must be <= throughSeq",
        ));
    }

    let now_secs = now_unix_secs();
    let now_iso = format_rfc3339(now_secs);
    let source_mid = ManagedId::parse(source_id.to_string()).expect("UUID is valid ManagedId");

    let appended: Vec<Entry> = match params.strategy {
        MergeStrategy::Append => {
            let mut next_seq = current_head + 1;
            let mut out = Vec::new();
            for src in source_entries
                .into_iter()
                .filter(|e| e.seq >= from_seq && e.seq <= through_seq)
            {
                let mut cloned = src.clone();
                cloned.seq = next_seq;
                cloned.id = new_entry_id(next_seq);
                cloned.provenance = Some(EntryProvenance {
                    source_session_id: source_mid.clone(),
                    source_seq: src.seq,
                });
                next_seq += 1;
                out.push(cloned);
            }
            out
        }
        MergeStrategy::Squash => {
            let next_seq = current_head + 1;
            let provenance_seq = through_seq.max(1);
            vec![Entry {
                seq: next_seq,
                id: new_entry_id(next_seq),
                at: now_iso.clone(),
                kind: EntryKind::Notice,
                author: Some(EntryAuthor {
                    role: EntryAuthorRole::System,
                    harness: None,
                    model: None,
                    agent_id: None,
                }),
                turn_id: None,
                submission_id: None,
                text: params.summary.clone(),
                truncated: None,
                tool: None,
                artifact: None,
                redaction: None,
                provenance: if source_head > 0 {
                    Some(EntryProvenance {
                        source_session_id: source_mid,
                        source_seq: provenance_seq,
                    })
                } else {
                    None
                },
                meta: None,
            }]
        }
    };

    if !appended.is_empty() {
        ensure_transcript_header(&target_path, target_id, &target_row.initial_pwd, &now_iso)
            .map_err(internal_err)?;
        append_canonical_entries(&target_path, &appended).map_err(internal_err)?;
        let path_clone = target_path.clone();
        core.store
            .call(move |db| {
                axo_store::ensure_session_transcript_path(db, target_id, &path_clone)?;
                axo_store::record_session_message(db, target_id, now_secs)
            })
            .await
            .map_err(internal_err)?;
        target_row.last_message_at = Some(now_secs);
        target_entries.extend(appended.iter().cloned());
    }

    let new_head = target_entries.len() as u64;
    let head_digest = compute_entries_digest(&target_entries);
    let result = json!({
        "session": summary_to_wire(&target_row, &target_meta, new_head, head_digest),
        "appended": appended,
    });

    save_idempotency(
        core,
        principal,
        "merge",
        &scope_id,
        key.as_str(),
        &fingerprint,
        &result,
    )
    .await?;
    Ok(result)
}

pub(crate) async fn rebase(
    core: &Arc<Core>,
    principal: &Principal,
    params: RebaseParams,
) -> Result<Value, SessionError> {
    let key = validate_key(&params.idempotency_key)?;
    let source_id = parse_session_id(&params.source_session_id)?;
    let onto_id = parse_session_id(&params.onto_session_id)?;

    let (source_row, _source_meta) = load_visible_session(core, principal, source_id).await?;
    let (onto_row, _onto_meta) = load_visible_session(core, principal, onto_id).await?;

    let fingerprint = Fingerprint::for_session_op(
        "sessions_rebase:v1",
        &json!({
            "sourceSessionId": params.source_session_id,
            "ontoSessionId": params.onto_session_id,
            "ontoSeq": params.onto_seq,
            "fromSeq": params.from_seq,
            "throughSeq": params.through_seq,
            "name": params.name,
            "workspace": params.workspace,
        }),
    );
    if let Some(replay) =
        check_idempotency(core, principal, "rebase", "", key.as_str(), &fingerprint).await?
    {
        return Ok(replay);
    }

    enforce_child_quota(core, principal).await?;

    let onto_entries = read_canonical_entries(&transcript_path_for_summary(core, &onto_row));
    let onto_head = onto_entries.len() as u64;
    let onto_seq = params.onto_seq.unwrap_or(onto_head);
    if onto_seq > onto_head {
        return Err(SessionError::new(
            SessionErrorCode::UnknownEntry,
            format!("ontoSeq {onto_seq} exceeds onto head {onto_head}"),
        ));
    }

    let source_entries = read_canonical_entries(&transcript_path_for_summary(core, &source_row));
    let source_head = source_entries.len() as u64;
    let from_seq = params.from_seq.unwrap_or(1);
    let through_seq = params.through_seq.unwrap_or(source_head);
    if from_seq < 1 || (source_head > 0 && from_seq > source_head) || through_seq > source_head {
        return Err(SessionError::new(
            SessionErrorCode::UnknownEntry,
            format!("invalid source range {from_seq}..={through_seq} for head {source_head}"),
        ));
    }
    if source_head > 0 && from_seq > through_seq {
        return Err(SessionError::new(
            SessionErrorCode::UnknownEntry,
            "fromSeq must be <= throughSeq",
        ));
    }

    let workspace = match params.workspace.as_deref() {
        Some(ws) => resolve_workspace(core, principal, Some(ws)).await?,
        None => resolve_workspace(
            core,
            principal,
            Some(&onto_row.initial_pwd.display().to_string()),
        )
        .await?,
    };

    let source_mid = ManagedId::parse(source_id.to_string()).expect("UUID is valid ManagedId");
    let onto_mid = ManagedId::parse(onto_id.to_string()).expect("UUID is valid ManagedId");

    let mut combined: Vec<Entry> = onto_entries
        .into_iter()
        .take(onto_seq as usize)
        .collect();
    let mut next_seq = combined.len() as u64 + 1;
    for src in source_entries
        .into_iter()
        .filter(|e| e.seq >= from_seq && e.seq <= through_seq)
    {
        let mut cloned = src.clone();
        cloned.seq = next_seq;
        cloned.id = new_entry_id(next_seq);
        cloned.provenance = Some(EntryProvenance {
            source_session_id: source_mid.clone(),
            source_seq: src.seq,
        });
        next_seq += 1;
        combined.push(cloned);
    }

    let new_id = new_session_id()?;
    let default_name = format!("{} (rebased)", source_row.name);
    let name = clamp_session_name(
        params.name.as_deref().unwrap_or(&default_name),
        &new_id.to_string(),
    );
    let transcript_path = core
        .pi_directories
        .transcripts
        .join(format!("{new_id}.jsonl"));
    let now_iso = format_rfc3339(now_unix_secs());
    write_fresh_transcript(&transcript_path, new_id, &workspace, &now_iso, &combined)
        .map_err(internal_err)?;

    let parent = SessionParent {
        session_id: source_mid,
        at_seq: from_seq.saturating_sub(1),
        relation: SessionRelation::Rebase,
        onto_session_id: Some(onto_mid),
        onto_seq: Some(onto_seq),
    };
    let metadata = SessionMetadataRow {
        parent: Some(parent),
        labels: BTreeMap::new(),
    };
    let owner_tag = owner_tag_for(principal);
    let name_clone = name.clone();
    let ws_clone = workspace.clone();
    let path_clone = transcript_path.clone();
    let meta_clone = metadata.clone();
    let has_entries = !combined.is_empty();
    let created_at = core
        .store
        .call(move |db| {
            axo_store::insert_log_session(
                db,
                new_id,
                &name_clone,
                &ws_clone,
                &path_clone,
                owner_tag.as_deref(),
                Some(&meta_clone),
                has_entries,
            )
        })
        .await
        .map_err(internal_err)?;

    let row = SessionSummaryRow {
        id: new_id,
        name,
        initial_pwd: workspace,
        archived: false,
        created_at,
        archived_at: None,
        last_message_at: has_entries.then_some(created_at),
        pi_session_file: Some(transcript_path),
    };
    let head = combined.len() as u64;
    let head_digest = compute_entries_digest(&combined);
    let result = json!({ "session": summary_to_wire(&row, &metadata, head, head_digest) });

    save_idempotency(
        core,
        principal,
        "rebase",
        "",
        key.as_str(),
        &fingerprint,
        &result,
    )
    .await?;
    Ok(result)
}

pub(crate) async fn redact(
    core: &Arc<Core>,
    principal: &Principal,
    params: RedactParams,
) -> Result<Value, SessionError> {
    let key = validate_key(&params.idempotency_key)?;
    let source_id = parse_session_id(&params.source_session_id)?;
    let (source_row, _source_meta) = load_visible_session(core, principal, source_id).await?;

    let fingerprint = Fingerprint::for_session_op(
        "sessions_redact:v1",
        &json!({
            "sourceSessionId": params.source_session_id,
            "atSeq": params.at_seq,
            "name": params.name,
            "rules": params.rules,
        }),
    );
    if let Some(replay) =
        check_idempotency(core, principal, "redact", "", key.as_str(), &fingerprint).await?
    {
        return Ok(replay);
    }

    enforce_child_quota(core, principal).await?;
    let source_entries = read_canonical_entries(&transcript_path_for_summary(core, &source_row));
    let source_head = source_entries.len() as u64;
    let at_seq = params.at_seq.unwrap_or(source_head);
    if at_seq > source_head {
        return Err(SessionError::new(
            SessionErrorCode::UnknownEntry,
            format!("atSeq {at_seq} exceeds source head {source_head}"),
        ));
    }

    let (redacted_entries, redacted_count) =
        apply_redaction(&source_entries[..at_seq as usize], &params.rules);

    let new_id = new_session_id()?;
    let default_name = format!("{} (redacted)", source_row.name);
    let name = clamp_session_name(
        params.name.as_deref().unwrap_or(&default_name),
        &new_id.to_string(),
    );
    let workspace = resolve_workspace(
        core,
        principal,
        Some(&source_row.initial_pwd.display().to_string()),
    )
    .await?;
    let transcript_path = core
        .pi_directories
        .transcripts
        .join(format!("{new_id}.jsonl"));
    let now_iso = format_rfc3339(now_unix_secs());
    write_fresh_transcript(
        &transcript_path,
        new_id,
        &workspace,
        &now_iso,
        &redacted_entries,
    )
    .map_err(internal_err)?;

    let parent = SessionParent {
        session_id: ManagedId::parse(source_id.to_string()).expect("UUID is valid ManagedId"),
        at_seq,
        relation: SessionRelation::Redact,
        onto_session_id: None,
        onto_seq: None,
    };
    let metadata = SessionMetadataRow {
        parent: Some(parent),
        labels: BTreeMap::new(),
    };
    let owner_tag = owner_tag_for(principal);
    let name_clone = name.clone();
    let ws_clone = workspace.clone();
    let path_clone = transcript_path.clone();
    let meta_clone = metadata.clone();
    let has_entries = !redacted_entries.is_empty();
    let created_at = core
        .store
        .call(move |db| {
            axo_store::insert_log_session(
                db,
                new_id,
                &name_clone,
                &ws_clone,
                &path_clone,
                owner_tag.as_deref(),
                Some(&meta_clone),
                has_entries,
            )
        })
        .await
        .map_err(internal_err)?;

    let row = SessionSummaryRow {
        id: new_id,
        name,
        initial_pwd: workspace,
        archived: false,
        created_at,
        archived_at: None,
        last_message_at: has_entries.then_some(created_at),
        pi_session_file: Some(transcript_path),
    };
    let head = redacted_entries.len() as u64;
    let head_digest = compute_entries_digest(&redacted_entries);
    let result = json!({
        "session": summary_to_wire(&row, &metadata, head, head_digest),
        "redactedCount": redacted_count,
    });

    save_idempotency(
        core,
        principal,
        "redact",
        "",
        key.as_str(),
        &fingerprint,
        &result,
    )
    .await?;
    Ok(result)
}

pub(crate) async fn translate(
    core: &Arc<Core>,
    principal: &Principal,
    params: TranslateParams,
) -> Result<Value, SessionError> {
    let session_id = parse_session_id(&params.session_id)?;
    let (row, _meta) = load_visible_session(core, principal, session_id).await?;
    let all_entries = read_canonical_entries(&transcript_path_for_summary(core, &row));
    let head = all_entries.len() as u64;
    let from_seq = params.from_seq.unwrap_or(1);
    let through_seq = params.through_seq.unwrap_or(head);
    if from_seq < 1 || (head > 0 && from_seq > head) || through_seq > head {
        return Err(SessionError::new(
            SessionErrorCode::UnknownEntry,
            format!("invalid range {from_seq}..={through_seq} for head {head}"),
        ));
    }
    let slice: Vec<&Entry> = all_entries
        .iter()
        .filter(|e| e.seq >= from_seq && e.seq <= through_seq)
        .collect();

    let (content, lossy, warnings) = match params.target_format.as_str() {
        "canonical" => {
            let mut buf = String::new();
            for entry in &slice {
                let line = serde_json::to_string(entry).map_err(internal_err)?;
                buf.push_str(&line);
                buf.push('\n');
            }
            (buf, false, Vec::new())
        }
        "pi-jsonl" => {
            let mut buf = String::new();
            let header = json!({
                "type": "session",
                "version": 3,
                "id": session_id.to_string(),
                "timestamp": format_rfc3339(row.created_at),
                "cwd": row.initial_pwd.display().to_string(),
            });
            buf.push_str(&header.to_string());
            buf.push('\n');
            let mut custom_count = 0usize;
            for entry in &slice {
                if matches!(
                    entry.kind,
                    EntryKind::Artifact | EntryKind::Notice | EntryKind::Redacted
                ) {
                    custom_count += 1;
                }
                buf.push_str(&entry_to_jsonl_line(entry));
                buf.push('\n');
            }
            let warnings = if custom_count > 0 {
                vec![format!(
                    "{custom_count} non-message entries encoded as axo.session.entry custom records"
                )]
            } else {
                Vec::new()
            };
            (buf, custom_count > 0, warnings)
        }
        "markdown" => {
            let mut buf = format!("# {}\n\n", row.name);
            for entry in &slice {
                match entry.kind {
                    EntryKind::User => {
                        buf.push_str(&format!("## User (#{})\n\n{}\n\n", entry.seq, entry.text.as_deref().unwrap_or("")));
                    }
                    EntryKind::Assistant => {
                        buf.push_str(&format!("## Assistant (#{})\n\n{}\n\n", entry.seq, entry.text.as_deref().unwrap_or("")));
                    }
                    EntryKind::ToolCall => {
                        let name = entry.tool.as_ref().map(|t| t.name.as_str()).unwrap_or("tool");
                        let input = entry
                            .tool
                            .as_ref()
                            .and_then(|t| t.input.as_ref())
                            .map(|v| v.to_string())
                            .unwrap_or_default();
                        buf.push_str(&format!("### Tool Call: `{name}` (#{})\n\n```json\n{input}\n```\n\n", entry.seq));
                    }
                    EntryKind::ToolResult => {
                        let name = entry.tool.as_ref().map(|t| t.name.as_str()).unwrap_or("tool");
                        let output = entry
                            .tool
                            .as_ref()
                            .and_then(|t| t.output.as_deref())
                            .unwrap_or("");
                        buf.push_str(&format!("### Tool Result: `{name}` (#{})\n\n```\n{output}\n```\n\n", entry.seq));
                    }
                    EntryKind::Artifact => {
                        let title = entry
                            .artifact
                            .as_ref()
                            .and_then(|a| a.title.as_deref())
                            .unwrap_or("artifact");
                        let mime = entry
                            .artifact
                            .as_ref()
                            .map(|a| a.mime_type.as_str())
                            .unwrap_or("application/octet-stream");
                        buf.push_str(&format!("> Artifact (#{}): **{title}** (`{mime}`)\n\n", entry.seq));
                    }
                    EntryKind::Notice => {
                        buf.push_str(&format!("> Notice (#{}): {}\n\n", entry.seq, entry.text.as_deref().unwrap_or("")));
                    }
                    EntryKind::Redacted => {
                        let reason = entry
                            .redaction
                            .as_ref()
                            .map(|r| r.reason.as_str())
                            .unwrap_or("redacted");
                        buf.push_str(&format!("> [Redacted (#{}): {reason}]\n\n", entry.seq));
                    }
                }
            }
            (
                buf,
                true,
                vec!["markdown export omits structured tool IDs, provenance, and _meta".to_owned()],
            )
        }
        other => {
            return Err(SessionError::new(
                SessionErrorCode::UnsupportedFormat,
                format!("unsupported format '{other}'; supported: canonical, pi-jsonl, markdown"),
            ));
        }
    };

    let digest = format!("sha256:{}", sha256_hex(content.as_bytes()));
    let mut out = json!({
        "sessionId": session_id.to_string(),
        "format": params.target_format,
        "content": content,
        "digest": digest,
        "entryCount": slice.len(),
        "lossy": lossy,
    });
    if !warnings.is_empty() {
        out["warnings"] = json!(warnings);
    }
    Ok(out)
}

pub(crate) async fn search(
    core: &Arc<Core>,
    principal: &Principal,
    params: SearchParams,
) -> Result<Value, SessionError> {
    if params.query.is_empty() || params.query.len() > session_limits::SEARCH_QUERY_MAX_LEN {
        return Err(SessionError::new(
            SessionErrorCode::Unsupported,
            format!(
                "query must be 1..={} bytes",
                session_limits::SEARCH_QUERY_MAX_LEN
            ),
        ));
    }
    let limit = params.limit.unwrap_or(session_limits::SEARCH_LIMIT_DEFAULT);
    if !(1..=session_limits::SEARCH_LIMIT_MAX).contains(&limit) {
        return Err(SessionError::limit_exceeded(
            "searchLimit",
            "limit must be between 1 and 100",
        ));
    }
    let offset = match &params.cursor {
        Some(raw) => SearchCursor::decode(raw)
            .ok_or_else(|| SessionError::new(SessionErrorCode::Unsupported, "malformed search cursor"))?
            .offset,
        None => 0,
    };

    let needle = params.query.to_lowercase();
    let kind_filter: Option<HashSet<EntryKind>> = params.kinds.map(|ks| ks.into_iter().collect());

    let target_sessions: Vec<SessionSummaryRow> = if let Some(sid_str) = &params.session_id {
        let sid = parse_session_id(sid_str)?;
        let (row, _) = load_visible_session(core, principal, sid).await?;
        vec![row]
    } else {
        let owned_filter: Option<HashSet<SessionId>> = if principal.can_see(None) {
            None
        } else {
            let p = principal.clone();
            let mut ids: HashSet<SessionId> = core
                .store
                .call(move |db| axo_store::list_session_ids_owned_by(db, &p))
                .await
                .map_err(internal_err)?
                .into_iter()
                .collect();
            if let Principal::Session { session_id } = principal
                && let Some(sid) = SessionId::parse(session_id.as_str())
            {
                ids.insert(sid);
            }
            Some(ids)
        };
        let summaries = core
            .store
            .call(|db| axo_store::read_all_session_summaries(db))
            .await
            .map_err(internal_err)?;
        summaries
            .into_iter()
            .filter(|row| {
                let s = if row.archived {
                    SessionStatus::Archived
                } else {
                    SessionStatus::Active
                };
                if let Some(wanted) = &params.status
                    && !wanted.contains(&s)
                {
                    return false;
                }
                if let Some(owned) = &owned_filter
                    && !owned.contains(&row.id)
                {
                    return false;
                }
                true
            })
            .collect()
    };

    let mut matches = Vec::new();
    let mut skipped = 0usize;
    let mut has_more = false;

    'outer: for row in &target_sessions {
        let path = transcript_path_for_summary(core, row);
        let entries = read_canonical_entries(&path);
        let sid_mid = ManagedId::parse(row.id.to_string()).expect("UUID is valid ManagedId");
        for entry in entries {
            if let Some(ks) = &kind_filter
                && !ks.contains(&entry.kind)
            {
                continue;
            }
            let haystack = searchable_text(&entry);
            if haystack.is_empty() {
                continue;
            }
            let hay_lower = haystack.to_lowercase();
            let Some(pos) = hay_lower.find(&needle) else {
                continue;
            };
            if skipped < offset {
                skipped += 1;
                continue;
            }
            if matches.len() == limit {
                has_more = true;
                break 'outer;
            }
            let snippet = build_snippet(&haystack, pos, needle.len());
            matches.push(SearchMatch {
                session_id: sid_mid.clone(),
                seq: entry.seq,
                entry_id: entry.id,
                at: entry.at,
                kind: entry.kind,
                snippet,
                meta: None,
            });
        }
    }

    let mut out = json!({ "matches": matches });
    if has_more {
        out["nextCursor"] = json!(SearchCursor {
            offset: offset + matches.len()
        }
        .encode());
    }
    Ok(out)
}

// ─── Transcript canonical I/O ───────────────────────────────────────────────

pub(crate) fn read_canonical_entries(path: &Path) -> Vec<Entry> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let mut reader = BufReader::new(file);
    let mut items = Vec::new();
    let mut pending_command_id: Option<String> = None;
    let mut seq: u64 = 0;

    let mut raw_line = Vec::new();
    loop {
        raw_line.clear();
        match reader.read_until(b'\n', &mut raw_line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let Ok(line) = std::str::from_utf8(&raw_line) else {
            continue;
        };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let entry_type = val["type"].as_str().unwrap_or_default();

        if entry_type == "custom" {
            match val["customType"].as_str() {
                Some("axo.command") => {
                    if let Some(cmd_id) = val["data"]["commandId"].as_str() {
                        pending_command_id = Some(cmd_id.to_ascii_lowercase());
                    }
                }
                Some("axo.session.entry") => {
                    if let Ok(mut stored) = serde_json::from_value::<Entry>(val["data"].clone()) {
                        seq += 1;
                        stored.seq = seq;
                        items.push(stored);
                    }
                }
                _ => {}
            }
            continue;
        }

        if entry_type != "message" {
            continue;
        }

        let axo_ext = val.get("axo");
        let base_id = sanitize_id(
            axo_ext
                .and_then(|a| a["id"].as_str())
                .or_else(|| val["id"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("m"),
            seq + 1,
        );
        let at = normalize_timestamp(val["timestamp"].as_str());
        let msg = &val["message"];
        let role = msg["role"].as_str().unwrap_or_default();
        let author = axo_ext
            .and_then(|a| a.get("author"))
            .and_then(|v| serde_json::from_value::<EntryAuthor>(v.clone()).ok());
        let turn_id = axo_ext
            .and_then(|a| a["turnId"].as_str())
            .and_then(|s| ManagedId::parse(s).ok());
        let submission_id = axo_ext
            .and_then(|a| a["submissionId"].as_str())
            .and_then(|s| ManagedId::parse(s).ok());
        let provenance = axo_ext
            .and_then(|a| a.get("provenance"))
            .and_then(|v| serde_json::from_value::<EntryProvenance>(v.clone()).ok());
        let meta = axo_ext
            .and_then(|a| a.get("_meta"))
            .and_then(Value::as_object)
            .cloned();

        match role {
            "user" => {
                let _ = pending_command_id.take();
                seq += 1;
                let (text, truncated) = clamp_text(extract_text(&msg["content"]));
                items.push(Entry {
                    seq,
                    id: managed_id(&base_id, seq),
                    at,
                    kind: EntryKind::User,
                    author: author.or(Some(EntryAuthor {
                        role: EntryAuthorRole::Person,
                        harness: None,
                        model: None,
                        agent_id: None,
                    })),
                    turn_id,
                    submission_id,
                    text: Some(text),
                    truncated: truncated.then_some(true),
                    tool: None,
                    artifact: None,
                    redaction: None,
                    provenance,
                    meta,
                });
            }
            "assistant" => {
                pending_command_id = None;
                let default_author = author.unwrap_or(EntryAuthor {
                    role: EntryAuthorRole::Agent,
                    harness: None,
                    model: None,
                    agent_id: None,
                });
                match &msg["content"] {
                    Value::String(s) => {
                        if !s.is_empty() {
                            seq += 1;
                            let (text, truncated) = clamp_text(s.clone());
                            items.push(Entry {
                                seq,
                                id: managed_id(&base_id, seq),
                                at,
                                kind: EntryKind::Assistant,
                                author: Some(default_author),
                                turn_id,
                                submission_id,
                                text: Some(text),
                                truncated: truncated.then_some(true),
                                tool: None,
                                artifact: None,
                                redaction: None,
                                provenance,
                                meta,
                            });
                        }
                    }
                    Value::Array(blocks) => {
                        let mut text_parts: Vec<&str> = Vec::new();
                        let mut tool_calls: Vec<(usize, &Value)> = Vec::new();
                        for (idx, block) in blocks.iter().enumerate() {
                            match block["type"].as_str() {
                                Some("text") => {
                                    if let Some(t) = block["text"].as_str() {
                                        text_parts.push(t);
                                    }
                                }
                                Some("toolCall") => tool_calls.push((idx, block)),
                                _ => {}
                            }
                        }
                        let joined = text_parts.join("\n");
                        let had_text = !joined.is_empty();
                        if had_text {
                            seq += 1;
                            let (text, truncated) = clamp_text(joined);
                            let item_id = if tool_calls.is_empty() {
                                managed_id(&base_id, seq)
                            } else {
                                managed_id(&format!("{base_id}_text"), seq)
                            };
                            items.push(Entry {
                                seq,
                                id: item_id,
                                at: at.clone(),
                                kind: EntryKind::Assistant,
                                author: Some(default_author.clone()),
                                turn_id: turn_id.clone(),
                                submission_id: submission_id.clone(),
                                text: Some(text),
                                truncated: truncated.then_some(true),
                                tool: None,
                                artifact: None,
                                redaction: None,
                                provenance: provenance.clone(),
                                meta: meta.clone(),
                            });
                        }
                        for (idx, block) in tool_calls {
                            seq += 1;
                            let call_id = managed_id(
                                block["id"]
                                    .as_str()
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or("call"),
                                seq,
                            );
                            let name = block["name"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .unwrap_or("tool")
                                .to_owned();
                            let input = block.get("arguments").cloned();
                            let item_id = if !had_text && idx == 0 {
                                managed_id(&base_id, seq)
                            } else {
                                managed_id(&format!("{base_id}_c{idx}"), seq)
                            };
                            items.push(Entry {
                                seq,
                                id: item_id,
                                at: at.clone(),
                                kind: EntryKind::ToolCall,
                                author: Some(default_author.clone()),
                                turn_id: turn_id.clone(),
                                submission_id: submission_id.clone(),
                                text: None,
                                truncated: None,
                                tool: Some(EntryTool {
                                    call_id,
                                    name,
                                    input,
                                    output: None,
                                    is_error: None,
                                }),
                                artifact: None,
                                redaction: None,
                                provenance: provenance.clone(),
                                meta: meta.clone(),
                            });
                        }
                    }
                    _ => {}
                }
            }
            "toolResult" => {
                pending_command_id = None;
                seq += 1;
                let call_id = managed_id(
                    msg["toolCallId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("call"),
                    seq,
                );
                let name = msg["toolName"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("tool")
                    .to_owned();
                let is_error = msg["isError"].as_bool();
                let (output, truncated) = clamp_text(extract_text(&msg["content"]));
                items.push(Entry {
                    seq,
                    id: managed_id(&base_id, seq),
                    at,
                    kind: EntryKind::ToolResult,
                    author: author.or(Some(EntryAuthor {
                        role: EntryAuthorRole::System,
                        harness: None,
                        model: None,
                        agent_id: None,
                    })),
                    turn_id,
                    submission_id,
                    text: None,
                    truncated: truncated.then_some(true),
                    tool: Some(EntryTool {
                        call_id,
                        name,
                        input: None,
                        output: Some(output),
                        is_error,
                    }),
                    artifact: None,
                    redaction: None,
                    provenance,
                    meta,
                });
            }
            _ => {}
        }
    }

    items
}

fn entry_to_jsonl_line(entry: &Entry) -> String {
    let mut axo_meta = serde_json::Map::new();
    axo_meta.insert("id".into(), json!(entry.id.as_str()));
    if let Some(a) = &entry.author {
        axo_meta.insert("author".into(), serde_json::to_value(a).unwrap_or(Value::Null));
    }
    if let Some(t) = &entry.turn_id {
        axo_meta.insert("turnId".into(), json!(t.as_str()));
    }
    if let Some(s) = &entry.submission_id {
        axo_meta.insert("submissionId".into(), json!(s.as_str()));
    }
    if let Some(p) = &entry.provenance {
        axo_meta.insert(
            "provenance".into(),
            serde_json::to_value(p).unwrap_or(Value::Null),
        );
    }
    if let Some(m) = &entry.meta {
        axo_meta.insert("_meta".into(), Value::Object(m.clone()));
    }

    match entry.kind {
        EntryKind::User => json!({
            "type": "message",
            "id": entry.id.as_str(),
            "timestamp": entry.at,
            "message": {
                "role": "user",
                "content": [{ "type": "text", "text": entry.text.as_deref().unwrap_or("") }]
            },
            "axo": Value::Object(axo_meta),
        })
        .to_string(),
        EntryKind::Assistant => json!({
            "type": "message",
            "id": entry.id.as_str(),
            "timestamp": entry.at,
            "message": {
                "role": "assistant",
                "content": [{ "type": "text", "text": entry.text.as_deref().unwrap_or("") }]
            },
            "axo": Value::Object(axo_meta),
        })
        .to_string(),
        EntryKind::ToolCall => {
            let tool = entry.tool.as_ref();
            json!({
                "type": "message",
                "id": entry.id.as_str(),
                "timestamp": entry.at,
                "message": {
                    "role": "assistant",
                    "content": [{
                        "type": "toolCall",
                        "id": tool.map(|t| t.call_id.as_str()).unwrap_or("call"),
                        "name": tool.map(|t| t.name.as_str()).unwrap_or("tool"),
                        "arguments": tool.and_then(|t| t.input.clone()).unwrap_or_else(|| json!({})),
                    }]
                },
                "axo": Value::Object(axo_meta),
            })
            .to_string()
        }
        EntryKind::ToolResult => {
            let tool = entry.tool.as_ref();
            json!({
                "type": "message",
                "id": entry.id.as_str(),
                "timestamp": entry.at,
                "message": {
                    "role": "toolResult",
                    "toolCallId": tool.map(|t| t.call_id.as_str()).unwrap_or("call"),
                    "toolName": tool.map(|t| t.name.as_str()).unwrap_or("tool"),
                    "isError": tool.and_then(|t| t.is_error).unwrap_or(false),
                    "content": [{ "type": "text", "text": tool.and_then(|t| t.output.as_deref()).unwrap_or("") }]
                },
                "axo": Value::Object(axo_meta),
            })
            .to_string()
        }
        EntryKind::Artifact | EntryKind::Notice | EntryKind::Redacted => json!({
            "type": "custom",
            "customType": "axo.session.entry",
            "id": entry.id.as_str(),
            "timestamp": entry.at,
            "data": entry,
        })
        .to_string(),
    }
}

fn write_fresh_transcript(
    path: &Path,
    session_id: SessionId,
    workspace: &Path,
    timestamp: &str,
    entries: &[Entry],
) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)?;
    let header = json!({
        "type": "session",
        "version": 3,
        "id": session_id.to_string(),
        "timestamp": timestamp,
        "cwd": workspace.display().to_string(),
    });
    writeln!(file, "{header}")?;
    for entry in entries {
        writeln!(file, "{}", entry_to_jsonl_line(entry))?;
    }
    file.sync_all()
}

fn ensure_transcript_header(
    path: &Path,
    session_id: SessionId,
    workspace: &Path,
    timestamp: &str,
) -> std::io::Result<()> {
    if path.exists() && fs::metadata(path).map(|m| m.len() > 0).unwrap_or(false) {
        return Ok(());
    }
    write_fresh_transcript(path, session_id, workspace, timestamp, &[])
}

fn append_canonical_entries(path: &Path, entries: &[Entry]) -> std::io::Result<()> {
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    for entry in entries {
        writeln!(file, "{}", entry_to_jsonl_line(entry))?;
    }
    file.sync_all()
}

// ─── Redaction ──────────────────────────────────────────────────────────────

fn apply_redaction(entries: &[Entry], rules: &RedactionRules) -> (Vec<Entry>, usize) {
    let remove_kinds: HashSet<EntryKind> = rules
        .remove_kinds
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .copied()
        .map(EntryKind::from)
        .collect();
    let omit_seqs: HashSet<u64> = rules
        .omit_seqs
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .copied()
        .collect();
    let strip_tool_outputs = rules.strip_tool_outputs.unwrap_or(false);
    let patterns = rules.strip_patterns.as_deref().unwrap_or(&[]);
    let tombstones = rules.replace_with_tombstones.unwrap_or(false);

    let mut out = Vec::with_capacity(entries.len());
    let mut redacted_count = 0usize;

    for orig in entries {
        let omit_by_kind = remove_kinds.contains(&orig.kind);
        let omit_by_seq = omit_seqs.contains(&orig.seq);
        if omit_by_kind || omit_by_seq {
            redacted_count += 1;
            if tombstones {
                let next_seq = out.len() as u64 + 1;
                let reason = if omit_by_kind {
                    format!("kind '{}' removed by redaction", orig.kind.as_str())
                } else {
                    format!("entry #{} omitted by redaction", orig.seq)
                };
                out.push(Entry {
                    seq: next_seq,
                    id: new_entry_id(next_seq),
                    at: orig.at.clone(),
                    kind: EntryKind::Redacted,
                    author: None,
                    turn_id: orig.turn_id.clone(),
                    submission_id: None,
                    text: None,
                    truncated: None,
                    tool: None,
                    artifact: None,
                    redaction: Some(EntryRedaction {
                        reason,
                        original_kind: AppendableEntryKind::try_from(orig.kind).ok(),
                    }),
                    provenance: orig.provenance.clone(),
                    meta: None,
                });
            }
            continue;
        }

        let mut modified = orig.clone();
        let mut changed = false;

        if strip_tool_outputs && modified.kind == EntryKind::ToolResult {
            if let Some(tool) = &mut modified.tool
                && tool.output.as_deref().is_some_and(|o| !o.is_empty())
            {
                tool.output = Some("[REDACTED]".to_owned());
                changed = true;
            }
        }

        if !patterns.is_empty() {
            if let Some(text) = &mut modified.text {
                let (next, hits) = scrub_patterns(text, patterns);
                if hits > 0 {
                    *text = next;
                    changed = true;
                }
            }
            if let Some(tool) = &mut modified.tool
                && let Some(output) = &mut tool.output
            {
                let (next, hits) = scrub_patterns(output, patterns);
                if hits > 0 {
                    *output = next;
                    changed = true;
                }
            }
        }

        if changed {
            redacted_count += 1;
        }
        let next_seq = out.len() as u64 + 1;
        modified.seq = next_seq;
        out.push(modified);
    }

    (out, redacted_count)
}

fn scrub_patterns(input: &str, patterns: &[String]) -> (String, usize) {
    let mut current = input.to_owned();
    let mut total_hits = 0usize;
    for pat in patterns {
        if pat.is_empty() {
            continue;
        }
        if current.contains(pat.as_str()) {
            let count = current.matches(pat.as_str()).count();
            current = current.replace(pat.as_str(), "[REDACTED]");
            total_hits += count;
        }
    }
    (current, total_hits)
}

// ─── Shared helpers ─────────────────────────────────────────────────────────

fn parse_session_id(raw: &str) -> Result<SessionId, SessionError> {
    SessionId::parse(raw)
        .ok_or_else(|| SessionError::new(SessionErrorCode::UnknownSession, "unknown session"))
}

fn validate_key(raw: &str) -> Result<IdempotencyKey, SessionError> {
    IdempotencyKey::parse(raw).map_err(|e| SessionError::new(SessionErrorCode::Unsupported, e.0))
}

fn new_session_id() -> Result<SessionId, SessionError> {
    let raw = new_uuid_v4().map_err(internal_err)?;
    SessionId::parse(&raw)
        .ok_or_else(|| SessionError::new(SessionErrorCode::Internal, "generated invalid UUID"))
}

fn new_entry_id(seq: u64) -> ManagedId {
    let suffix = new_uuid_v4()
        .ok()
        .map(|u| u.chars().take(12).collect::<String>())
        .unwrap_or_else(|| format!("s{seq}"));
    ManagedId::parse(format!("ent_{seq}_{suffix}")).expect("entry id is valid ManagedId")
}

fn materialize_entries(
    start_seq: u64,
    inputs: &[NewEntry],
    default_at: &str,
    provenance: Option<EntryProvenance>,
) -> Vec<Entry> {
    inputs
        .iter()
        .enumerate()
        .map(|(i, ne)| {
            let seq = start_seq + i as u64;
            Entry {
                seq,
                id: new_entry_id(seq),
                at: ne.at.clone().unwrap_or_else(|| default_at.to_owned()),
                kind: EntryKind::from(ne.kind),
                author: ne.author.clone(),
                turn_id: ne.turn_id.clone(),
                submission_id: ne.submission_id.clone(),
                text: ne.text.clone(),
                truncated: ne.truncated,
                tool: ne.tool.clone(),
                artifact: ne.artifact.clone(),
                redaction: None,
                provenance: provenance.clone(),
                meta: ne.meta.clone(),
            }
        })
        .collect()
}

fn clamp_session_name(raw: &str, fallback_id: &str) -> String {
    let trimmed = raw.trim();
    let candidate = if trimmed.is_empty() {
        fallback_id
    } else {
        trimmed
    };
    candidate
        .chars()
        .take(session_limits::NAME_MAX_LEN)
        .collect()
}

fn owner_tag_for(principal: &Principal) -> Option<String> {
    match principal {
        Principal::Person | Principal::LocalUser => None,
        Principal::Session { .. } | Principal::Remote { .. } | Principal::RemoteOwner { .. } => {
            Some(principal.canonical_key())
        }
    }
}

async fn load_visible_session(
    core: &Arc<Core>,
    principal: &Principal,
    session_id: SessionId,
) -> Result<(SessionSummaryRow, SessionMetadataRow), SessionError> {
    let (row, owner, meta) = core
        .store
        .call(move |db| {
            let row = axo_store::read_session_summary(db, session_id)?;
            let owner = axo_store::find_agent_owner_by_session(db, session_id)?;
            let meta = axo_store::read_session_metadata(db, session_id)?;
            Ok((row, owner, meta))
        })
        .await
        .map_err(internal_err)?;

    let Some(row) = row else {
        return Err(SessionError::new(
            SessionErrorCode::UnknownSession,
            "unknown session",
        ));
    };

    let owner_principal = owner.as_ref().map(|o| &o.principal);
    let is_self = matches!(principal, Principal::Session { session_id: sid } if sid.as_str() == session_id.to_string());
    if !is_self && check_visible(principal, owner_principal).is_err() {
        return Err(SessionError::new(
            SessionErrorCode::UnknownSession,
            "unknown session",
        ));
    }

    Ok((row, meta))
}

async fn enforce_child_quota(core: &Arc<Core>, principal: &Principal) -> Result<(), SessionError> {
    if !matches!(principal, Principal::Session { .. }) {
        return Ok(());
    }
    let p = principal.clone();
    let owned = core
        .store
        .call(move |db| axo_store::list_session_ids_owned_by(db, &p))
        .await
        .map_err(internal_err)?;
    if owned.len() >= MAX_CHILDREN_PER_SESSION {
        return Err(SessionError::limit_exceeded(
            "maxChildren",
            format!("session principal may own at most {MAX_CHILDREN_PER_SESSION} child sessions"),
        ));
    }
    Ok(())
}

async fn resolve_workspace(
    core: &Arc<Core>,
    principal: &Principal,
    requested: Option<&str>,
) -> Result<PathBuf, SessionError> {
    let default_root = match principal {
        Principal::Session { session_id } => {
            let sid = SessionId::parse(session_id.as_str())
                .ok_or_else(|| SessionError::new(SessionErrorCode::Internal, "invalid caller id"))?;
            core.store
                .call(move |db| axo_store::session_initial_pwd(db, sid))
                .await
                .unwrap_or_else(|_| core.home.clone())
        }
        _ => core.home.clone(),
    };

    let candidate = match requested {
        None => default_root.clone(),
        Some(raw) => {
            let stripped = raw.strip_prefix("file://").unwrap_or(raw);
            let p = PathBuf::from(stripped);
            if p.is_absolute() {
                p
            } else {
                default_root.join(p)
            }
        }
    };
    let normalized = normalize_lexical(&candidate);

    if matches!(principal, Principal::Session { .. }) {
        let root_norm = normalize_lexical(&default_root);
        if !normalized.starts_with(&root_norm) {
            return Err(SessionError::new(
                SessionErrorCode::Unsupported,
                "child session workspace must remain inside the parent workspace",
            ));
        }
    }
    Ok(normalized)
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

async fn check_idempotency(
    core: &Arc<Core>,
    principal: &Principal,
    op: &'static str,
    scope_id: &str,
    idem_key: &str,
    fingerprint: &Fingerprint,
) -> Result<Option<Value>, SessionError> {
    let p_key = principal.canonical_key();
    let scope = scope_id.to_owned();
    let key = idem_key.to_owned();
    let existing = core
        .store
        .call(move |db| axo_store::find_session_idempotency(db, &p_key, op, &scope, &key))
        .await
        .map_err(internal_err)?;

    let Some(row) = existing else {
        return Ok(None);
    };
    match resolve_idempotency(&row.fingerprint, fingerprint) {
        IdempotencyResolution::Replay => {
            let mut val: Value = serde_json::from_str(&row.result_json).map_err(internal_err)?;
            if let Some(obj) = val.as_object_mut() {
                obj.insert("duplicate".into(), Value::Bool(true));
            }
            Ok(Some(val))
        }
        IdempotencyResolution::Conflict => Err(SessionError::new(
            SessionErrorCode::IdempotencyConflict,
            "idempotency key was already used with different parameters",
        )),
    }
}

async fn save_idempotency(
    core: &Arc<Core>,
    principal: &Principal,
    op: &'static str,
    scope_id: &str,
    idem_key: &str,
    fingerprint: &Fingerprint,
    result: &Value,
) -> Result<(), SessionError> {
    let p_key = principal.canonical_key();
    let scope = scope_id.to_owned();
    let key = idem_key.to_owned();
    let fp = fingerprint.clone();
    let json_str = serde_json::to_string(result).map_err(internal_err)?;
    core.store
        .call(move |db| {
            axo_store::record_session_idempotency(db, &p_key, op, &scope, &key, &fp, &json_str)
        })
        .await
        .map_err(internal_err)
}

fn transcript_path_for_summary(core: &Core, row: &SessionSummaryRow) -> PathBuf {
    row.pi_session_file
        .clone()
        .unwrap_or_else(|| core.pi_directories.transcripts.join(format!("{}.jsonl", row.id)))
}

fn count_head_and_digest(path: &Path) -> (u64, Option<String>) {
    let entries = read_canonical_entries(path);
    let head = entries.len() as u64;
    let digest = compute_entries_digest(&entries);
    (head, digest)
}

fn compute_entries_digest(entries: &[Entry]) -> Option<String> {
    if entries.is_empty() {
        return None;
    }
    let mut hasher = Sha256::new();
    for entry in entries {
        if let Ok(bytes) = serde_json::to_vec(entry) {
            hasher.update((bytes.len() as u64).to_be_bytes());
            hasher.update(&bytes);
        }
    }
    Some(format!("sha256:{}", hex_lower(&hasher.finalize())))
}

fn summary_to_wire(
    row: &SessionSummaryRow,
    meta: &SessionMetadataRow,
    head: u64,
    head_digest: Option<String>,
) -> Session {
    let updated = row
        .last_message_at
        .or(row.archived_at)
        .unwrap_or(row.created_at);
    Session {
        id: ManagedId::parse(row.id.to_string()).expect("UUID is valid ManagedId"),
        name: clamp_session_name(&row.name, &row.id.to_string()),
        status: if row.archived {
            SessionStatus::Archived
        } else {
            SessionStatus::Active
        },
        head,
        head_digest,
        parent: meta.parent.clone(),
        workspace: Some(row.initial_pwd.display().to_string()),
        labels: (!meta.labels.is_empty()).then(|| meta.labels.clone()),
        created_at: format_rfc3339(row.created_at),
        updated_at: format_rfc3339(updated),
        last_entry_at: row.last_message_at.map(format_rfc3339),
        archived_at: row.archived_at.map(format_rfc3339),
        meta: None,
    }
}

fn searchable_text(entry: &Entry) -> String {
    let mut parts = Vec::new();
    if let Some(text) = &entry.text
        && !text.is_empty()
    {
        parts.push(text.as_str());
    }
    if let Some(tool) = &entry.tool {
        parts.push(tool.name.as_str());
        if let Some(out) = &tool.output
            && !out.is_empty()
        {
            parts.push(out.as_str());
        }
    }
    if let Some(art) = &entry.artifact
        && let Some(title) = &art.title
    {
        parts.push(title.as_str());
    }
    parts.join("\n")
}

fn build_snippet(haystack: &str, match_byte_pos: usize, needle_len: usize) -> String {
    let radius = 80usize;
    let start_approx = match_byte_pos.saturating_sub(radius);
    let end_approx = (match_byte_pos + needle_len + radius).min(haystack.len());

    let mut start = start_approx;
    while start > 0 && !haystack.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = end_approx;
    while end < haystack.len() && !haystack.is_char_boundary(end) {
        end += 1;
    }

    let mut snippet = String::new();
    if start > 0 {
        snippet.push_str("...");
    }
    snippet.push_str(&haystack[start..end]);
    if end < haystack.len() {
        snippet.push_str("...");
    }
    snippet
}

fn extract_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|b| (b["type"].as_str() == Some("text")).then(|| b["text"].as_str())?)
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn clamp_text(text: String) -> (String, bool) {
    if text.len() <= MAX_FIELD_BYTES {
        return (text, false);
    }
    let mut end = MAX_FIELD_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_owned(), true)
}

fn sanitize_id(raw: &str, seq: u64) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(100)
        .collect();
    if cleaned.is_empty() {
        format!("m_{seq}")
    } else {
        cleaned
    }
}

fn managed_id(raw: &str, seq: u64) -> ManagedId {
    let cleaned = sanitize_id(raw, seq);
    ManagedId::parse(cleaned)
        .unwrap_or_else(|_| ManagedId::parse(format!("m_{seq}")).expect("fallback id valid"))
}

fn normalize_timestamp(raw: Option<&str>) -> String {
    match raw {
        Some(s) if s.len() >= 19 && s.contains('T') => s.to_owned(),
        _ => format_rfc3339(now_unix_secs()),
    }
}

fn now_unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_lower(&hasher.finalize())
}

fn hex_lower(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0x0f) as usize] as char);
    }
    out
}

fn internal_err(err: impl std::fmt::Display) -> SessionError {
    SessionError::new(SessionErrorCode::Internal, err.to_string())
}
