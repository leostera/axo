//! The questions extension (RFD0029, RFD0034): what agents on this Mac ask the person, waiting
//! for an answer. axod's elicitations.
//!
//! On `axod.sock`, `axo.elicitation.request` asks, as the agent, or as a tool only when the peer
//! is axod's own binary (`axod mcp`, by code signature). An answer comes through the relay
//! (`RelayHost::resolve_elicitation`), where the cloud takes it only from a signed-in person's
//! client, or as `axo.elicitation.resolve` on `axod.sock` from Axo.app alone, by code signature.
//! The first answer taken wins: it removes the elicitation, so any later one finds nothing.
//! Elicitations live in memory: when axod stops, the tool calls waiting on them end too.
//!
//! The rest of axod is a [`QuestionsHost`]: which Sessions are open, where events go, and this
//! Mac's input key. It passes itself to each call, so nothing here holds on to it.

use std::collections::HashMap;
use std::io;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use axo_ipc::Extension;
#[cfg(unix)]
use axo_ipc::peer::{Caller, Signer};
#[cfg(unix)]
use axo_ipc::{Only, TypedMethods};
use axo_protocol::elicitation::{
    Asker, BAD_INPUT, Elicitation, ElicitationAction, ElicitationAnswer, ElicitationContent,
    ElicitationKind, ElicitationOutcome, FormRequest, InputRequest, MAX_INPUT_CHARS,
    MAX_MESSAGE_CHARS, MAX_PENDING, NO_EXPIRY, NOT_A_PERSON, NOT_A_TOOL, NOT_PENDING,
    Pending as Listed, Reply, RequestElicitation, ResolveElicitation, Resolved, TIMEOUT_MS,
    UrlRequest, validate_elicitation_url, validate_form_content, validate_requested_schema,
};
use axo_protocol::rpc::MethodError;
#[cfg(unix)]
use axo_protocol::rpc::method;
use axo_protocol::{Event, SessionId, new_uuid_v4};
#[cfg(unix)]
use jsonrpc_core::IoHandler;
use jsonrpc_core::{Error as RpcError, ErrorCode};
#[cfg(unix)]
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::oneshot;
use zeroize::Zeroizing;

/// What the questions need of the rest of axod.
pub trait QuestionsHost: Send + Sync {
    /// Whether `session` is open on this Mac.
    fn has_session(&self, session: SessionId) -> bool;
    /// Tells every client and the relay.
    fn publish(&self, event: Event);
    /// This Mac's input key, which forms are sealed to; made on first use.
    fn input_key(&self) -> Option<&axo_seal::InputKey>;
    /// Refuses the request being handled unless its caller runs in `session` (RFD0073): an
    /// agent asks only as its own Session.
    fn act_as(&self, session: SessionId) -> Result<(), RpcError>;
}

/// Error codes shared with `@axo/protocol`'s `ELICITATION_ERRORS`, and the limit of the relay's.
pub const TOO_MANY: i64 = -32006;

/// An input request's values by field id, wiped when dropped.
pub type Values = std::collections::BTreeMap<String, Zeroizing<String>>;

/// How one ended, and the values for an accepted input or form request.
struct Settled {
    action: ElicitationAction,
    values: Option<Values>,
    content: Option<ElicitationContent>,
}

impl Settled {
    fn cancelled() -> Self {
        Self {
            action: ElicitationAction::Cancel,
            values: None,
            content: None,
        }
    }
}

/// The person's answer to a question: how it ended, and an accepted form's values.
pub struct Answer {
    pub outcome: ElicitationOutcome,
    pub values: Option<Values>,
}

struct Pending {
    elicitation: Elicitation,
    /// Wakes the asker with how it was settled; whoever settles it first sends it.
    answer: oneshot::Sender<Settled>,
}

/// The elicitations waiting for an answer, by id. Each change is one insert or remove, so the
/// map is never half-written: a panic elsewhere while it was locked leaves it usable, and
/// questions keep being asked, answered and withdrawn.
#[derive(Default)]
struct Elicitations {
    pending: Mutex<HashMap<String, Pending>>,
}

impl Elicitations {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Pending>> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Opens one, and what its asker waits on; `None` when too many wait already.
    fn open(&self, elicitation: Elicitation) -> Option<oneshot::Receiver<Settled>> {
        let mut pending = self.lock();
        if pending.len() >= MAX_PENDING {
            return None;
        }
        let (answer, settled) = oneshot::channel();
        pending.insert(
            elicitation.id.clone(),
            Pending {
                elicitation,
                answer,
            },
        );
        Some(settled)
    }

    /// Ends one with `action` if it still waits; whoever gets it first wins.
    fn settle(&self, id: &str, action: ElicitationAction) -> Option<Elicitation> {
        self.settle_with(
            id,
            Settled {
                action,
                values: None,
                content: None,
            },
        )
    }

    fn settle_with(&self, id: &str, settled: Settled) -> Option<Elicitation> {
        let pending = self.lock().remove(id)?;
        let _ = pending.answer.send(settled);
        Some(pending.elicitation)
    }

    fn get(&self, id: &str) -> Option<Elicitation> {
        self.lock()
            .get(id)
            .map(|pending| pending.elicitation.clone())
    }

    fn pending(&self) -> Vec<Elicitation> {
        let pending = self.lock();
        let mut listed: Vec<Elicitation> = pending
            .values()
            .map(|pending| pending.elicitation.clone())
            .collect();
        listed.sort_by_key(|elicitation| elicitation.created_at);
        listed
    }
}

impl Answer {
    fn to(id: String, settled: Settled) -> Self {
        Self {
            outcome: ElicitationOutcome {
                id,
                action: settled.action,
                content: settled.content,
            },
            values: settled.values,
        }
    }
}

/// The questions waiting on this Mac.
#[derive(Default)]
pub struct Questions {
    pending: Elicitations,
}

