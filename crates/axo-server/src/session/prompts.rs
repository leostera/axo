//! Prompting a Session's Pi through its bridge, from a person away from the Mac or from another
//! Session's agent (RFD0015), and keeping agents that prompt agents from running away.
//!
//! Every prompt goes to Pi as the bridge's structured `send` command on the Pi's link, so it never
//! mixes with what someone is typing in the pane. A Pi still starting cannot take one: the prompt
//! waits in its Session's task and is sent when the bridge binds.

use std::collections::VecDeque;
use std::fmt;
use std::io;
use std::time::{Duration, Instant};

use axo_agent::{AgentCommands, CommandResult, QueuedDelivery, RejectReason};
use axo_ipc::peer::Peer;
use axo_managed_agents::Principal;
use axo_protocol::SessionId;
use axo_protocol::asset::FetchedAttachment;
use axo_protocol::commands::{CommandId, StopTarget};
use axo_protocol::rpc::{PromptDelivery, PromptSession, PromptText};
use tokio::sync::oneshot;

/// A starting Pi holds at most this many prompts; more are refused until it is up.
pub(crate) const MAX_QUEUED_PI_PROMPTS: usize = 8;
/// How long an agent's prompt waits for a starting Pi to take it before the answer says it is
/// still queued: as long as a client's prompt waits for a starting Pi.
pub(crate) const QUEUED_PROMPT_WAIT: Duration = Duration::from_secs(4);
/// Prompts one Session's agent may send per [`RATE_WINDOW`], to anyone and to itself. Every local
/// program that is neither Axo.app nor a Session's agent shares one such allowance.
const MAX_AGENT_PROMPTS_PER_WINDOW: usize = 30;
const MAX_SELF_PROMPTS_PER_WINDOW: usize = 10;
pub(crate) const RATE_WINDOW: Duration = Duration::from_secs(60);
/// How long a prompt waits for Pi to answer on its bridge.
pub(crate) const PROMPT_ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

/// A prompt for Pi: what it says, how a working Pi takes it, and a client's command id.
#[derive(Clone, Debug)]
pub(crate) struct Prompt {
    pub(crate) text: String,
    pub(crate) delivery: PromptDelivery,
    pub(crate) command_id: Option<CommandId>,
    pub(crate) attachments: Vec<FetchedAttachment>,
}

/// Who sent a prompt (RFD0073), decided once where it enters axod and never taken from the
/// request alone: only the person's own clients send a prompt that reaches Pi unlabelled.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Origin {
    /// Axo.app on this Mac, or the account through the relay.
    Person,
    /// The agent of this Session.
    Session(SessionId),
    /// Any other program on the socket: a script, a CLI outside a Session, an agent's shell.
    LocalProgram,
}

impl Origin {
    /// Derives prompt provenance from a managed-agents [`Principal`] (RFD0101).
    pub(crate) fn from_principal(principal: &Principal) -> Self {
        match principal {
            Principal::Person => Self::Person,
            Principal::Session { session_id } => SessionId::parse(session_id)
                .map_or(Self::LocalProgram, Self::Session),
            Principal::LocalUser | Principal::Remote { .. } | Principal::RemoteOwner { .. } => {
                Self::LocalProgram
            }
        }
    }

    /// The origin of a local `axo.session.prompt` from `peer`, which runs in `caller`'s Session
    /// if any: that Session, which a sender it names must be; else the person only if `peer` is
    /// the signed Axo.app. Anything else is a local program, whatever it claims.
    pub(crate) fn of_local_request(
        from_session_id: Option<SessionId>,
        peer: &Peer,
        caller: Option<SessionId>,
    ) -> Result<Self, PromptError> {
        if let Some(named) = from_session_id
            && caller != Some(named)
        {
            return Err(PromptError::NotThatSession);
        }
        let principal = crate::callers::local_principal(peer, caller);
        Ok(Self::from_principal(&principal))
    }

    /// Whose allowance a prompt from here uses; the person has no limit.
    fn sender(self) -> Option<Sender> {
        match self {
            Self::Person => None,
            Self::Session(id) => Some(Sender::Session(id)),
            Self::LocalProgram => Some(Sender::LocalProgram),
        }
    }
}

