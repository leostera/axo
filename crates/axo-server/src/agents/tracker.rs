//! Transcript-backed submission tracking and startup reconciliation (RFD0101 Phase 2).
//!
//! The Pi transcript JSONL is the source of truth:
//! - An `axo.command` custom entry with `data.commandId` proves the submission reached Pi (`running`).
//! - The last assistant message written after that receipt (once the turn ends, or another turn
//!   starts, or Pi is idle) settles the submission to `completed` with its plain text `reply`.
//! - Archiving or abnormal Pi exit without an assistant reply settles open submissions to
//!   `cancelled`/`failed` (if `running`) or `dropped` (if `queued`).

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axo_ipc::stop::Stop;
use axo_managed_agents::{Delivery, ManagedId, SubmissionError, SubmissionReply, SubmissionState};
use axo_protocol::{Event, EventScope, PaneRole, SessionId, SessionStatus, ShellActivity};
use serde_json::Value;
use tokio::sync::Notify;

use crate::core::Core;
use crate::events::Subscriber;

/// Coordinates wakeups for `agents_submission { waitMs }` whenever any submission changes state,
/// and tracks open submission IDs inherited across a daemon restart so startup reconciliation can
/// settle them cleanly once their restored session reaches idle without ever cancelling fresh
/// post-restart prompts.
#[derive(Default)]
pub(crate) struct SubmissionTracker {
    changed: Notify,
    restored_open: Mutex<HashSet<ManagedId>>,
}

impl SubmissionTracker {
    pub(crate) fn notify(&self) {
        self.changed.notify_waiters();
    }

    pub(crate) fn notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.changed.notified()
    }

    pub(crate) fn mark_restored_open(&self, ids: impl IntoIterator<Item = ManagedId>) {
        if let Ok(mut guard) = self.restored_open.lock() {
            guard.extend(ids);
        }
    }

    pub(crate) fn is_restored_open(&self, id: &ManagedId) -> bool {
        self.restored_open
            .lock()
            .is_ok_and(|guard| guard.contains(id))
    }

    pub(crate) fn clear_restored_open(&self, id: &ManagedId) {
        if let Ok(mut guard) = self.restored_open.lock() {
            guard.remove(id);
        }
    }
}