impl Questions {
    /// Only agent questions may opt out of the deadline. Computer-use gates stay time bounded.
    pub async fn request(
        &self,
        host: &dyn QuestionsHost,
        request: RequestElicitation,
    ) -> Result<ElicitationOutcome, RpcError> {
        if !host.has_session(request.session_id) {
            return Err(invalid(format!("no open Session {}", request.session_id)));
        }
        let timeout = match request.timeout_ms {
            Some(_) if request.asked_by != Asker::Agent => {
                return Err(invalid("only agent questions can set timeoutMs".into()));
            }
            Some(0) => None,
            ms => Some(Duration::from_millis(
                ms.unwrap_or(TIMEOUT_MS).clamp(1_000, TIMEOUT_MS),
            )),
        };
        if request.requested_schema.is_some() && request.url.is_some() {
            return Err(invalid(
                "elicitation cannot specify both requestedSchema and url".into(),
            ));
        }
        let form = match request.requested_schema {
            Some(schema) => {
                validate_requested_schema(&schema).map_err(invalid)?;
                Some(FormRequest {
                    requested_schema: schema,
                })
            }
            None => None,
        };
        let url = match request.url {
            Some(raw) => {
                let validated = validate_elicitation_url(&raw).map_err(invalid)?;
                Some(UrlRequest { url: validated })
            }
            None => None,
        };
        self.ask_payload(
            host,
            request.session_id,
            request.title.as_deref(),
            &request.message,
            request.asked_by,
            None,
            form,
            url,
            timeout,
        )
        .await
        .map(|answer| answer.outcome)
    }

    /// Asks in `session_id`, which may run on another Mac: the gate asks in the Session of the
    /// script that called it (RFD0028). Clients place the card by Session id, and answer this Mac.
    pub async fn ask(
        &self,
        host: &dyn QuestionsHost,
        session_id: SessionId,
        message: &str,
        asked_by: Asker,
        timeout: Duration,
    ) -> Result<ElicitationOutcome, RpcError> {
        self.ask_with(host, session_id, message, asked_by, None, timeout)
            .await
            .map(|answer| answer.outcome)
    }

