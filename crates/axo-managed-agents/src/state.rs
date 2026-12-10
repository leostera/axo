//! Pure state machine for submissions, delivery planning, cancel targeting, and idempotency (§5–§8).

use crate::errors::{ErrorCode, ManagedError};
use crate::ids::Fingerprint;
use crate::types::{AgentStatus, Delivery, SubmissionState};

/// Whether a submission state transition is legal under §4.2.
///
/// Terminal states (`Completed`, `Cancelled`, `Failed`, `Dropped`) are strictly immutable.
pub const fn can_transition(from: SubmissionState, to: SubmissionState) -> bool {
    match (from, to) {
        (SubmissionState::Queued, SubmissionState::Running)
        | (SubmissionState::Queued, SubmissionState::Cancelled)
        | (SubmissionState::Queued, SubmissionState::Dropped)
        | (SubmissionState::Running, SubmissionState::Completed)
        | (SubmissionState::Running, SubmissionState::Cancelled)
        | (SubmissionState::Running, SubmissionState::Failed) => true,
        _ => false,
    }
}

/// Validates a transition, returning `to` if allowed or a descriptive error if forbidden.
pub fn transition(
    from: SubmissionState,
    to: SubmissionState,
) -> Result<SubmissionState, ManagedError> {
    if can_transition(from, to) {
        Ok(to)
    } else {
        Err(ManagedError::new(
            ErrorCode::Internal,
            format!("illegal submission transition: {from} -> {to}"),
        ))
    }
}

/// How an accepted or refused `agents_prompt` call should proceed (§5.4, §6).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeliveryDecision {
    /// Start a new turn immediately (agent is idle).
    StartNow,
    /// Append to the agent's follow-up queue (agent is busy, delivery is `followUp`).
    QueueFollowUp,
    /// Join the running turn (agent is busy, delivery is `steer`).
    JoinRunningTurn,
    /// Cancel the running turn and start ahead of queued follow-ups (delivery is `interrupt`).
    InterruptAndStart,
    /// Refuse without recording a submission in the ledger (§5.4).
    Refuse(ErrorCode),
}

/// Computes the §6 delivery decision for a prompt whose harness supports `delivery`.
pub const fn plan_delivery(
    agent_status: AgentStatus,
    queued_count: usize,
    queue_capacity: usize,
    delivery: Delivery,
) -> DeliveryDecision {
    match agent_status {
        AgentStatus::Archived => DeliveryDecision::Refuse(ErrorCode::Archived),
        AgentStatus::Starting | AgentStatus::Unavailable => {
            DeliveryDecision::Refuse(ErrorCode::AgentUnavailable)
        }
        AgentStatus::Idle => DeliveryDecision::StartNow,
        AgentStatus::Working | AgentStatus::InputRequired => match delivery {
            Delivery::Turn => DeliveryDecision::Refuse(ErrorCode::Busy),
            Delivery::FollowUp => {
                if queued_count >= queue_capacity {
                    DeliveryDecision::Refuse(ErrorCode::Busy)
                } else {
                    DeliveryDecision::QueueFollowUp
                }
            }
            Delivery::Steer => DeliveryDecision::JoinRunningTurn,
            Delivery::Interrupt => DeliveryDecision::InterruptAndStart,
        },
    }
}

/// What `agents_cancel` should do for a named submission (§5.7).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CancelAction {
    /// Stop the running turn carrying this submission (`stopped: true`, ends `cancelled`).
    StopRunningTurn,
    /// Remove from the queue and record a cancellation tombstone (`stopped: true`, ends `cancelled`).
    DequeueAndTombstone,
    /// Submission is already terminal: do nothing (`stopped: false`, never stop a newer turn).
    NoOpTerminal,
}

pub const fn plan_cancel(state: SubmissionState) -> CancelAction {
    match state {
        SubmissionState::Running => CancelAction::StopRunningTurn,
        SubmissionState::Queued => CancelAction::DequeueAndTombstone,
        SubmissionState::Completed
        | SubmissionState::Cancelled
        | SubmissionState::Failed
        | SubmissionState::Dropped => CancelAction::NoOpTerminal,
    }
}

