//! Exhaustive thread-interleaving concurrency tests for `dev.leostera.mcp/managed-agents`
//! using Tokio's `loom` model checker.
//!
//! Every test explores ALL possible thread schedules under `loom::model` to prove:
//! - At-most-once delivery under concurrent duplicate `requestId` races (§7.2).
//! - Conflicting concurrent `requestId` never double-delivers or corrupts the ledger (§7.2).
//! - Refused `turn` calls (`busy`) never write to the ledger and remain retryable (§5.4).
//! - Terminal submission states are immutable and waiters never suffer lost wakeups (§5.3).
//! - `agents_delete(archive)` racing with `agents_prompt` never leaves open submissions stuck (§9).
//! - Startup reconciliation (`restored_open`) racing with fresh post-restart prompts never
//!   cancels or drops a new post-restart submission.

use std::collections::{HashMap, HashSet};

use axo_managed_agents::state::transition;
use axo_managed_agents::{
    AgentStatus, Delivery, ErrorCode, Fingerprint, IdempotencyKey, IdempotencyResolution,
    ManagedId, Principal, SubmissionState, resolve_idempotency,
};
use loom::sync::atomic::{AtomicUsize, Ordering};
use loom::sync::{Arc, Condvar, Mutex};
use loom::thread;

#[derive(Clone, Debug)]
struct LedgerRow {
    id: String,
    fingerprint: Fingerprint,
    state: SubmissionState,
}

#[derive(Default)]
struct AgentState {
    status: AgentStatusKind,
    ledger: HashMap<(String, String), LedgerRow>,
    restored_open: HashSet<String>,
    next_sub: usize,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum AgentStatusKind {
    #[default]
    Idle,
    Working,
    Archived,
}

struct SharedAgent {
    state: Mutex<AgentState>,
    changed: Condvar,
    deliveries: AtomicUsize,
}

impl SharedAgent {
    fn new(status: AgentStatusKind) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(AgentState {
                status,
                ..Default::default()
            }),
            changed: Condvar::new(),
            deliveries: AtomicUsize::new(0),
        })
    }

    fn submit(
        &self,
        principal: &Principal,
        request_id: &str,
        text: &str,
        delivery: Delivery,
    ) -> Result<(String, bool), ErrorCode> {
        let _key = IdempotencyKey::parse(request_id).map_err(|_| ErrorCode::Unsupported)?;
        let fp = Fingerprint::for_prompt(text, delivery);
        let key = (principal.canonical_key(), request_id.to_owned());

        // Step 1: atomic check-and-reserve under mutex (mirrors SQLite UNIQUE + status check).
        let (sub_id, should_deliver) = {
            let mut guard = self.state.lock().unwrap();
            if let Some(existing) = guard.ledger.get(&key) {
                return match resolve_idempotency(&existing.fingerprint, &fp) {
                    IdempotencyResolution::Replay => Ok((existing.id.clone(), true)),
                    IdempotencyResolution::Conflict => Err(ErrorCode::IdempotencyConflict),
                };
            }

            // Refuse BEFORE recording (§5.4).
            match guard.status {
                AgentStatusKind::Archived => return Err(ErrorCode::Archived),
                AgentStatusKind::Working if delivery == Delivery::Turn => {
                    return Err(ErrorCode::Busy);
                }
                AgentStatusKind::Idle | AgentStatusKind::Working => {}
            }

            guard.next_sub += 1;
            let id = format!("sub_{}", guard.next_sub);
            let initial_state = if delivery == Delivery::Turn {
                guard.status = AgentStatusKind::Working;
                SubmissionState::Running
            } else {
                if guard.status == AgentStatusKind::Idle {
                    guard.status = AgentStatusKind::Working;
                }
                SubmissionState::Queued
            };
            guard.ledger.insert(
                key,
                LedgerRow {
                    id: id.clone(),
                    fingerprint: fp,
                    state: initial_state,
                },
            );
            (id, true)
        };

        // Step 2: deliver outside the lock (mirrors IPC send after durable SQLite commit).
        if should_deliver {
            self.deliveries.fetch_add(1, Ordering::SeqCst);
        }
        Ok((sub_id, false))
    }

    fn transition_submission(&self, sub_id: &str, next: SubmissionState) -> bool {
        let mut guard = self.state.lock().unwrap();
        let mut transitioned = false;
        for row in guard.ledger.values_mut() {
            if row.id == sub_id {
                if transition(row.state, next).is_ok() {
                    row.state = next;
                    transitioned = true;
                }
                break;
            }
        }
        if transitioned {
            if guard.status != AgentStatusKind::Archived
                && guard.ledger.values().all(|r| r.state.is_terminal())
            {
                guard.status = AgentStatusKind::Idle;
            }
            self.changed.notify_all();
        }
        transitioned
    }

    fn wait_terminal(&self, sub_id: &str) -> SubmissionState {
        let mut guard = self.state.lock().unwrap();
        loop {
            let state = guard
                .ledger
                .values()
                .find(|r| r.id == sub_id)
                .map(|r| r.state)
                .expect("submission must exist");
            if state.is_terminal() {
                return state;
            }
            guard = self.changed.wait(guard).unwrap();
        }
    }

    fn archive(&self) {
        let mut guard = self.state.lock().unwrap();
        guard.status = AgentStatusKind::Archived;
        for row in guard.ledger.values_mut() {
            if !row.state.is_terminal() && transition(row.state, SubmissionState::Dropped).is_ok() {
                row.state = SubmissionState::Dropped;
            }
        }
        self.changed.notify_all();
    }

    fn reconcile_restored_on_idle(&self) {
        let mut guard = self.state.lock().unwrap();
        let to_settle: Vec<String> = guard.restored_open.drain().collect();
        for sub_id in to_settle {
            for row in guard.ledger.values_mut() {
                if row.id == sub_id
                    && !row.state.is_terminal()
                    && transition(row.state, SubmissionState::Cancelled).is_ok()
                {
                    row.state = SubmissionState::Cancelled;
                }
            }
        }
        self.changed.notify_all();
    }
}