impl fmt::Display for Origin {
    /// As logged in `from_session_id=`.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Person => formatter.write_str("person"),
            Self::Session(id) => write!(formatter, "{id}"),
            Self::LocalProgram => formatter.write_str("local_program"),
        }
    }
}

/// A prompt on its way to a Session's Pi, with who sent it.
#[derive(Debug)]
pub(crate) struct Outgoing {
    pub(crate) session_id: SessionId,
    pub(crate) text: PromptText,
    pub(crate) delivery: PromptDelivery,
    pub(crate) origin: Origin,
}

impl Outgoing {
    /// A local `axo.session.prompt` from `peer`, which runs in `caller`'s Session if any.
    pub(crate) fn from_local(
        request: PromptSession,
        peer: &Peer,
        caller: Option<SessionId>,
    ) -> Result<Self, PromptError> {
        Ok(Self {
            session_id: request.session_id,
            text: request.text,
            delivery: request.delivery,
            origin: Origin::of_local_request(request.from_session_id, peer, caller)?,
        })
    }
}

/// Whose allowance a prompt uses.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum Sender {
    Session(SessionId),
    LocalProgram,
}

/// What each sender has sent, for rate limits.
#[derive(Default)]
pub(crate) struct PromptProvenance {
    /// When each sender sent prompts in the last window, and whether to itself.
    sent: std::collections::HashMap<Sender, VecDeque<(Instant, bool)>>,
}

impl PromptProvenance {
    pub(crate) fn forget(&mut self, session_id: SessionId) {
        self.sent.remove(&Sender::Session(session_id));
    }

    /// Counts a prompt from `origin` to `target`, unless it is the person's, which has no limit.
    pub(crate) fn admit_from(
        &mut self,
        origin: Origin,
        target: SessionId,
        now: Instant,
    ) -> Result<Option<Admitted>, PromptError> {
        let Some(sender) = origin.sender() else {
            return Ok(None);
        };
        let to_self = origin == Origin::Session(target);
        self.admit(sender, to_self, now).map(Some)
    }

    /// Counts one prompt from `from` against its limits, or refuses it. The count stands unless
    /// the prompt is then definitely not taken: see [`Self::refund`].
    pub(crate) fn admit(
        &mut self,
        from: Sender,
        to_self: bool,
        now: Instant,
    ) -> Result<Admitted, PromptError> {
        let sent = self.sent.entry(from).or_default();
        while sent
            .front()
            .is_some_and(|(at, _)| now.duration_since(*at) >= RATE_WINDOW)
        {
            sent.pop_front();
        }
        let to_self_count = sent.iter().filter(|(_, own)| *own).count();
        if sent.len() >= MAX_AGENT_PROMPTS_PER_WINDOW
            || (to_self && to_self_count >= MAX_SELF_PROMPTS_PER_WINDOW)
        {
            return Err(PromptError::RateLimited);
        }
        sent.push_back((now, to_self));
        Ok(Admitted {
            from,
            at: now,
            to_self,
        })
    }

    /// Takes back the count of a prompt that was definitely not taken (refused as busy, queue
    /// full, no Pi): only prompts that may have reached an agent count against the sender.
    pub(crate) fn refund(&mut self, admitted: Admitted) {
        let Some(sent) = self.sent.get_mut(&admitted.from) else {
            return;
        };
        if let Some(index) = sent
            .iter()
            .rposition(|entry| *entry == (admitted.at, admitted.to_self))
        {
            sent.remove(index);
        }
    }
}

/// One prompt counted against its sender's limits, until refunded.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Admitted {
    from: Sender,
    at: Instant,
    to_self: bool,
}

/// A prompt waiting for its Pi to come up, and whoever waits to hear what became of it. Every
/// way it can leave the queue tells them: delivered, refused, or dropped with its Pi (in `Drop`,
/// so no path that clears a queue can lose one silently).
pub(crate) struct QueuedPrompt {
    prompt: Prompt,
    target: SessionId,
    receipt: Option<oneshot::Sender<Result<(), PromptError>>>,
}