    /// Asks, for a form when `input` is given, and waits; an accepted form comes with its values.
    pub async fn ask_with(
        &self,
        host: &dyn QuestionsHost,
        session_id: SessionId,
        message: &str,
        asked_by: Asker,
        input: Option<InputRequest>,
        timeout: Duration,
    ) -> Result<Answer, RpcError> {
        self.ask_payload(
            host,
            session_id,
            None,
            message,
            asked_by,
            input,
            None,
            None,
            Some(timeout),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn ask_payload(
        &self,
        host: &dyn QuestionsHost,
        session_id: SessionId,
        title: Option<&str>,
        message: &str,
        asked_by: Asker,
        input: Option<InputRequest>,
        form: Option<FormRequest>,
        url: Option<UrlRequest>,
        timeout: Option<Duration>,
    ) -> Result<Answer, RpcError> {
        let title = title.map(str::trim);
        if title.is_some_and(|title| {
            title.is_empty()
                || title.encode_utf16().count() > 60
                || title.chars().any(char::is_control)
        }) {
            return Err(invalid(
                "title must be a short, single-line heading of at most 60 characters".into(),
            ));
        }
        let message = message.trim();
        if message.is_empty() || message.chars().count() > MAX_MESSAGE_CHARS {
            return Err(invalid(format!(
                "message must be 1 to {MAX_MESSAGE_CHARS} characters"
            )));
        }
        let kind = if input.is_some() {
            ElicitationKind::Input
        } else if form.is_some() {
            ElicitationKind::Form
        } else if url.is_some() {
            ElicitationKind::Url
        } else {
            ElicitationKind::Confirm
        };
        let now = unix_millis();
        let elicitation = Elicitation {
            id: new_uuid_v4().map_err(internal)?,
            session_id,
            kind,
            asked_by,
            title: title.map(str::to_owned),
            message: message.to_owned(),
            input,
            form,
            url,
            created_at: now,
            expires_at: timeout.map_or(NO_EXPIRY, |duration| expiry(now, duration)),
        };
        let id = elicitation.id.clone();
        // The asker gave up before its question was asked: nobody sees it (RFD0034).
        let cancellation = axo_ipc::cancel::current();
        if cancellation.is_cancelled() {
            log::info!("event=elicitation.withdrawn id={id} reason=asker_gone before=asked");
            return Ok(Answer::to(id, Settled::cancelled()));
        }
        let Some(mut answer) = self.pending.open(elicitation.clone()) else {
            return Err(RpcError {
                code: ErrorCode::ServerError(TOO_MANY),
                message: format!(
                    "{MAX_PENDING} questions are already waiting for the person on this Mac"
                ),
                data: None,
            });
        };
        log::info!(
            "event=elicitation.requested id={id} kind={} asked_by={}",
            match elicitation.kind {
                ElicitationKind::Input => "input",
                ElicitationKind::Form => "form",
                ElicitationKind::Url => "url",
                ElicitationKind::Confirm => "confirm",
            },
            match asked_by {
                Asker::Agent => "agent",
                Asker::ComputerUse => "computer_use",
            }
        );
        let _withdraw_on_drop = PendingQuestion {
            pending: &self.pending,
            host,
            id: id.clone(),
        };
        host.publish(Event::ElicitationRequested { elicitation });
        // Closing a Session also cancels its open-ended requests. Cover a close that raced
        // between the initial session check and inserting this request.
        if timeout.is_none() && !host.has_session(session_id) {
            self.cancel(host, &id);
        }
        let deadline = async {
            match timeout {
                Some(duration) => tokio::time::sleep(duration).await,
                None => std::future::pending::<()>().await,
            }
        };
        // Nobody answered in time, or the asker gave up (its connection closed): withdrawn.
        let withdrawn = tokio::select! {
            settled = &mut answer => match settled {
                Ok(settled) => return Ok(Answer::to(id, settled)),
                Err(_) => "expired",
            },
            () = deadline => "expired",
            () = cancellation.cancelled() => "asker_gone",
        };
        let settled = match self.pending.settle(&id, ElicitationAction::Cancel) {
            Some(elicitation) => {
                log::info!("event=elicitation.withdrawn id={id} reason={withdrawn}");
                publish_resolved(host, &elicitation, ElicitationAction::Cancel, None);
                Settled::cancelled()
            }
            // An answer won the race: it is already sent.
            None => answer.try_recv().unwrap_or_else(|_| Settled::cancelled()),
        };
        Ok(Answer::to(id, settled))
    }

    /// A person's answer, from the relay or Axo.app. `NOT_PENDING` when it no longer waits
    /// (answered already, expired, or never asked); `BAD_INPUT`, and it still waits, when an
    /// accepted form's values are missing, do not open, or do not fit its fields.
    pub fn resolve(
        &self,
        host: &dyn QuestionsHost,
        id: &str,
        answer: ElicitationAnswer,
        reply: Reply,
    ) -> Result<(), MethodError> {
        let not_pending = || MethodError::new(NOT_PENDING, "already answered, or no longer asked");
        let asked = self.pending.get(id).ok_or_else(not_pending)?;
        let action = ElicitationAction::from(answer);
        let (values, content) = match (asked.kind, action, reply) {
            (ElicitationKind::Input, ElicitationAction::Accept, reply) => {
                let input = asked.input.as_ref().ok_or_else(|| {
                    MethodError::new(BAD_INPUT, "missing input descriptor on pending elicitation")
                })?;
                (Some(input_values(host, id, input, reply)?), None)
            }
            (ElicitationKind::Form, ElicitationAction::Accept, Reply::Content(content)) => {
                let form = asked.form.as_ref().ok_or_else(|| {
                    MethodError::new(BAD_INPUT, "missing form schema on pending elicitation")
                })?;
                validate_form_content(&form.requested_schema, &content)
                    .map_err(|why| MethodError::new(BAD_INPUT, why))?;
                (None, Some(content))
            }
            (ElicitationKind::Form, ElicitationAction::Accept, _) => {
                return Err(MethodError::new(
                    BAD_INPUT,
                    "an accepted form elicitation requires content matching requestedSchema",
                ));
            }
            (
                ElicitationKind::Confirm | ElicitationKind::Url,
                _,
                Reply::Sealed(_) | Reply::Values(_) | Reply::Content(_),
            ) => {
                return Err(MethodError::new(
                    BAD_INPUT,
                    "this elicitation carries no form values",
                ));
            }
            (ElicitationKind::Input, _, Reply::Content(_)) => {
                return Err(MethodError::new(
                    BAD_INPUT,
                    "a sealed input elicitation does not accept plaintext content",
                ));
            }
            (ElicitationKind::Form, _, Reply::Sealed(_) | Reply::Values(_)) => {
                return Err(MethodError::new(
                    BAD_INPUT,
                    "a form elicitation expects structured content, not sealed input",
                ));
            }
            // A Decline needs nothing, and any bare answer settles cleanly.
            _ => (None, None),
        };
        // Only a validated, accepted Form yields content. Sealed inputs stay on this host.
        let form_content = content
            .as_ref()
            .filter(|_| asked.asked_by == Asker::Agent)
            .cloned();
        let elicitation = self
            .pending
            .settle_with(
                id,
                Settled {
                    action,
                    values,
                    content,
                },
            )
            .ok_or_else(not_pending)?;
        publish_resolved(host, &elicitation, action, form_content);
        Ok(())
    }

    /// Terminal acknowledgements apply only to this Pi's advisory agent questions. Pi is an
    /// agent-controlled process, not a security-grade person credential: computer-use and input
    /// gates must continue through the existing trusted app/device path.
    pub fn resolve_pi_agent_question(
        &self,
        host: &dyn QuestionsHost,
        session: SessionId,
        id: &str,
        action: ElicitationAction,
    ) -> Result<(), MethodError> {
        let refused = || {
            MethodError::new(
                NOT_A_PERSON,
                "Pi can acknowledge only its own agent questions, never protected tool or input requests",
            )
        };
        let asked = self.pending.get(id).ok_or_else(refused)?;
        if asked.session_id != session
            || asked.asked_by != Asker::Agent
            || asked.input.is_some()
            || asked.kind != ElicitationKind::Confirm
            || asked.expires_at <= unix_millis()
        {
            return Err(refused());
        }
        let settled = self.pending.settle(id, action).ok_or_else(refused)?;
        publish_resolved(host, &settled, action, None);
        Ok(())
    }

    /// Withdraws a daemon-owned request after shutdown or permission revocation. This can
    /// only cancel, never approve, and is not exposed as an agent-controlled RPC.
    pub fn cancel(&self, host: &dyn QuestionsHost, id: &str) -> bool {
        let Some(elicitation) = self.pending.settle(id, ElicitationAction::Cancel) else {
            return false;
        };
        publish_resolved(host, &elicitation, ElicitationAction::Cancel, None);
        true
    }

    /// An agent's unlimited wait ends with the Session it belongs to, even if a remote
    /// caller is still connected. Collect ids first so publishing never holds the lock.
    pub fn close_session(&self, host: &dyn QuestionsHost, session_id: SessionId) {
        let ids: Vec<_> = self
            .pending
            .lock()
            .values()
            .filter(|p| {
                p.elicitation.session_id == session_id && p.elicitation.expires_at == NO_EXPIRY
            })
            .map(|p| p.elicitation.id.clone())
            .collect();
        for id in ids {
            self.cancel(host, &id);
        }
    }

    /// The questions waiting, oldest first.
    pub fn pending(&self) -> Vec<Elicitation> {
        self.pending.pending()
    }
}

/// An accepted form's values: opened with this Mac's input key when sealed, and exactly one
/// for each field.
fn input_values(
    host: &dyn QuestionsHost,
    id: &str,
    input: &InputRequest,
    reply: Reply,
) -> Result<Values, MethodError> {
    let bad = |why: &str| MethodError::new(BAD_INPUT, why);
    let values: Values = match reply {
        Reply::Bare => return Err(bad("an answer to a form carries its values")),
        Reply::Content(_) => return Err(bad("a sealed input elicitation does not accept plaintext content")),
        Reply::Values(values) => values
            .into_iter()
            .map(|(field, value)| (field, Zeroizing::new(value)))
            .collect(),
        Reply::Sealed(sealed) => {
            let key = host
                .input_key()
                .ok_or_else(|| bad("this Mac has no input key"))?;
            let opened = key
                .open(&sealed, &axo_seal::aad(id, input.origin.as_deref()))
                .map_err(|_| {
                    bad("the values did not open: sealed to another Mac, request or address")
                })?;
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Opened {
                values: std::collections::BTreeMap<String, String>,
            }
            let opened: Opened =
                serde_json::from_slice(&opened).map_err(|_| bad("the values are not {values}"))?;
            opened
                .values
                .into_iter()
                .map(|(field, value)| (field, Zeroizing::new(value)))
                .collect()
        }
    };
    let fits = values.len() == input.fields.len()
        && input
            .fields
            .iter()
            .all(|field| values.contains_key(&field.id))
        && values
            .values()
            .all(|value| value.chars().count() <= MAX_INPUT_CHARS);
    if fits {
        Ok(values)
    } else {
        Err(bad(
            "the values must be one per field, each at most 1000 characters",
        ))
    }
}

/// A question belongs to its waiting future. Dropping that future (for example when an MCP
/// agent exits) withdraws it even if it never gets polled to observe cancellation. Settlement
/// removes it first, so an answered or expired question is never published twice.
struct PendingQuestion<'a> {
    pending: &'a Elicitations,
    host: &'a dyn QuestionsHost,
    id: String,
}

impl Drop for PendingQuestion<'_> {
    fn drop(&mut self) {
        if let Some(elicitation) = self.pending.settle(&self.id, ElicitationAction::Cancel) {
            publish_resolved(self.host, &elicitation, ElicitationAction::Cancel, None);
        }
    }
}