/// Result of comparing an incoming keyed request's fingerprint with an existing ledger entry (§7).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IdempotencyResolution {
    Replay,
    Conflict,
}

pub fn resolve_idempotency(
    existing: &Fingerprint,
    incoming: &Fingerprint,
) -> IdempotencyResolution {
    if existing == incoming {
        IdempotencyResolution::Replay
    } else {
        IdempotencyResolution::Conflict
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_states_are_strictly_immutable_across_all_pairs() {
        for from in SubmissionState::ALL {
            for to in SubmissionState::ALL {
                if from.is_terminal() {
                    assert!(
                        !can_transition(from, to),
                        "terminal state {from} must never transition to {to}"
                    );
                    assert!(transition(from, to).is_err());
                }
            }
        }
        assert!(can_transition(
            SubmissionState::Queued,
            SubmissionState::Running
        ));
        assert!(can_transition(
            SubmissionState::Queued,
            SubmissionState::Cancelled
        ));
        assert!(can_transition(
            SubmissionState::Queued,
            SubmissionState::Dropped
        ));
        assert!(!can_transition(
            SubmissionState::Queued,
            SubmissionState::Completed
        ));
        assert!(!can_transition(
            SubmissionState::Running,
            SubmissionState::Queued
        ));
        assert!(!can_transition(
            SubmissionState::Running,
            SubmissionState::Dropped
        ));
        assert!(can_transition(
            SubmissionState::Running,
            SubmissionState::Completed
        ));
        assert!(can_transition(
            SubmissionState::Running,
            SubmissionState::Cancelled
        ));
        assert!(can_transition(
            SubmissionState::Running,
            SubmissionState::Failed
        ));
    }

    #[test]
    fn delivery_planning_covers_all_statuses_and_modes() {
        for delivery in Delivery::ALL {
            assert_eq!(
                plan_delivery(AgentStatus::Archived, 0, 32, delivery),
                DeliveryDecision::Refuse(ErrorCode::Archived)
            );
            assert_eq!(
                plan_delivery(AgentStatus::Starting, 0, 32, delivery),
                DeliveryDecision::Refuse(ErrorCode::AgentUnavailable)
            );
            assert_eq!(
                plan_delivery(AgentStatus::Unavailable, 0, 32, delivery),
                DeliveryDecision::Refuse(ErrorCode::AgentUnavailable)
            );
            assert_eq!(
                plan_delivery(AgentStatus::Idle, 0, 32, delivery),
                DeliveryDecision::StartNow
            );
        }

        for busy in [AgentStatus::Working, AgentStatus::InputRequired] {
            assert_eq!(
                plan_delivery(busy, 0, 32, Delivery::Turn),
                DeliveryDecision::Refuse(ErrorCode::Busy)
            );
            assert_eq!(
                plan_delivery(busy, 0, 32, Delivery::FollowUp),
                DeliveryDecision::QueueFollowUp
            );
            assert_eq!(
                plan_delivery(busy, 32, 32, Delivery::FollowUp),
                DeliveryDecision::Refuse(ErrorCode::Busy)
            );
            assert_eq!(
                plan_delivery(busy, 0, 32, Delivery::Steer),
                DeliveryDecision::JoinRunningTurn
            );
            assert_eq!(
                plan_delivery(busy, 32, 32, Delivery::Interrupt),
                DeliveryDecision::InterruptAndStart
            );
        }
    }

    #[test]
    fn cancel_on_terminal_submission_never_stops_anything() {
        for state in SubmissionState::ALL {
            let action = plan_cancel(state);
            if state.is_terminal() {
                assert_eq!(action, CancelAction::NoOpTerminal);
            }
        }
        assert_eq!(
            plan_cancel(SubmissionState::Queued),
            CancelAction::DequeueAndTombstone
        );
        assert_eq!(
            plan_cancel(SubmissionState::Running),
            CancelAction::StopRunningTurn
        );
    }
}