/// What became of a queued prompt.
pub(crate) type Receipt = oneshot::Receiver<Result<(), PromptError>>;

impl QueuedPrompt {
    pub(crate) fn new(prompt: Prompt, target: SessionId) -> (Self, Receipt) {
        let (receipt, outcome) = oneshot::channel();
        (
            Self {
                prompt,
                target,
                receipt: Some(receipt),
            },
            outcome,
        )
    }

    /// Sends it on `link`, oldest first, and tells whoever waits.
    pub(crate) async fn deliver(mut self, link: &AgentCommands) {
        let sent = send(link, &self.prompt).await;
        if let Err(error) = &sent {
            log::warn!(
                "event=session.pi_prompt_lost session_id={} reason={}",
                self.target,
                refusal(error)
            );
        }
        if let Some(receipt) = self.receipt.take() {
            let _ = receipt.send(sent);
        }
    }
}

impl Drop for QueuedPrompt {
    fn drop(&mut self) {
        if let Some(receipt) = self.receipt.take() {
            log::warn!(
                "event=session.pi_prompt_dropped session_id={} reason=pi_stopped",
                self.target
            );
            let _ = receipt.send(Err(PromptError::Dropped));
        }
    }
}

/// Why a prompt was not delivered.
#[derive(Debug)]
pub(crate) enum PromptError {
    /// Empty, too long, or naming a Session that is not open.
    Invalid(&'static str),
    /// The Session has no running Pi.
    NoPi,
    RateLimited,
    /// `turn` delivery, and Pi is working.
    Busy,
    /// A starting Pi already holds [`MAX_QUEUED_PI_PROMPTS`].
    QueueFull,
    /// Pi refused or could not be reached.
    Unavailable(String),
    /// It waited for a Pi that stopped, or failed to start, before taking it.
    Dropped,
    /// It names a sending Session its caller does not run in (RFD0073).
    NotThatSession,
}

impl PromptError {
    /// Whether the prompt certainly reached no agent: refused before or by Pi. `Unavailable`
    /// may have reached it (a lost answer), so it is not.
    pub(crate) fn not_taken(&self) -> bool {
        matches!(
            self,
            Self::Invalid(_)
                | Self::NoPi
                | Self::RateLimited
                | Self::Busy
                | Self::QueueFull
                | Self::Dropped
                | Self::NotThatSession
        )
    }
}

impl fmt::Display for PromptError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(message) => formatter.write_str(message),
            Self::NoPi => formatter.write_str("Pi is not running in that Session"),
            Self::RateLimited => write!(
                formatter,
                "rate limited: at most {MAX_AGENT_PROMPTS_PER_WINDOW} prompts a minute, \
                 {MAX_SELF_PROMPTS_PER_WINDOW} to the agent's own Session"
            ),
            Self::Busy => formatter.write_str("Pi is working; use steer or followUp delivery"),
            Self::QueueFull => {
                formatter.write_str("Pi is still starting and already has prompts waiting")
            }
            Self::Unavailable(reason) => write!(formatter, "Pi did not take the prompt: {reason}"),
            Self::Dropped => formatter.write_str("Pi stopped before it took the prompt"),
            Self::NotThatSession => formatter.write_str(
                "a Session acts only as itself: this caller does not run in the sending Session",
            ),
        }
    }
}

impl From<PromptError> for io::Error {
    fn from(error: PromptError) -> Self {
        let kind = match error {
            PromptError::Invalid(_) => io::ErrorKind::InvalidInput,
            PromptError::NotThatSession => io::ErrorKind::PermissionDenied,
            PromptError::NoPi => io::ErrorKind::NotFound,
            PromptError::RateLimited | PromptError::QueueFull => io::ErrorKind::WouldBlock,
            PromptError::Busy => io::ErrorKind::ResourceBusy,
            PromptError::Unavailable(_) | PromptError::Dropped => io::ErrorKind::Other,
        };
        io::Error::new(kind, error.to_string())
    }
}