/// Summary of what a Pi transcript JSONL records for each `axo.command` receipt and tombstone.
#[derive(Debug, Default)]
pub(crate) struct TranscriptCommandSummary {
    /// Last assistant text written in the turn that owns `commandId`, if any, plus whether a
    /// subsequent turn (another non-steer `axo.command` receipt) has already begun after it.
    pub(crate) commands: HashMap<String, CommandTurnEvidence>,
    /// CommandIds explicitly cancelled while queued (`axo.command.cancelled` tombstone).
    pub(crate) cancelled: HashSet<String>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct CommandTurnEvidence {
    pub(crate) last_assistant_text: Option<String>,
    pub(crate) followed_by_later_turn: bool,
}

/// Scans a Pi JSONL transcript file and extracts receipt, cancellation tombstone, and
/// assistant-reply evidence per `commandId`.
///
/// `deliveries` maps lowercase `commandId` to its [`Delivery`] mode so only `Delivery::Steer`
/// joins an open turn; any non-steer command starts a new turn and marks prior commands as
/// followed by a later turn. Tolerates missing files and partial trailing lines cleanly.
pub(crate) fn inspect_transcript(
    path: &Path,
    deliveries: &HashMap<String, Delivery>,
) -> TranscriptCommandSummary {
    let Ok(file) = File::open(path) else {
        return TranscriptCommandSummary::default();
    };
    let mut reader = BufReader::new(file);
    let mut summary = TranscriptCommandSummary::default();
    // All commandIds participating in the current turn (initial prompt + any joined steers).
    let mut current_turn_commands: Vec<String> = Vec::new();
    let mut saw_assistant_in_current_turn = false;

    let mut raw_line = Vec::new();
    loop {
        raw_line.clear();
        match reader.read_until(b'\n', &mut raw_line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let Ok(line) = std::str::from_utf8(&raw_line) else {
            // Torn non-UTF-8 bytes from a mid-write crash: skip only this line so later
            // post-restart turns remain visible to reconciliation.
            continue;
        };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let entry_type = entry["type"].as_str().unwrap_or_default();
        if entry_type == "custom" {
            let custom_type = entry["customType"].as_str();
            if custom_type == Some("axo.command.cancelled") {
                if let Some(cmd_id) = entry["data"]["commandId"].as_str() {
                    summary.cancelled.insert(cmd_id.to_ascii_lowercase());
                }
                continue;
            }
            if custom_type == Some("axo.command") {
                if let Some(cmd_id) = entry["data"]["commandId"].as_str() {
                    let cmd_id = cmd_id.to_ascii_lowercase();
                    let is_steer = deliveries.get(&cmd_id) == Some(&Delivery::Steer);
                    // Only a steer joins an in-progress turn that hasn't produced its final reply;
                    // any other command (followUp/turn/interrupt) starts a fresh turn.
                    if saw_assistant_in_current_turn || (!current_turn_commands.is_empty() && !is_steer)
                    {
                        for prev in current_turn_commands.drain(..) {
                            if let Some(ev) = summary.commands.get_mut(&prev) {
                                ev.followed_by_later_turn = true;
                            }
                        }
                        saw_assistant_in_current_turn = false;
                    }
                    summary.commands.entry(cmd_id.clone()).or_default();
                    current_turn_commands.push(cmd_id);
                }
                continue;
            }
        }
        if entry_type == "message" {
            let role = entry["message"]["role"].as_str().unwrap_or_default();
            if role == "assistant" {
                let text = extract_text(&entry["message"]["content"]);
                // Ignore toolCall-only assistant messages with no text blocks.
                if !text.is_empty() {
                    saw_assistant_in_current_turn = true;
                    for cmd_id in &current_turn_commands {
                        if let Some(ev) = summary.commands.get_mut(cmd_id) {
                            ev.last_assistant_text = Some(text.clone());
                        }
                    }
                }
            } else if role == "user" && saw_assistant_in_current_turn {
                // A fresh user message (without a receipt, e.g. typed by the person) started a new turn.
                for prev in current_turn_commands.drain(..) {
                    if let Some(ev) = summary.commands.get_mut(&prev) {
                        ev.followed_by_later_turn = true;
                    }
                }
                saw_assistant_in_current_turn = false;
            }
        }
    }
    summary
}

fn extract_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                if block["type"].as_str() == Some("text") {
                    block["text"].as_str()
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// Hint about why we are reconciling a session right now.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ReconcileReason {
    /// Live poll or `message.end` / `agent.start` while a turn may still be running.
    Progress,
    /// Pi explicitly signalled `agent.end` or `agent.settled`.
    TurnEnded,
    /// Session was archived (`session.removed`).
    Archived,
    /// Pi's shell exited while the session is still open.
    PiExited,
    /// Daemon startup reconciliation after a restart or crash.
    Startup,
}

/// Reconciles every open (`queued` or `running`) submission for `session_id` against its transcript.
pub(crate) async fn reconcile_session(
    core: &Arc<Core>,
    session_id: SessionId,
    reason: ReconcileReason,
) {
    let open = match core
        .store
        .call(move |db| axo_store::list_open_submissions_for_session(db, session_id))
        .await
    {
        Ok(rows) if !rows.is_empty() => rows,
        _ => return,
    };

    let deliveries: HashMap<String, Delivery> = open
        .iter()
        .map(|row| (row.command_id.as_str().to_ascii_lowercase(), row.delivery))
        .collect();
    let (transcript_path, is_working, is_archived) = session_runtime_info(core, session_id).await;
    let evidence = match transcript_path {
        Some(path) => tokio::task::spawn_blocking(move || inspect_transcript(&path, &deliveries))
            .await
            .unwrap_or_default(),
        None => TranscriptCommandSummary::default(),
    };

    let turn_settled = matches!(
        reason,
        ReconcileReason::TurnEnded
            | ReconcileReason::Archived
            | ReconcileReason::PiExited
            | ReconcileReason::Startup
    ) || !is_working;

    let mut any_changed = false;
    for sub in open {
        let cmd_key = sub.command_id.as_str();
        let mut current_state = sub.state;

        if evidence.cancelled.contains(cmd_key) {
            let id = sub.id.clone();
            if let Ok(true) = core
                .store
                .call(move |db| {
                    axo_store::transition_submission(db, &id, SubmissionState::Cancelled, None, None)
                })
                .await
            {
                any_changed = true;
                continue;
            }
        }

        if let Some(ev) = evidence.commands.get(cmd_key) {
            if current_state == SubmissionState::Queued {
                let id = sub.id.clone();
                if let Ok(true) = core
                    .store
                    .call(move |db| {
                        axo_store::transition_submission(db, &id, SubmissionState::Running, None, None)
                    })
                    .await
                {
                    current_state = SubmissionState::Running;
                    any_changed = true;
                }
            }
            if current_state == SubmissionState::Running && (turn_settled || ev.followed_by_later_turn)
            {
                if let Some(reply_text) = &ev.last_assistant_text {
                    let id = sub.id.clone();
                    let reply = SubmissionReply {
                        text: reply_text.clone(),
                        truncated: None,
                    };
                    if let Ok(true) = core
                        .store
                        .call(move |db| {
                            axo_store::transition_submission(
                                db,
                                &id,
                                SubmissionState::Completed,
                                Some(&reply),
                                None,
                            )
                        })
                        .await
                    {
                        any_changed = true;
                        continue;
                    }
                } else if ev.followed_by_later_turn
                    || (reason == ReconcileReason::TurnEnded && !is_working)
                    || (!is_working && core.submissions.is_restored_open(&sub.id))
                {
                    let id = sub.id.clone();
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
                        core.submissions.clear_restored_open(&sub.id);
                        any_changed = true;
                        continue;
                    }
                }
            }
        }

        // Handle terminal session/process teardown when no assistant reply settled the submission.
        if is_archived || reason == ReconcileReason::Archived {
            let next = if current_state == SubmissionState::Queued {
                SubmissionState::Dropped
            } else {
                SubmissionState::Cancelled
            };
            let id = sub.id.clone();
            if let Ok(true) = core
                .store
                .call(move |db| axo_store::transition_submission(db, &id, next, None, None))
                .await
            {
                any_changed = true;
            }
        } else if reason == ReconcileReason::PiExited {
            let (next, err) = if current_state == SubmissionState::Queued {
                (SubmissionState::Dropped, None)
            } else {
                (
                    SubmissionState::Failed,
                    Some(SubmissionError {
                        code: "agentExited".to_owned(),
                        message: "agent process exited before completing the turn".to_owned(),
                    }),
                )
            };
            let id = sub.id.clone();
            if let Ok(true) = core
                .store
                .call(move |db| {
                    axo_store::transition_submission(db, &id, next, None, err.as_ref())
                })
                .await
            {
                any_changed = true;
            }
        }
    }

    if any_changed {
        core.submissions.notify();
    }
}

/// Settles every open submission found in SQLite on daemon startup from its transcript.
pub(crate) async fn reconcile_on_startup(core: &Arc<Core>) {
    let open = match core
        .store
        .call(|db| axo_store::list_open_submissions(db))
        .await
    {
        Ok(rows) => rows,
        Err(err) => {
            log::warn!("event=managed_agents.startup_reconcile_failed reason={err}");
            return;
        }
    };
    core.submissions
        .mark_restored_open(open.iter().map(|row| row.id.clone()));
    let session_ids: HashSet<SessionId> = open.into_iter().map(|row| row.session_id).collect();
    for session_id in session_ids {
        reconcile_session(core, session_id, ReconcileReason::Startup).await;
    }
}

/// Spawns the background task that translates Pi/session events into submission transitions.
pub(crate) fn spawn_tracker(core: Arc<Core>, stop: Stop) {
    tokio::spawn(async move {
        let mut rx = core.events.subscribe_raw();
        let _ = Subscriber::Client; // keep import documented if needed
        loop {
            tokio::select! {
                _ = stop.stopped() => break,
                received = rx.recv() => {
                    match received {
                        Ok(event) => handle_event(&core, &event).await,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            reconcile_on_startup(&core).await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });
}

async fn handle_event(core: &Arc<Core>, event: &Event) {
    match event {
        Event::PiEvent {
            session_id, name, ..
        } => match name.as_str() {
            "agent.end" | "agent.settled" => {
                reconcile_session(core, *session_id, ReconcileReason::TurnEnded).await;
            }
            "agent.start" | "message.end" => {
                reconcile_session(core, *session_id, ReconcileReason::Progress).await;
            }
            _ => {}
        },
        Event::SessionRemoved { session_id } => {
            reconcile_session(core, *session_id, ReconcileReason::Archived).await;
        }
        Event::ShellActivity {
            session_id,
            shell_id,
            activity: ShellActivity::Exited,
        } => {
            let is_pi_shell = core
                .catalog
                .record(*session_id)
                .is_some_and(|rec| {
                    rec.shells
                        .iter()
                        .any(|s| s.id == *shell_id && s.role == PaneRole::Pi)
                });
            if is_pi_shell {
                reconcile_session(core, *session_id, ReconcileReason::PiExited).await;
            }
        }
        Event::SessionSnapshot { session } => {
            if session.status == SessionStatus::Ready {
                reconcile_session(core, session.id, ReconcileReason::Progress).await;
            }
        }
        _ => {}
    }
    let _ = EventScope::Streams;
}

async fn session_runtime_info(
    core: &Arc<Core>,
    session_id: SessionId,
) -> (Option<PathBuf>, bool, bool) {
    if let Some(record) = core.catalog.record(session_id) {
        let is_working = matches!(
            record.status,
            SessionStatus::Starting | SessionStatus::Working | SessionStatus::NeedsAttention
        );
        return (record.pi_session_file, is_working, false);
    }
    let archived = core
        .store
        .call(move |db| axo_store::read_archived_sessions(db))
        .await
        .ok()
        .and_then(|rows| rows.into_iter().find(|r| r.id == session_id));
    match archived {
        Some(rec) => (rec.pi_session_file, false, true),
        None => (None, false, true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axo_protocol::new_uuid_v4;
    use serde_json::json;

    #[test]
    fn transcript_inspector_tracks_receipts_replies_steers_and_later_turns() {
        let path = std::env::temp_dir().join(format!(
            "axo-managed-transcript-{}.jsonl",
            new_uuid_v4().unwrap()
        ));
        let lines = [
            json!({"type":"session","version":3,"id":"s1"}),
            json!({"type":"custom","id":"r1","customType":"axo.command","data":{"commandId":"cmd-1"}}),
            json!({"type":"message","id":"u1","message":{"role":"user","content":[{"type":"text","text":"first"}]}}),
            json!({"type":"custom","id":"r2","customType":"axo.command","data":{"commandId":"cmd-steer"}}),
            json!({"type":"message","id":"u2","message":{"role":"user","content":[{"type":"text","text":"steer"}]}}),
            json!({"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"combined reply"}]}}),
            json!({"type":"custom","id":"r3","customType":"axo.command","data":{"commandId":"cmd-2"}}),
            json!({"type":"message","id":"u3","message":{"role":"user","content":[{"type":"text","text":"second"}]}}),
        ];
        let body = lines
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n{partial-truncated-line";
        std::fs::write(&path, body).unwrap();

        let summary = inspect_transcript(
            &path,
            &HashMap::from([("cmd-steer".to_owned(), Delivery::Steer)]),
        );
        std::fs::remove_file(&path).unwrap();

        assert_eq!(
            summary.commands.get("cmd-1"),
            Some(&CommandTurnEvidence {
                last_assistant_text: Some("combined reply".to_owned()),
                followed_by_later_turn: true,
            })
        );
        assert_eq!(
            summary.commands.get("cmd-steer"),
            Some(&CommandTurnEvidence {
                last_assistant_text: Some("combined reply".to_owned()),
                followed_by_later_turn: true,
            })
        );
        assert_eq!(
            summary.commands.get("cmd-2"),
            Some(&CommandTurnEvidence {
                last_assistant_text: None,
                followed_by_later_turn: false,
            })
        );
    }
}