fn publish_resolved(
    host: &dyn QuestionsHost,
    elicitation: &Elicitation,
    action: ElicitationAction,
    form_content: Option<ElicitationContent>,
) {
    debug_assert!(
        form_content.is_none()
            || (elicitation.kind == ElicitationKind::Form && action == ElicitationAction::Accept)
    );
    log::info!(
        "event=elicitation.resolved id={} outcome={}",
        elicitation.id,
        match action {
            ElicitationAction::Accept => "accept",
            ElicitationAction::Decline => "decline",
            ElicitationAction::Cancel => "cancel",
        }
    );
    host.publish(Event::ElicitationResolved {
        id: elicitation.id.clone(),
        session_id: elicitation.session_id,
        action,
        #[cfg(unix)]
        form_content: form_content.map(axo_protocol::elicitation::RelayFormAnswer),
    });
}

/// `axo.elicitation.request`, `.list`, and `.resolve` for Axo.app alone.
#[cfg(unix)]
pub struct QuestionsExtension {
    questions: Arc<Questions>,
    host: Arc<dyn QuestionsHost>,
}

#[cfg(unix)]
impl QuestionsExtension {
    pub fn new(questions: Arc<Questions>, host: Arc<dyn QuestionsHost>) -> Self {
        Self { questions, host }
    }
}

#[cfg(unix)]
impl Extension for QuestionsExtension {
    fn name(&self) -> &'static str {
        "questions"
    }

    fn register(&self, handler: &mut IoHandler) {
        let (questions, host) = (Arc::clone(&self.questions), Arc::clone(&self.host));
        handler.add_typed(
            method::ELICITATION_REQUEST,
            "expected {sessionId, message, askedBy?}",
            move |request: RequestElicitation| {
                let (questions, host) = (Arc::clone(&questions), Arc::clone(&host));
                async move {
                    // An agent asks as its own Session; only axod's own tools ask as a tool.
                    if request.asked_by == Asker::Agent {
                        host.act_as(request.session_id)?;
                    } else {
                        Only {
                            caller: Caller::Signed(Signer::ThisBinary),
                            code: NOT_A_TOOL,
                            message: "only Axo's own tools ask as a tool; ask as the agent",
                        }
                        .admit(method::ELICITATION_REQUEST)?;
                    }
                    questions.request(host.as_ref(), request).await
                }
            },
        );
        let listing = Arc::clone(&self.questions);
        handler.add_typed(
            method::ELICITATION_LIST,
            "expected no parameters",
            move |_: Value| {
                std::future::ready(Ok(Listed {
                    elicitations: listing.pending(),
                }))
            },
        );
        let (answering, host) = (Arc::clone(&self.questions), Arc::clone(&self.host));
        handler.add_typed_only(
            Only {
                caller: Caller::Signed(Signer::AxoApp),
                code: NOT_A_PERSON,
                message: "only the person answers: on this Mac, from Axo.app",
            },
            method::ELICITATION_RESOLVE,
            "expected {elicitationId, action}",
            move |request: ResolveElicitation| {
                let answering = Arc::clone(&answering);
                let host = Arc::clone(&host);
                async move {
                    let reply = match (request.values, request.content) {
                        (Some(_), Some(_)) => {
                            return Err(axo_ipc::rpc_error(MethodError::new(
                                BAD_INPUT,
                                "resolve cannot include both values and content",
                            )));
                        }
                        (Some(values), None) => Reply::Values(values),
                        (None, Some(content)) => Reply::Content(content),
                        (None, None) => Reply::Bare,
                    };
                    answering
                        .resolve(
                            host.as_ref(),
                            &request.elicitation_id,
                            request.action,
                            reply,
                        )
                        .map(|()| Resolved { resolved: true })
                        .map_err(axo_ipc::rpc_error)
                }
            },
        );
    }
}