/// A prompt says something: words, or attachments alone (RFD0030). Its length is bounded by
/// [`PromptText`] where it was parsed.
pub(crate) fn check_prompt(
    text: &PromptText,
    attachments: &[FetchedAttachment],
) -> Result<(), PromptError> {
    if text.is_blank() && attachments.is_empty() {
        return Err(PromptError::Invalid("a prompt says something"));
    }
    Ok(())
}

pub(crate) fn still_starting() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "Pi is still starting")
}

/// Sends `prompt` on `link` and waits for Pi's answer. With a `command_id`, pi-axo takes the
/// prompt at most once, with a receipt (RFD0024).
pub(crate) async fn send(link: &AgentCommands, prompt: &Prompt) -> Result<(), PromptError> {
    let delivery = match prompt.delivery {
        PromptDelivery::Steer => Some(QueuedDelivery::Steer),
        PromptDelivery::FollowUp => Some(QueuedDelivery::FollowUp),
        PromptDelivery::Interrupt => Some(QueuedDelivery::Interrupt),
        PromptDelivery::Turn => Some(QueuedDelivery::Turn),
    };
    match link
        .send_message(
            &prompt.text,
            delivery,
            prompt.command_id.as_ref(),
            &prompt.attachments,
            PROMPT_ANSWER_TIMEOUT,
        )
        .await
    {
        Ok(CommandResult::Accepted) => Ok(()),
        Ok(CommandResult::Rejected(RejectReason::Busy)) => Err(PromptError::Busy),
        Ok(CommandResult::Rejected(reason)) => Err(PromptError::Unavailable(
            format!("{reason:?}").to_lowercase(),
        )),
        Err(error) => Err(PromptError::Unavailable(error.to_string())),
    }
}

/// Whether the run `stop` names was running and is stopping.
pub(crate) async fn stop(link: &AgentCommands, stop: &StopTarget) -> Result<bool, PromptError> {
    match link.stop_turn(stop.clone(), PROMPT_ANSWER_TIMEOUT).await {
        Ok(CommandResult::Accepted) => Ok(true),
        Ok(CommandResult::Rejected(RejectReason::Idle)) => Ok(false),
        Ok(CommandResult::Rejected(reason)) => Err(PromptError::Unavailable(
            format!("{reason:?}").to_lowercase(),
        )),
        Err(error) => Err(PromptError::Unavailable(error.to_string())),
    }
}

/// Stops whatever turn is currently running without touching queued prompts (RFD0101).
pub(crate) async fn cancel(link: &AgentCommands) -> Result<bool, PromptError> {
    match link.cancel_turn(PROMPT_ANSWER_TIMEOUT).await {
        Ok(CommandResult::Accepted) => Ok(true),
        Ok(CommandResult::Rejected(RejectReason::Idle)) => Ok(false),
        Ok(CommandResult::Rejected(reason)) => Err(PromptError::Unavailable(
            format!("{reason:?}").to_lowercase(),
        )),
        Err(error) => Err(PromptError::Unavailable(error.to_string())),
    }
}

pub(crate) fn refusal(error: &PromptError) -> &'static str {
    match error {
        PromptError::Invalid(_) => "invalid",
        PromptError::NoPi => "no_pi",
        PromptError::RateLimited => "rate_limited",
        PromptError::Busy => "busy",
        PromptError::QueueFull => "queue_full",
        PromptError::Unavailable(_) => "unavailable",
        PromptError::Dropped => "dropped",
        PromptError::NotThatSession => "not_that_session",
    }
}