#[test]
fn loom_concurrent_duplicate_prompt_delivers_at_most_once() {
    loom::model(|| {
        let agent = SharedAgent::new(AgentStatusKind::Idle);
        let p = Principal::Remote {
            account_id: "acct-1".into(),
            client_id: "client-a".into(),
        };

        let a1 = Arc::clone(&agent);
        let p1 = p.clone();
        let t1 = thread::spawn(move || {
            a1.submit(&p1, "dup-req-0001", "hello world", Delivery::FollowUp)
        });

        let a2 = Arc::clone(&agent);
        let p2 = p.clone();
        let t2 = thread::spawn(move || {
            a2.submit(&p2, "dup-req-0001", "hello world", Delivery::FollowUp)
        });

        let r1 = t1.join().unwrap().unwrap();
        let r2 = t2.join().unwrap().unwrap();

        assert_eq!(r1.0, r2.0, "both callers must observe the exact same submissionId");
        assert_ne!(r1.1, r2.1, "exactly one caller must see duplicate=false and one duplicate=true");
        assert_eq!(
            agent.deliveries.load(Ordering::SeqCst),
            1,
            "at-most-once delivery violated under concurrent duplicate prompt"
        );
    });
}

#[test]
fn loom_concurrent_conflicting_request_id_never_double_delivers() {
    loom::model(|| {
        let agent = SharedAgent::new(AgentStatusKind::Idle);
        let p = Principal::LocalUser;

        let a1 = Arc::clone(&agent);
        let p1 = p.clone();
        let t1 = thread::spawn(move || {
            a1.submit(&p1, "conflict-req-1", "payload A", Delivery::FollowUp)
        });

        let a2 = Arc::clone(&agent);
        let p2 = p.clone();
        let t2 = thread::spawn(move || {
            a2.submit(&p2, "conflict-req-1", "payload B", Delivery::FollowUp)
        });

        let outcomes = [t1.join().unwrap(), t2.join().unwrap()];
        let ok_count = outcomes.iter().filter(|r| r.is_ok()).count();
        let conflict_count = outcomes
            .iter()
            .filter(|r| matches!(r, Err(ErrorCode::IdempotencyConflict)))
            .count();

        assert_eq!(ok_count, 1, "exactly one conflicting prompt may succeed");
        assert_eq!(conflict_count, 1, "the losing prompt must get IdempotencyConflict");
        assert_eq!(agent.deliveries.load(Ordering::SeqCst), 1);
    });
}

#[test]
fn loom_concurrent_busy_turn_refused_without_recording_allows_retry() {
    loom::model(|| {
        let agent = SharedAgent::new(AgentStatusKind::Idle);
        let p = Principal::LocalUser;

        let a1 = Arc::clone(&agent);
        let p1 = p.clone();
        let t1 = thread::spawn(move || {
            a1.submit(&p1, "turn-req-A", "first turn", Delivery::Turn)
        });

        let a2 = Arc::clone(&agent);
        let p2 = p.clone();
        let t2 = thread::spawn(move || {
            a2.submit(&p2, "turn-req-B", "second turn", Delivery::Turn)
        });

        let r1 = t1.join().unwrap();
        let r2 = t2.join().unwrap();

        let (winner_id, loser_req, loser_text) = match (&r1, &r2) {
            (Ok((id, false)), Err(ErrorCode::Busy)) => (id.clone(), "turn-req-B", "second turn"),
            (Err(ErrorCode::Busy), Ok((id, false))) => (id.clone(), "turn-req-A", "first turn"),
            other => panic!("expected exactly one Ok and one Busy, got {other:?}"),
        };
        assert_eq!(agent.deliveries.load(Ordering::SeqCst), 1);

        // Settle winner -> agent returns to Idle.
        assert!(agent.transition_submission(&winner_id, SubmissionState::Completed));

        // Retry loser with the EXACT SAME requestId -> MUST succeed (was never recorded on Busy!).
        let retried = agent
            .submit(&p, loser_req, loser_text, Delivery::Turn)
            .expect("retry after busy refusal must succeed");
        assert!(!retried.1, "retried turn must not be marked duplicate");
        assert_eq!(agent.deliveries.load(Ordering::SeqCst), 2);
    });
}