/// When a question asked at `now` (Unix milliseconds) with `timeout` expires; never wraps.
fn expiry(now: u64, timeout: Duration) -> u64 {
    let timeout = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
    now.saturating_add(timeout)
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

fn invalid(message: String) -> RpcError {
    RpcError {
        code: ErrorCode::InvalidParams,
        message,
        data: None,
    }
}

fn internal(error: io::Error) -> RpcError {
    RpcError {
        code: ErrorCode::InternalError,
        message: error.to_string(),
        data: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rest of axod, as far as questions see it: every Session is open, events are kept,
    /// and the key is made once.
    #[derive(Default)]
    struct Host {
        key: std::sync::OnceLock<axo_seal::InputKey>,
        events: Mutex<Vec<Event>>,
    }

    impl QuestionsHost for Host {
        fn has_session(&self, _: SessionId) -> bool {
            true
        }
        fn publish(&self, event: Event) {
            self.events.lock().unwrap().push(event);
        }
        fn input_key(&self) -> Option<&axo_seal::InputKey> {
            Some(self.key.get_or_init(axo_seal::InputKey::generate))
        }
        fn act_as(&self, _: SessionId) -> Result<(), RpcError> {
            Ok(())
        }
    }

    /// Questions and their host, shared with the thread that asks.
    fn asking() -> Arc<(Questions, Host)> {
        Arc::new((Questions::default(), Host::default()))
    }

    async fn first_pending(questions: &Questions) -> String {
        loop {
            if let Some(pending) = questions.pending().first() {
                break pending.id.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn elicitation(id: &str) -> Elicitation {
        Elicitation {
            id: id.into(),
            session_id: SessionId::from_u128(1),
            kind: ElicitationKind::Confirm,
            asked_by: Asker::Agent,
            title: None,
            message: "Go?".into(),
            input: None,
            form: None,
            url: None,
            created_at: 1,
            expires_at: 2,
        }
    }

    #[test]
    fn a_large_finite_timeout_cannot_wrap_backwards() {
        assert_eq!(expiry(1_000, Duration::from_millis(500)), 1_500);
        assert_eq!(expiry(1_000, Duration::MAX), u64::MAX);
        assert_eq!(expiry(1_000, Duration::from_millis(u64::MAX)), u64::MAX);
    }

    #[test]
    fn a_panic_while_the_questions_were_locked_does_not_stop_them() {
        let elicitations = std::sync::Arc::new(Elicitations::default());
        let mut answer = elicitations.open(elicitation("a")).unwrap();
        let poisoning = std::sync::Arc::clone(&elicitations);
        let _ = std::thread::spawn(move || {
            let _held = poisoning.pending.lock().unwrap();
            panic!("poisons the lock");
        })
        .join();
        assert!(elicitations.pending.is_poisoned());
        assert_eq!(elicitations.pending().len(), 1, "still listed");
        assert!(
            elicitations
                .settle("a", ElicitationAction::Accept)
                .is_some()
        );
        assert!(answer.try_recv().is_ok(), "and still answered");
    }

    #[test]
    fn the_first_answer_wins_and_later_ones_find_nothing() {
        let elicitations = Elicitations::default();
        let mut answer = elicitations.open(elicitation("a")).unwrap();
        assert_eq!(elicitations.pending().len(), 1);
        assert!(
            elicitations
                .settle("a", ElicitationAction::Decline)
                .is_some()
        );
        assert!(
            elicitations
                .settle("a", ElicitationAction::Accept)
                .is_none()
        );
        let Ok(settled) = answer.try_recv() else {
            panic!("the first answer wakes the asker");
        };
        assert_eq!(settled.action, ElicitationAction::Decline);
        assert!(elicitations.pending().is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn daemon_cancellation_wakes_the_asker_once_and_cannot_be_reused() {
        let shared = asking();
        let owner = shared.clone();
        let waiting = tokio::spawn(async move {
            owner
                .0
                .ask_with(
                    &owner.1,
                    SessionId::from_u128(9),
                    "Synthetic permission check",
                    Asker::ComputerUse,
                    None,
                    Duration::from_secs(5),
                )
                .await
        });
        let id = first_pending(&shared.0).await;
        assert!(shared.0.cancel(&shared.1, &id));
        assert!(!shared.0.cancel(&shared.1, &id));
        let answer = tokio::time::timeout(Duration::from_secs(1), waiting)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(answer.outcome.action, ElicitationAction::Cancel);
        assert!(answer.values.is_none());
        assert!(shared.0.pending().is_empty());
        assert_eq!(
            shared
                .0
                .resolve(&shared.1, &id, ElicitationAnswer::Accept, Reply::Bare)
                .unwrap_err()
                .code,
            NOT_PENDING
        );
        assert_eq!(
            shared
                .1
                .events
                .lock()
                .unwrap()
                .iter()
                .filter(|event| matches!(event, Event::ElicitationResolved { .. }))
                .count(),
            1
        );
    }

    /// An accepted form's values reach the asker only when they open with this Mac's key, for
    /// that request and address, one per field; a bad answer leaves the question waiting.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_form_s_values_open_only_for_its_request_and_address() {
        use axo_protocol::elicitation::{InputField, InputFieldKind};
        let shared = asking();
        let (questions, host) = (&shared.0, &shared.1);
        let key = host.input_key().unwrap().public_key();
        let input = InputRequest {
            app: "Safari".into(),
            window: "Sign in".into(),
            origin: Some("https://github.com".into()),
            fields: vec![InputField {
                id: "f0".into(),
                label: "Password".into(),
                kind: InputFieldKind::Password,
            }],
            submit: None,
            key: key.clone(),
        };
        let asking = Arc::clone(&shared);
        let asked = tokio::spawn(async move {
            asking
                .0
                .ask_with(
                    &asking.1,
                    SessionId::from_u128(9),
                    "Fill Password in Safari.",
                    Asker::ComputerUse,
                    Some(input),
                    Duration::from_secs(10),
                )
                .await
        });
        let id = first_pending(questions).await;
        let sealed = |request: &str, origin: &str, plaintext: &str| {
            Reply::Sealed(
                axo_seal::seal(
                    &key,
                    plaintext.as_bytes(),
                    &axo_seal::aad(request, Some(origin)),
                )
                .unwrap(),
            )
        };
        let good = r#"{"values":{"f0":"hunter2"}}"#;
        let code = |result: Result<(), MethodError>| result.unwrap_err().code;
        assert_eq!(
            code(questions.resolve(host, &id, ElicitationAnswer::Accept, Reply::Bare)),
            BAD_INPUT
        );
        assert_eq!(
            code(questions.resolve(
                host,
                &id,
                ElicitationAnswer::Accept,
                sealed("another", "https://github.com", good)
            )),
            BAD_INPUT
        );
        assert_eq!(
            code(questions.resolve(
                host,
                &id,
                ElicitationAnswer::Accept,
                sealed(&id, "https://github.co", good)
            )),
            BAD_INPUT
        );
        assert_eq!(
            code(questions.resolve(
                host,
                &id,
                ElicitationAnswer::Accept,
                sealed(&id, "https://github.com", r#"{"values":{"f1":"x"}}"#)
            )),
            BAD_INPUT
        );
        questions
            .resolve(
                host,
                &id,
                ElicitationAnswer::Accept,
                sealed(&id, "https://github.com", good),
            )
            .unwrap();
        let answer = asked.await.unwrap().unwrap();
        assert_eq!(answer.outcome.action, ElicitationAction::Accept);
        assert_eq!(answer.values.unwrap()["f0"].as_str(), "hunter2");
        let events = host.events.lock().unwrap();
        assert!(
            matches!(
                events.last(),
                Some(Event::ElicitationResolved {
                    action: ElicitationAction::Accept,
                    #[cfg(unix)]
                    form_content: None,
                    ..
                })
            ),
            "every client is told it was answered"
        );
        drop(events);
        assert_eq!(
            code(questions.resolve(host, &id, ElicitationAnswer::Accept, Reply::Bare)),
            NOT_PENDING
        );
    }

    #[tokio::test]
    async fn a_title_is_preserved_separately_from_the_complete_question() {
        let shared = asking();
        let asking = Arc::clone(&shared);
        let task = tokio::spawn(async move {
            asking
                .0
                .request(
                    &asking.1,
                    RequestElicitation {
                        session_id: SessionId::from_u128(1),
                        title: Some("Release approval".into()),
                        timeout_ms: Some(10_000),
                        message: "Deploy the relay only? No mail or billing changes.".into(),
                        asked_by: Asker::Agent,
                        requested_schema: None,
                        url: None,
                    },
                )
                .await
        });
        let id = first_pending(&shared.0).await;
        let question = shared.0.pending().pop().unwrap();
        assert_eq!(question.expires_at - question.created_at, 10_000);
        assert_eq!(question.title.as_deref(), Some("Release approval"));
        assert_eq!(
            question.message,
            "Deploy the relay only? No mail or billing changes."
        );
        shared
            .0
            .resolve_pi_agent_question(
                &shared.1,
                question.session_id,
                &id,
                ElicitationAction::Decline,
            )
            .unwrap();
        assert_eq!(
            task.await.unwrap().unwrap().action,
            ElicitationAction::Decline
        );
    }

    #[tokio::test]
    async fn invalid_titles_are_refused_before_any_question_is_published() {
        for title in [
            "".to_owned(),
            "x".repeat(61),
            "Two\nlines".to_owned(),
            "Hidden\u{1b}heading".to_owned(),
        ] {
            let shared = asking();
            let outcome = shared
                .0
                .request(
                    &shared.1,
                    RequestElicitation {
                        session_id: SessionId::from_u128(1),
                        title: Some(title),
                        timeout_ms: None,
                        message: "Proceed?".into(),
                        asked_by: Asker::Agent,
                        requested_schema: None,
                        url: None,
                    },
                )
                .await;
            assert!(outcome.is_err());
            assert!(shared.0.pending().is_empty());
            assert!(shared.1.events.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn pi_acknowledges_only_its_own_live_agent_confirmation_once() {
        let host = Host::default();
        let questions = Questions::default();
        let mut asked = elicitation("pi-question");
        asked.expires_at = u64::MAX;
        let owner = asked.session_id;
        let mut answer = questions.pending.open(asked).unwrap();
        assert!(
            questions
                .resolve_pi_agent_question(
                    &host,
                    SessionId::from_u128(2),
                    "pi-question",
                    ElicitationAction::Accept
                )
                .is_err()
        );
        assert_eq!(questions.pending().len(), 1);
        questions
            .resolve_pi_agent_question(&host, owner, "pi-question", ElicitationAction::Decline)
            .unwrap();
        assert_eq!(
            answer.try_recv().unwrap().action,
            ElicitationAction::Decline
        );
        assert!(
            questions
                .resolve_pi_agent_question(&host, owner, "pi-question", ElicitationAction::Accept)
                .is_err()
        );
    }

    #[test]
    fn pi_cannot_answer_computer_use_input_or_expired_requests() {
        for case in ["tool", "input", "input_metadata", "expired"] {
            let host = Host::default();
            let questions = Questions::default();
            let mut asked = elicitation(case);
            asked.expires_at = u64::MAX;
            if case == "tool" {
                asked.asked_by = Asker::ComputerUse;
            }
            if case == "input" {
                asked.kind = ElicitationKind::Input;
            }
            if case == "input_metadata" {
                asked.input = Some(InputRequest {
                    app: "Test".into(),
                    window: "Test".into(),
                    origin: None,
                    fields: vec![],
                    submit: None,
                    key: host.input_key().unwrap().public_key(),
                });
            }
            if case == "expired" {
                asked.expires_at = 1;
            }
            let owner = asked.session_id;
            let _answer = questions.pending.open(asked).unwrap();
            assert!(
                questions
                    .resolve_pi_agent_question(&host, owner, case, ElicitationAction::Accept)
                    .is_err(),
                "{case}"
            );
            assert_eq!(
                questions.pending().len(),
                1,
                "refusal must not settle {case}"
            );
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_yes_or_no_carries_no_values() {
        let shared = asking();
        let (questions, host) = (&shared.0, &shared.1);
        let asking = Arc::clone(&shared);
        let asked = tokio::spawn(async move {
            asking
                .0
                .ask(
                    &asking.1,
                    SessionId::from_u128(9),
                    "Go?",
                    Asker::Agent,
                    Duration::from_secs(10),
                )
                .await
        });
        let id = first_pending(questions).await;
        let values = Reply::Values([("f0".to_owned(), "x".to_owned())].into());
        assert_eq!(
            questions
                .resolve(host, &id, ElicitationAnswer::Accept, values)
                .unwrap_err()
                .code,
            BAD_INPUT
        );
        questions
            .resolve(host, &id, ElicitationAnswer::Decline, Reply::Bare)
            .unwrap();
        assert_eq!(
            asked.await.unwrap().unwrap().action,
            ElicitationAction::Decline
        );
    }

    /// Waiting for the person holds no thread: many questions at once add none.
    #[tokio::test(flavor = "current_thread")]
    async fn waiting_questions_hold_no_thread() {
        let shared = asking();
        let mut asked = Vec::new();
        for _ in 0..MAX_PENDING {
            let asking = Arc::clone(&shared);
            asked.push(tokio::spawn(async move {
                asking
                    .0
                    .ask(
                        &asking.1,
                        SessionId::from_u128(9),
                        "Go?",
                        Asker::Agent,
                        Duration::from_secs(30),
                    )
                    .await
            }));
        }
        // One thread runs this test and every question: they all wait on it at once.
        while shared.0.pending().len() < MAX_PENDING {
            tokio::task::yield_now().await;
        }
        for elicitation in shared.0.pending() {
            shared
                .0
                .resolve(
                    &shared.1,
                    &elicitation.id,
                    ElicitationAnswer::Decline,
                    Reply::Bare,
                )
                .unwrap();
        }
        for question in asked {
            assert_eq!(
                question.await.unwrap().unwrap().action,
                ElicitationAction::Decline
            );
        }
    }

    #[tokio::test]
    async fn dropping_the_waiting_future_withdraws_the_question() {
        let shared = asking();
        let asking = Arc::clone(&shared);
        let asked = tokio::spawn(async move {
            asking
                .0
                .ask(
                    &asking.1,
                    SessionId::from_u128(9),
                    "Go?",
                    Asker::Agent,
                    Duration::from_secs(30),
                )
                .await
        });
        let id = first_pending(&shared.0).await;
        asked.abort();
        assert!(asked.await.unwrap_err().is_cancelled());
        assert!(shared.0.pending().is_empty());
        let events = shared.1.events.lock().unwrap();
        let resolved = events.iter().filter(|event| matches!(event,
            Event::ElicitationResolved { id: resolved_id, action: ElicitationAction::Cancel, .. } if resolved_id == &id
        )).count();
        assert_eq!(resolved, 1);
    }

    /// An asker that gives up withdraws its question at once, and every client is told.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_asker_that_gives_up_withdraws_its_question_at_once() {
        let shared = asking();
        let cancellation = axo_ipc::cancel::Cancellation::default();
        let asking = Arc::clone(&shared);
        let asked = tokio::spawn(axo_ipc::cancel::scope(cancellation.clone(), async move {
            asking
                .0
                .ask(
                    &asking.1,
                    SessionId::from_u128(9),
                    "Go?",
                    Asker::Agent,
                    Duration::from_secs(30),
                )
                .await
        }));
        first_pending(&shared.0).await;
        cancellation.cancel();
        let outcome = tokio::time::timeout(Duration::from_secs(1), asked)
            .await
            .expect("withdrawn at once")
            .unwrap()
            .unwrap();
        assert_eq!(outcome.action, ElicitationAction::Cancel);
        assert!(shared.0.pending().is_empty());
        assert!(matches!(
            shared.1.events.lock().unwrap().last(),
            Some(Event::ElicitationResolved {
                action: ElicitationAction::Cancel,
                ..
            })
        ));
    }

    #[test]
    fn only_so_many_wait_at_once() {
        let elicitations = Elicitations::default();
        let mut waiting = Vec::new();
        for index in 0..MAX_PENDING {
            waiting.push(elicitations.open(elicitation(&index.to_string())).unwrap());
        }
        assert!(elicitations.open(elicitation("one more")).is_none());
    }

    #[tokio::test]
    async fn mcp_form_elicitation_validates_and_returns_content() {
        let shared = asking();
        let asking = Arc::clone(&shared);
        let schema = serde_json::json!({
            "type": "object",
            "properties": {
                "target": { "type": "string", "enum": ["staging", "prod"] },
                "confirm": { "type": "boolean" }
            },
            "required": ["target", "confirm"]
        });
        let task = tokio::spawn(async move {
            asking
                .0
                .request(
                    &asking.1,
                    RequestElicitation {
                        session_id: SessionId::from_u128(1),
                        title: Some("Deploy options".into()),
                        timeout_ms: Some(10_000),
                        message: "Choose deployment target".into(),
                        asked_by: Asker::Agent,
                        requested_schema: Some(schema),
                        url: None,
                    },
                )
                .await
        });
        let id = first_pending(&shared.0).await;
        let pending = shared.0.pending().pop().unwrap();
        assert_eq!(pending.kind, ElicitationKind::Form);
        assert!(pending.form.is_some());

        // Pi cannot self-approve structured form elicitations.
        assert!(
            shared
                .0
                .resolve_pi_agent_question(
                    &shared.1,
                    SessionId::from_u128(1),
                    &id,
                    ElicitationAction::Accept
                )
                .is_err()
        );

        // Missing or invalid fields return BAD_INPUT and keep the request pending.
        let bad = serde_json::from_value::<ElicitationContent>(serde_json::json!({
            "target": "dev",
            "confirm": true
        }))
        .unwrap();
        let err = shared
            .0
            .resolve(
                &shared.1,
                &id,
                ElicitationAnswer::Accept,
                Reply::Content(bad),
            )
            .unwrap_err();
        assert_eq!(err.code, BAD_INPUT);
        assert_eq!(shared.0.pending().len(), 1);
        assert_eq!(
            shared.1.events.lock().unwrap().len(),
            1,
            "no invalid answer was published"
        );

        // Valid content settles and is returned to the caller.
        let good = serde_json::from_value::<ElicitationContent>(serde_json::json!({
            "target": "staging",
            "confirm": true
        }))
        .unwrap();
        shared
            .0
            .resolve(
                &shared.1,
                &id,
                ElicitationAnswer::Accept,
                Reply::Content(good.clone()),
            )
            .unwrap();
        let outcome = task.await.unwrap().unwrap();
        assert_eq!(outcome.action, ElicitationAction::Accept);
        assert_eq!(outcome.content, Some(good));
        let events = shared.1.events.lock().unwrap();
        let resolved = events.last().unwrap();
        assert!(!format!("{resolved:?}").contains("staging"));
        assert_eq!(
            serde_json::to_value(resolved).unwrap(),
            serde_json::json!({
                "type": "elicitation.resolved", "id": id, "sessionId": SessionId::from_u128(1),
                "action": "accept"
            })
        );
    }

    #[test]
    fn an_unlimited_multi_select_works_without_a_timer_driver() {
        // A sleep, even one scheduled for the distant future, would panic on this runtime.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        runtime.block_on(async {
            let questions = Questions::default();
            let host = Host::default();
            let request = RequestElicitation {
                session_id: SessionId::from_u128(1),
                title: None,
                message: "Which regions?".into(),
                asked_by: Asker::Agent,
                requested_schema: Some(serde_json::json!({
                    "type": "object",
                    "properties": {
                        "regions": { "type": "array", "minItems": 1, "items": { "enum": ["eu", "us"] } }
                    },
                    "required": ["regions"]
                })),
                url: None,
                timeout_ms: Some(0),
            };
            let answer = questions.request(&host, request);
            tokio::pin!(answer);
            tokio::select! {
                biased;
                result = &mut answer => panic!("settled before an answer: {result:?}"),
                () = tokio::task::yield_now() => {}
            }
            let pending = questions.pending().pop().unwrap();
            assert_eq!(pending.expires_at, NO_EXPIRY);
            questions.close_session(&host, SessionId::from_u128(2));
            let accept = |content| {
                questions.resolve(&host, &pending.id, ElicitationAnswer::Accept, Reply::Content(content))
            };
            let regions = |choices| {
                serde_json::from_value::<ElicitationContent>(serde_json::json!({ "regions": choices })).unwrap()
            };
            assert_eq!(accept(regions(["eu", "eu"])).unwrap_err().code, BAD_INPUT);
            let content = regions(["eu", "us"]);
            accept(content.clone()).unwrap();
            let outcome = answer.await.unwrap();
            assert_eq!(outcome.action, ElicitationAction::Accept);
            assert_eq!(outcome.content, Some(content));
            assert!(questions.pending().is_empty());
        });
    }

    #[tokio::test]
    async fn mcp_url_elicitation_requires_https_and_human_answer() {
        let shared = asking();
        // Non-https URLs are refused before publishing.
        let rejected = shared
            .0
            .request(
                &shared.1,
                RequestElicitation {
                    session_id: SessionId::from_u128(1),
                    title: None,
                    timeout_ms: None,
                    message: "Sign in".into(),
                    asked_by: Asker::Agent,
                    requested_schema: None,
                    url: Some("javascript:alert(1)".into()),
                },
            )
            .await;
        assert!(rejected.is_err());

        let asking = Arc::clone(&shared);
        let task = tokio::spawn(async move {
            asking
                .0
                .request(
                    &asking.1,
                    RequestElicitation {
                        session_id: SessionId::from_u128(1),
                        title: Some("Connect GitHub".into()),
                        timeout_ms: Some(10_000),
                        message: "Open GitHub OAuth to connect your account.".into(),
                        asked_by: Asker::Agent,
                        requested_schema: None,
                        url: Some("https://github.com/login/oauth/authorize".into()),
                    },
                )
                .await
        });
        let id = first_pending(&shared.0).await;
        let pending = shared.0.pending().pop().unwrap();
        assert_eq!(pending.kind, ElicitationKind::Url);
        assert_eq!(
            pending.url.as_ref().map(|u| u.url.as_str()),
            Some("https://github.com/login/oauth/authorize")
        );
        // Pi cannot self-approve URL elicitations.
        assert!(
            shared
                .0
                .resolve_pi_agent_question(
                    &shared.1,
                    SessionId::from_u128(1),
                    &id,
                    ElicitationAction::Accept
                )
                .is_err()
        );
        shared
            .0
            .resolve(&shared.1, &id, ElicitationAnswer::Accept, Reply::Bare)
            .unwrap();
        let outcome = task.await.unwrap().unwrap();
        assert_eq!(outcome.action, ElicitationAction::Accept);
        assert_eq!(outcome.content, None);
        #[cfg(unix)]
        assert!(matches!(
            shared.1.events.lock().unwrap().last(),
            Some(Event::ElicitationResolved {
                form_content: None,
                ..
            })
        ));
    }
}