pub(crate) fn log_prompt(target: SessionId, from: Origin, delivery: PromptDelivery, outcome: &str) {
    log::info!(
        "event=session.prompt target_session_id={target} from_session_id={from} delivery={delivery:?} outcome={outcome}"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_may_prompt_others_and_itself_within_its_limits() {
        let mut provenance = PromptProvenance::default();
        let (me, other) = (
            Sender::Session(SessionId::from_u128(1)),
            Sender::Session(SessionId::from_u128(2)),
        );
        let now = Instant::now();
        for _ in 0..MAX_SELF_PROMPTS_PER_WINDOW {
            provenance.admit(me, true, now).unwrap();
        }
        assert!(matches!(
            provenance.admit(me, true, now),
            Err(PromptError::RateLimited)
        ));
        for _ in MAX_SELF_PROMPTS_PER_WINDOW..MAX_AGENT_PROMPTS_PER_WINDOW {
            provenance.admit(me, false, now).unwrap();
        }
        assert!(matches!(
            provenance.admit(me, false, now),
            Err(PromptError::RateLimited)
        ));
        provenance.admit(other, false, now).unwrap();
        provenance.admit(me, false, now + RATE_WINDOW).unwrap();
    }

    #[test]
    fn a_prompt_definitely_not_taken_does_not_count_against_its_sender() {
        let mut provenance = PromptProvenance::default();
        let me = Sender::Session(SessionId::from_u128(1));
        let now = Instant::now();
        // An interval timer refused as busy every tick never uses up its agent's prompts.
        for _ in 0..MAX_AGENT_PROMPTS_PER_WINDOW * 2 {
            let admitted = provenance.admit(me, true, now).unwrap();
            provenance.refund(admitted);
        }
        for _ in 0..MAX_SELF_PROMPTS_PER_WINDOW {
            provenance.admit(me, true, now).unwrap();
        }
        assert!(matches!(
            provenance.admit(me, true, now),
            Err(PromptError::RateLimited)
        ));
    }

    #[test]
    fn a_prompt_has_text_or_attachments() {
        let text = |text: &str| PromptText::parse(text.to_owned()).unwrap();
        assert!(check_prompt(&text("hello"), &[]).is_ok());
        assert!(check_prompt(&text(" \n"), &[]).is_err());
    }

    #[test]
    fn only_axo_app_speaks_for_the_person_on_the_socket() {
        let unverified = Peer::default();
        assert_eq!(
            Origin::of_local_request(None, &unverified, None).unwrap(),
            Origin::LocalProgram
        );
        // The account's calls never come as a local request; were one to, it is not the person.
        assert_eq!(
            Origin::of_local_request(None, &Peer::Relay, None).unwrap(),
            Origin::LocalProgram
        );
    }

    #[test]
    fn origin_derives_from_principal() {
        let me = SessionId::from_u128(42);
        assert_eq!(Origin::from_principal(&Principal::Person), Origin::Person);
        assert_eq!(
            Origin::from_principal(&Principal::LocalUser),
            Origin::LocalProgram
        );
        assert_eq!(
            Origin::from_principal(&Principal::Session {
                session_id: me.to_string(),
            }),
            Origin::Session(me)
        );
        assert_eq!(
            Origin::from_principal(&Principal::Remote {
                account_id: "acct_1".to_owned(),
                client_id: "mcpfs".to_owned(),
            }),
            Origin::LocalProgram
        );
    }

    #[test]
    fn a_caller_sends_only_as_the_session_it_runs_in() {
        let (me, other) = (SessionId::from_u128(1), SessionId::from_u128(2));
        let peer = Peer::default();
        let origin = |named, caller| Origin::of_local_request(named, &peer, caller);
        assert_eq!(origin(Some(me), Some(me)).unwrap(), Origin::Session(me));
        assert_eq!(
            origin(None, Some(me)).unwrap(),
            Origin::Session(me),
            "a Session's tool that names no sender still sends as it"
        );
        assert!(matches!(
            origin(Some(other), Some(me)),
            Err(PromptError::NotThatSession)
        ));
        assert!(matches!(
            origin(Some(me), None),
            Err(PromptError::NotThatSession)
        ));
    }

    #[test]
    fn local_programs_share_one_allowance_and_the_person_has_none() {
        let mut provenance = PromptProvenance::default();
        let (target, now) = (SessionId::from_u128(1), Instant::now());
        for _ in 0..MAX_AGENT_PROMPTS_PER_WINDOW {
            provenance
                .admit_from(Origin::LocalProgram, target, now)
                .unwrap();
        }
        assert!(matches!(
            provenance.admit_from(Origin::LocalProgram, target, now),
            Err(PromptError::RateLimited)
        ));
        assert!(matches!(
            provenance.admit_from(Origin::Person, target, now),
            Ok(None)
        ));
    }
}