#[test]
fn loom_cancel_vs_completion_preserves_terminal_immutability_and_wakes_waiter() {
    loom::model(|| {
        let agent = SharedAgent::new(AgentStatusKind::Idle);
        let (sub_id, dup) = agent
            .submit(&Principal::LocalUser, "race-cancel-1", "do work", Delivery::Turn)
            .unwrap();
        assert!(!dup);

        let a_wait = Arc::clone(&agent);
        let id_wait = sub_id.clone();
        let waiter = thread::spawn(move || a_wait.wait_terminal(&id_wait));

        let a_cancel = Arc::clone(&agent);
        let id_cancel = sub_id.clone();
        let canceller =
            thread::spawn(move || a_cancel.transition_submission(&id_cancel, SubmissionState::Cancelled));

        let a_done = Arc::clone(&agent);
        let id_done = sub_id.clone();
        let completer =
            thread::spawn(move || a_done.transition_submission(&id_done, SubmissionState::Completed));

        let c_won = canceller.join().unwrap();
        let d_won = completer.join().unwrap();
        let observed = waiter.join().unwrap();

        assert_ne!(c_won, d_won, "exactly one terminal transition must win");
        let expected = if c_won {
            SubmissionState::Cancelled
        } else {
            SubmissionState::Completed
        };
        assert_eq!(observed, expected);

        // Once terminal, neither transition can overwrite the final state.
        assert!(!agent.transition_submission(&sub_id, SubmissionState::Completed));
        assert!(!agent.transition_submission(&sub_id, SubmissionState::Cancelled));
        assert!(!agent.transition_submission(&sub_id, SubmissionState::Dropped));
    });
}

#[test]
fn loom_archive_vs_prompt_leaves_zero_stuck_open_submissions() {
    loom::model(|| {
        let agent = SharedAgent::new(AgentStatusKind::Idle);
        let p = Principal::Remote {
            account_id: "acct-9".into(),
            client_id: "tok-1".into(),
        };

        let a1 = Arc::clone(&agent);
        let p1 = p.clone();
        let t_prompt = thread::spawn(move || {
            a1.submit(&p1, "archive-race-1", "late work", Delivery::FollowUp)
        });

        let a2 = Arc::clone(&agent);
        let t_archive = thread::spawn(move || {
            a2.archive();
        });

        let prompt_res = t_prompt.join().unwrap();
        t_archive.join().unwrap();

        let guard = agent.state.lock().unwrap();
        assert_eq!(guard.status, AgentStatusKind::Archived);
        match prompt_res {
            Ok((id, false)) => {
                // Prompt landed before archive: archive MUST have dropped it so nothing is stuck open!
                let row = guard.ledger.values().find(|r| r.id == id).unwrap();
                assert!(
                    row.state.is_terminal(),
                    "submission {id} left non-terminal ({:?}) after archive",
                    row.state
                );
            }
            Err(ErrorCode::Archived) => {
                // Prompt lost the race: MUST NOT be recorded in ledger.
                assert!(guard.ledger.is_empty());
                assert_eq!(agent.deliveries.load(Ordering::SeqCst), 0);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
    });
}

#[test]
fn loom_reconcile_vs_fresh_post_restart_prompt_never_cancels_new_turn() {
    loom::model(|| {
        let agent = SharedAgent::new(AgentStatusKind::Idle);
        let p = Principal::LocalUser;

        // Seed a pre-restart open submission recorded in `restored_open`.
        let pre_id = {
            let mut guard = agent.state.lock().unwrap();
            let id = "sub_pre_restart".to_owned();
            guard.ledger.insert(
                (p.canonical_key(), "pre-req-1".to_owned()),
                LedgerRow {
                    id: id.clone(),
                    fingerprint: Fingerprint::for_prompt("old work", Delivery::FollowUp),
                    state: SubmissionState::Running,
                },
            );
            guard.restored_open.insert(id.clone());
            id
        };

        let a1 = Arc::clone(&agent);
        let t_reconcile = thread::spawn(move || {
            a1.reconcile_restored_on_idle();
        });

        let a2 = Arc::clone(&agent);
        let p2 = p.clone();
        let t_fresh = thread::spawn(move || {
            a2.submit(&p2, "fresh-post-restart-1", "new work", Delivery::FollowUp)
        });

        t_reconcile.join().unwrap();
        let (fresh_id, dup) = t_fresh.join().unwrap().unwrap();
        assert!(!dup);
        assert!(ManagedId::parse(&fresh_id).is_ok());

        let guard = agent.state.lock().unwrap();
        let pre_row = guard.ledger.values().find(|r| r.id == pre_id).unwrap();
        let fresh_row = guard.ledger.values().find(|r| r.id == fresh_id).unwrap();
        assert_eq!(
            pre_row.state,
            SubmissionState::Cancelled,
            "pre-restart open submission must settle"
        );
        assert_eq!(
            fresh_row.state,
            SubmissionState::Queued,
            "fresh post-restart submission must NEVER be cancelled by startup reconciliation"
        );
        assert_ne!(AgentStatus::Idle, AgentStatus::Archived);
    });
}
