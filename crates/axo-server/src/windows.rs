//! Local Windows vertical slice of axod. Shares Axo IDs, folder-based Sessions and SQLite,
//! with a Codex app-server agent and a per-user named-pipe transport. Apple-only extensions
//! are deliberately absent from negotiation. No listener is exposed to the network.
mod agents;
mod attachments;
mod computer;
mod controls;
mod credentials;
mod elicitation;
#[path = "events.rs"]
mod events;
mod fork_import;
mod panes;
mod pi;
mod relay;
mod security;
mod terminal;
mod transcript;

use axo_agent::codex::{Codex, message_text};
use axo_protocol::agent::AgentKind;
use axo_protocol::rpc::{self, method};
use axo_protocol::{Event, SessionId, SessionStatus};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::NamedPipeServer;

// Named-pipe clients use bounded JSON-RPC polling, not the Unix AXP socket upgrade.
const SUBSCRIBE_EVENTS: &str = "axo.session.subscribe";
const NEXT_EVENTS: &str = "axo.session.events.next";
const UNSUBSCRIBE_EVENTS: &str = "axo.session.unsubscribe";

const MAX_REQUEST: u64 = 1024 * 1024;
const MAX_EVENTS: usize = 2048;
const MAX_EVENT_BYTES: usize = 4 * 1024 * 1024;
const METHODS: &[&str] = &[
    method::PROTOCOL_NEGOTIATE,
    method::DAEMON_HEALTH,
    method::AGENTS_LIST,
    method::SESSION_CREATE,
    method::SESSION_LIST,
    method::SESSION_RENAME,
    method::SESSION_CLOSE,
    method::SESSION_REOPEN,
    method::SESSION_PROMPT,
    "axo.session.queue",
    "axo.session.queue.cancel",
    "axo.session.models",
    "axo.session.model",
    "axo.session.model.set",
    "axo.session.open",
    "axo.session.messages",
    "axo.session.transcript",
    "axo.session.interrupt",
    "axo.session.events.poll",
    "axo.session.approval.respond",
    "axo.terminal.open",
    "axo.daemon.stop",
    method::RELAY_LINK,
    method::RELAY_STATUS,
    method::RELAY_CONNECT,
    SUBSCRIBE_EVENTS,
    NEXT_EVENTS,
    UNSUBSCRIBE_EVENTS,
    "axo.terminal.create",
    "axo.shell.create",
    "axo.session.layout.set",
    "axo.terminal.replay",
    "axo.terminal.close",
    method::TERMINAL_INPUT,
    method::TERMINAL_RESIZE,
    computer::CALL,
    computer::STATUS,
    computer::TOOLS,
    computer::SETTINGS,
    computer::SAVE_SETTINGS,
    method::ELICITATION_RESOLVE,
    method::ELICITATION_LIST,
];

#[derive(Default)]
struct Runtime {
    model: Option<axo_protocol::PiRuntime>,
    generation: u64,
    agent: Option<Arc<Codex>>,
    pi: Option<Arc<pi::PiSession>>,
    status: Option<SessionStatus>,
    turn: Option<String>,
    pending: HashMap<String, Value>,
    events: VecDeque<Value>,
    sequence: u64,
    event_bytes: usize,
    error: Option<String>,
    terminal: Option<Child>,
    terminals: std::collections::BTreeMap<axo_protocol::ShellId, Arc<terminal::Terminal>>,
    remote_command: Option<String>,
    pending_user_commands: VecDeque<Option<String>>,
    turn_entries: Vec<String>,
    progress: HashMap<String, StreamingMessage>,
    last_message_timestamp_ms: i64,
    remote_questions: HashMap<String, (String, axo_protocol::elicitation::Elicitation)>,
}

struct StreamingMessage {
    text: String,
    started_at_ms: i64,
}

impl Runtime {
    fn next_message_timestamp(&mut self) -> i64 {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(i64::MAX as u128) as i64;
        self.last_message_timestamp_ms = now.max(self.last_message_timestamp_ms.saturating_add(1));
        self.last_message_timestamp_ms
    }

    fn message_timestamp(&mut self, item: &str) -> i64 {
        self.progress
            .get(item)
            .map(|message| message.started_at_ms)
            .unwrap_or_else(|| self.next_message_timestamp())
    }
}

#[derive(Default)]
struct LiveSession {
    /// A start, prompt, interrupt or close cannot race another lifecycle operation.
    operation: Mutex<()>,
    runtime: Mutex<Runtime>,
}

struct Backend {
    database: Mutex<axo_store::Connection>,
    sessions: Mutex<HashMap<SessionId, Arc<LiveSession>>>,
    transcripts: Mutex<HashMap<SessionId, transcript::Fingerprint>>,
    codex: PathBuf,
    pi_bundle: Option<pi::PiBundle>,
    fork_codex: bool,
    stop: tokio::sync::Notify,
    directory: PathBuf,
    relay: Mutex<Option<Arc<relay::Relay>>>,
    events: events::Events,

    computer: computer::Computer,
    pipe: String,
}

pub fn serve(
    directory: Option<PathBuf>,
    pipe: Option<String>,
    codex: PathBuf,
    relay_url: Option<String>,
) -> io::Result<()> {
    let sid = security::current_sid()?;
    let directory = match directory {
        Some(path) if path.is_absolute() => path,
        Some(_) => return Err(invalid("server directory must be absolute")),
        None => PathBuf::from(
            std::env::var_os("LOCALAPPDATA").ok_or_else(|| invalid("LOCALAPPDATA is missing"))?,
        )
        .join("Axo/server"),
    };
    std::fs::create_dir_all(&directory)?;
    security::protect_directory(&directory, &sid)?;
    let pipe = pipe.unwrap_or_else(|| format!(r"\\.\pipe\Axo-{sid}"));
    if !pipe.starts_with(r"\\.\pipe\") {
        return Err(invalid("pipe must be a local Windows named pipe"));
    }
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        // Reserve the pipe before opening or migrating the catalog, excluding duplicate daemons.
        let mut listener = security::create_pipe(&pipe, &sid, true)?;
        let database = axo_store::open(&directory.join(axo_store::DATABASE_FILE))?;
        axo_store::coding::initialize(&database)?;
        axo_store::coding::initialize_forks(&database)?;
        let fork_codex =
            fork_import::converter().is_some() && agents::import_supported(&codex).await;
        let pi_bundle = pi::PiBundle::resolve();
        if let Some(bundle) = &pi_bundle {
            log::info!(
                "event=pi.bundle path={} version={}",
                bundle.bun.display(),
                bundle.version
            );
        }
        let backend = Arc::new(Backend {
            computer: computer::Computer::load(&directory)?,
            pipe: pipe.clone(),
            database: Mutex::new(database),
            transcripts: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            codex,
            pi_bundle,
            fork_codex,
            stop: tokio::sync::Notify::new(),
            directory,
            relay: Mutex::new(None),
            events: events::Events::default(),
        });
        let endpoint = match relay_url {
            Some(url) => axo_relay::RelayEndpoint::parse(&url)?,
            None => axo_relay::RelayEndpoint::production(),
        };
        let relay = Arc::new(relay::Relay::start(&backend, endpoint)?);
        *backend.relay.lock().unwrap() = Some(relay.clone());
        log::info!("event=daemon.ready platform=windows");
        loop {
            tokio::select! {
                result = listener.connect() => { result?; }
                _ = backend.stop.notified() => break,
                _ = tokio::signal::ctrl_c() => break,
            }
            // There is always a listener, even while the last connected client disconnects.
            let connected = listener;
            listener = security::create_pipe(&pipe, &sid, false)?;
            let state = backend.clone();
            tokio::spawn(async move {
                if let Err(error) = connection(connected, state).await {
                    log::debug!("event=ipc.disconnected kind={:?}", error.kind());
                }
            });
        }
        // Finish the relay's async workers while their runtime is still alive.
        for question in backend.computer.list() {
            backend.computer.resolve(
                &backend,
                &question.id,
                axo_protocol::elicitation::ElicitationAction::Cancel,
            );
        }
        relay.shutdown().await;
        for session in backend.sessions.lock().unwrap().values() {
            let mut runtime = session.runtime.lock().unwrap();
            if let Some(agent) = runtime.agent.take() {
                agent.stop();
            }
            runtime.pi.take();
            for (_, pty) in std::mem::take(&mut runtime.terminals) {
                pty.stop();
            }
            if let Some(mut terminal) = runtime.terminal.take() {
                let _ = terminal.kill();
                let _ = terminal.wait();
            }
        }
        Ok(())
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    jsonrpc: String,
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

async fn connection(pipe: NamedPipeServer, backend: Arc<Backend>) -> io::Result<()> {
    let desktop = security::is_desktop_client(&pipe);
    let mut reader = BufReader::new(pipe);
    loop {
        let mut line = Vec::new();
        let mut limited = (&mut reader).take(MAX_REQUEST + 1);
        let n = tokio::time::timeout(
            std::time::Duration::from_secs(90),
            limited.read_until(b'\n', &mut line),
        )
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "IPC request timed out"))??;
        if n == 0 {
            return Ok(());
        }
        if n as u64 > MAX_REQUEST {
            return Err(invalid("IPC request is too large"));
        }
        let mut should_stop = false;
        let reply = match serde_json::from_slice::<Request>(&line) {
            Ok(request)
                if request.jsonrpc == "2.0"
                    && (request.id.is_number() || request.id.is_string()) =>
            {
                let state = backend.clone();
                let id = request.id.clone();
                let stopping = request.method == "axo.daemon.stop";
                let result = if matches!(
                    request.method.as_str(),
                    computer::SAVE_SETTINGS | method::ELICITATION_RESOLVE
                ) && !desktop
                {
                    Ok(Err(RpcError { code: -32003, message: "Only the bundled Axo desktop client may change permissions or answer a local approval".into() }))
                } else if request.method == computer::CALL {
                    let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
                    let flag = cancelled.clone();
                    let call = tokio::task::spawn_blocking(move || -> Result<Value, RpcError> {
                        let call: computer::Call = parse(request.params)?;
                        state.session(call.session_id)?;
                        Ok(state.computer.call(&state, call, &flag))
                    });
                    tokio::pin!(call);
                    tokio::select! {
                        result = &mut call => result,
                        _ = reader.fill_buf() => {
                            cancelled.store(true, std::sync::atomic::Ordering::Release);
                            return Ok(());
                        }
                    }
                } else if request.method == NEXT_EVENTS {
                    Ok(state.next_events(request.params).await)
                } else {
                    tokio::task::spawn_blocking(move || {
                        state.dispatch(&request.method, request.params)
                    })
                    .await
                };
                match result {
                    Ok(Ok(result)) => {
                        should_stop = stopping;
                        json!({"jsonrpc":"2.0","id":id,"result":result})
                    }
                    Ok(Err(error)) => {
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":error.code,"message":error.message}})
                    }
                    Err(_) => {
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32603,"message":"Internal daemon error"}})
                    }
                }
            }
            _ => {
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid JSON-RPC request"}})
            }
        };
        let mut output = serde_json::to_vec(&reply)?;
        output.push(b'\n');
        reader.get_mut().write_all(&output).await?;
        reader.get_mut().flush().await?;
        if should_stop {
            backend.stop.notify_one();
            return Ok(());
        }
    }
}

struct RpcError {
    code: i32,
    message: String,
}
impl From<io::Error> for RpcError {
    fn from(error: io::Error) -> Self {
        Self {
            code: if error.kind() == io::ErrorKind::InvalidInput {
                -32602
            } else {
                -32000
            },
            message: error.to_string(),
        }
    }
}
impl From<serde_json::Error> for RpcError {
    fn from(error: serde_json::Error) -> Self {
        Self {
            code: -32602,
            message: error.to_string(),
        }
    }
}
// A single remote Yes approves this command once. Runner bookkeeping and
// proposed persistent policy amendments are not part of that decision.
fn command_approval_message(params: &Value) -> Option<String> {
    let fields = params.as_object()?;
    for (key, value) in fields {
        if !value.is_null()
            && !matches!(
                key.as_str(),
                "kind"
                    | "threadId"
                    | "turnId"
                    | "itemId"
                    | "startedAtMs"
                    | "environmentId"
                    | "reason"
                    | "command"
                    | "cwd"
                    | "commandActions"
                    | "proposedExecpolicyAmendment"
                    | "availableDecisions"
            )
        {
            return None;
        }
    }
    let command = params["command"]
        .as_str()
        .filter(|v| !v.trim().is_empty())?;
    let mut lines = vec![
        String::from("Allow Codex to run this command?"),
        command.to_owned(),
    ];
    for (key, label) in [
        ("cwd", "Working directory"),
        ("environmentId", "Environment"),
        ("reason", "Reason"),
    ] {
        if !params[key].is_null() {
            lines.push(format!("{label}: {}", params[key].as_str()?));
        }
    }
    Some(lines.join("\n\n"))
}

fn codex_runtime_model(response: &Value) -> Option<axo_protocol::PiRuntime> {
    let id = response["model"].as_str().filter(|id| !id.is_empty())?;
    let thinking_level = match response["reasoningEffort"].as_str()? {
        "none" => axo_protocol::ThinkingLevel::Off,
        effort => serde_json::from_value(json!(effort)).ok()?,
    };
    Some(axo_protocol::PiRuntime {
        model: Some(axo_protocol::PiModelRef {
            provider: "codex".into(),
            id: id.into(),
            name: id.into(),
        }),
        thinking_level,
    })
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    Ok(serde_json::from_value(params)?)
}
fn sid(params: Value) -> Result<SessionId, RpcError> {
    Ok(parse::<rpc::SessionRef>(params)?.session_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NextEvents {
    subscription_id: String,
    timeout_ms: u64,
    #[serde(default)]
    max_events: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Unsubscribe {
    subscription_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Poll {
    session_id: SessionId,
    #[serde(default)]
    after: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Messages {
    session_id: SessionId,
    #[serde(default)]
    after: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approval {
    session_id: SessionId,
    request_id: String,
    decision: String,
    #[serde(default)]
    answers: Option<Value>,
}

impl Backend {
    async fn next_events(&self, params: Value) -> Result<Value, RpcError> {
        let p: NextEvents = parse(params)?;
        if !(1..=30000).contains(&p.timeout_ms) || p.max_events.is_some_and(|n| n == 0 || n > 128) {
            return Err(invalid("Invalid event batch bounds").into());
        }
        let events = self
            .events
            .next(
                &p.subscription_id,
                std::time::Duration::from_millis(p.timeout_ms),
                p.max_events.unwrap_or(1),
            )
            .await?;
        let events = events
            .into_iter()
            .map(events::SharedEvent)
            .collect::<Vec<_>>();
        Ok(json!({"events":events}))
    }
    fn subscribe(&self, session: Option<SessionId>, streams: bool) -> io::Result<String> {
        if let Some(id) = session {
            self.session(id)?;
        }
        self.events
            .subscribe(events::Subscriber::Client, session, streams, || {
                let ids = axo_store::coding::list_sessions(&self.database.lock().unwrap(), false)
                    .unwrap_or_default();
                ids.into_iter()
                    .filter_map(|id| serde_json::from_value(self.record(id).ok()?).ok())
                    .collect()
            })
    }
    fn unsubscribe(&self, id: &str) -> io::Result<()> {
        self.events.unsubscribe(id)
    }
    fn publish(&self, event: Event) {
        if matches!(event, Event::TerminalOutput { .. }) && !self.events.wants_terminal_output() {
            return;
        }
        self.events.publish(event);
    }
    fn publish_snapshot(&self, id: SessionId) {
        if let Ok(value) = self.record(id) {
            if let Ok(record) = serde_json::from_value(value) {
                self.publish(Event::snapshot(record));
            }
        }
    }
    fn session(&self, id: SessionId) -> io::Result<Arc<LiveSession>> {
        if !axo_store::coding::session_exists(&self.database.lock().unwrap(), id)? {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Open Session not found",
            ));
        }
        Ok(self.sessions.lock().unwrap().entry(id).or_default().clone())
    }

    fn agents(&self) -> rpc::AgentsList {
        // Local dispatch and remote adapters already own a blocking worker.
        tokio::runtime::Handle::current()
            .block_on(agents::list(&self.codex, self.pi_bundle.as_ref()))
    }

    fn record(&self, id: SessionId) -> io::Result<Value> {
        let row = axo_store::open_session_row(&self.database.lock().unwrap(), id)?;
        let session = self.session(id)?;
        let thread = if row.agent == AgentKind::Codex {
            axo_store::coding::thread_id(&self.database.lock().unwrap(), id)?
        } else {
            None
        };
        let runtime = session.runtime.lock().unwrap();
        let mut pending = self.computer.pending(id);
        let attention = !pending.is_empty();
        pending.extend(runtime.pending.values().cloned());
        let connected = if row.agent == AgentKind::Pi {
            runtime.pi.as_ref().is_some_and(|pi| pi.is_alive())
        } else {
            runtime.agent.as_ref().is_some_and(|a| a.is_alive())
        };
        let process_id = if row.agent == AgentKind::Pi {
            runtime.pi.as_ref().map(|pi| pi.pid())
        } else {
            runtime.agent.as_ref().map(|a| a.process_id())
        };
        let shells=runtime.terminals.values().map(|t| json!({"id":t.shell,"paneId":null,"role":"terminal","processId":t.pid,"initialPwd":row.folder,"ptyDevice":"ConPTY","attachSocketPath":"","available":t.is_alive(),"availabilityReason":if t.is_alive() {Value::Null} else {json!("Terminal exited")}})).into_iter().collect::<Vec<_>>();
        Ok(
            json!({"id":id,"agent":row.agent.as_str(),"name":row.manual_name.clone().unwrap_or(row.name),
            "manualName":row.manual_name,"emoji":row.emoji,
            "piSessionFile":row.pi_session_file.as_ref().map(|p| p.to_string_lossy().to_string()),
            "piSessionId":row.pi_session_id,"shells":shells,"layout":axo_store::read_session_layout(&self.database.lock().unwrap(),id)?,
            "folder":row.folder,
            "createdAt":row.created_at,"lastMessageAt":row.last_message_at,
            "status":if attention {SessionStatus::NeedsAttention} else {runtime.status.unwrap_or(SessionStatus::Ready)},"error":runtime.error,
            "connected":connected,
            "agentProcessId":process_id,
            "threadId":thread,"pi":runtime.model.as_ref().filter(|_| connected),
            "pendingRequests":pending,"eventSequence":runtime.sequence}),
        )
    }

    fn create_session(&self, request: rpc::CreateSession) -> io::Result<Value> {
        let agent = request.agent;
        if agent != AgentKind::Codex && agent != AgentKind::Pi {
            return Err(invalid("The Windows host supports Pi and Codex Sessions"));
        }
        if agent == AgentKind::Pi && self.pi_bundle.is_none() {
            return Err(invalid(
                "Bundled Pi is not available. Reinstall Axo Host to restore AxoPi.",
            ));
        }
        let folder = match request.location {
            rpc::SessionLocation::InFolder(folder) => folder,
            rpc::SessionLocation::Like(id) => {
                self.session(id)?;
                axo_store::open_session_row(&self.database.lock().unwrap(), id)?.folder
            }
            rpc::SessionLocation::AtHome => std::env::var_os("USERPROFILE")
                .map(PathBuf::from)
                .ok_or_else(|| invalid("The user's home directory is unavailable"))?,
        };
        let folder = canonical_directory(&folder)?;
        let id = SessionId::new_v4()?;
        let name = {
            let db = self.database.lock().unwrap();
            let label = if agent == AgentKind::Pi {
                "Pi"
            } else {
                "Codex"
            };
            match request.name.as_ref() {
                Some(name) => name.as_str().to_owned(),
                None => format!("{label} {}", axo_store::next_session_ordinal(&db, &folder)?),
            }
        };
        let file = if agent == AgentKind::Pi {
            Some(self.pi_session_file(id, &folder)?)
        } else {
            None
        };
        {
            let db = self.database.lock().unwrap();
            axo_store::coding::insert_session_for_agent(
                &db,
                id,
                &folder,
                &name,
                request.name.as_ref(),
                agent,
            )?;
            if let Some(file) = file {
                axo_store::coding::set_pi_session_file(&db, id, &file)?;
                axo_store::bind_pi_session_id(&db, id, &id.to_string())?;
            }
        }
        self.record(id)
    }

    fn dispatch(self: &Arc<Self>, name: &str, params: Value) -> Result<Value, RpcError> {
        let id = params
            .get("sessionId")
            .and_then(|v| serde_json::from_value::<SessionId>(v.clone()).ok());
        let result = self.dispatch_inner(name, params)?;
        match name {
            method::SESSION_CLOSE => {
                if let Some(session_id) = id {
                    self.publish(Event::SessionRemoved { session_id });
                }
            }
            method::SESSION_CREATE => {
                if let Ok(id) = serde_json::from_value(result["id"].clone()) {
                    self.publish_snapshot(id);
                }
            }
            method::SESSION_RENAME
            | method::SESSION_REOPEN
            | method::SESSION_PROMPT
            | "axo.session.open"
            | "axo.session.approval.respond"
            | "axo.session.interrupt"
            | "axo.terminal.create"
            | "axo.terminal.close" => {
                if let Some(id) = id {
                    self.publish_snapshot(id);
                }
            }
            _ => {}
        }
        Ok(result)
    }

    fn dispatch_inner(self: &Arc<Self>, name: &str, params: Value) -> Result<Value, RpcError> {
        match name {
            computer::STATUS => Ok(self.computer.status()),
            computer::TOOLS => Ok(json!({"tools":axo_computer::tool_definitions()})),
            computer::SETTINGS => Ok(serde_json::to_value(
                self.computer.settings.lock().unwrap().clone(),
            )?),
            computer::SAVE_SETTINGS => self.save_settings(parse(params)?).map_err(Into::into),
            method::ELICITATION_LIST => Ok(json!({"elicitations":self.computer.list()})),
            method::ELICITATION_RESOLVE => {
                let p: axo_protocol::elicitation::ResolveElicitation = parse(params)?;
                self.computer
                    .answer(
                        self,
                        &p.elicitation_id,
                        p.action,
                        p.values.map_or(
                            axo_protocol::elicitation::Reply::Bare,
                            axo_protocol::elicitation::Reply::Values,
                        ),
                    )
                    .map_err(|(code, message)| RpcError {
                        code: code as i32,
                        message,
                    })?;
                Ok(json!({"resolved":true}))
            }
            "axo.terminal.create" | "axo.shell.create" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Create {
                    session_id: SessionId,
                    #[serde(default)]
                    fresh: bool,
                }
                let p: Create = parse(params)?;
                self.create_terminal(p.session_id, p.fresh || name == "axo.shell.create")
                    .map_err(Into::into)
            }
            "axo.session.layout.set" => {
                let id = serde_json::from_value(params["sessionId"].clone())?;
                self.set_layout(id, serde_json::from_value(params["layout"].clone())?)
                    .map_err(Into::into)
            }
            "axo.terminal.replay"
            | "axo.terminal.close"
            | method::TERMINAL_INPUT
            | method::TERMINAL_RESIZE => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Ref {
                    session_id: SessionId,
                    shell_id: axo_protocol::ShellId,
                }
                let (id, shell) = match name {
                    method::TERMINAL_INPUT => {
                        let p: rpc::TerminalInput = parse(params.clone())?;
                        (p.session_id, p.shell_id)
                    }
                    method::TERMINAL_RESIZE => {
                        let p: rpc::TerminalResize = parse(params.clone())?;
                        (p.session_id, p.shell_id)
                    }
                    _ => {
                        let p: Ref = parse(params.clone())?;
                        (p.session_id, p.shell_id)
                    }
                };
                let session = self.session(id)?;
                let pty = session
                    .runtime
                    .lock()
                    .unwrap()
                    .terminals
                    .get(&shell)
                    .cloned()
                    .ok_or_else(|| {
                        io::Error::new(io::ErrorKind::NotFound, "Terminal pane not found")
                    })?;
                match name {
                    "axo.terminal.replay" => Ok(pty.replay()),
                    "axo.terminal.close" => {
                        pty.stop();
                        session.runtime.lock().unwrap().terminals.remove(&shell);
                        let remaining = session
                            .runtime
                            .lock()
                            .unwrap()
                            .terminals
                            .keys()
                            .copied()
                            .collect();
                        axo_store::archive_shell_and_prune_layout(
                            &mut self.database.lock().unwrap(),
                            shell,
                            id,
                            "user_closed",
                            &remaining,
                        )?;
                        self.publish_snapshot(id);
                        Ok(json!({"closed":true}))
                    }
                    method::TERMINAL_INPUT => {
                        let p: rpc::TerminalInput = parse(params)?;
                        pty.write(p.sequence, p.data.as_bytes())?;
                        Ok(json!({"written":true}))
                    }
                    _ => {
                        let p: rpc::TerminalResize = parse(params)?;
                        pty.resize(p.rows, p.columns)?;
                        Ok(json!({"resized":true}))
                    }
                }
            }
            SUBSCRIBE_EVENTS => {
                let p: rpc::Subscribe = parse(params)?;
                if let Some(id) = p.session_id {
                    self.session(id)?;
                }
                Ok(
                    json!({"subscriptionId":self.subscribe(p.session_id,p.include_terminal_output)?}),
                )
            }
            UNSUBSCRIBE_EVENTS => {
                let p: Unsubscribe = parse(params)?;
                self.unsubscribe(&p.subscription_id)?;
                Ok(json!({"unsubscribed":true}))
            }
            method::RELAY_STATUS | method::RELAY_CONNECT | method::RELAY_LINK => {
                let relay = self
                    .relay
                    .lock()
                    .unwrap()
                    .clone()
                    .ok_or_else(|| io::Error::other("Relay unavailable"))?;
                if name == method::RELAY_LINK {
                    let p: rpc::LinkHost = parse(params)?;
                    let _link = relay.link_lock.lock().unwrap();
                    use axo_relay::RelayHost;
                    let label =
                        tokio::runtime::Handle::current().block_on(axo_relay::link_host(
                            &relay.endpoint,
                            &p.code,
                            relay.host.identity(),
                            relay.host.as_ref(),
                            relay.credentials.clone(),
                        ))?;
                    relay.control.request_connect();
                    Ok(json!({"linked":true,"hostLabel":label}))
                } else {
                    if name == method::RELAY_CONNECT {
                        relay.control.request_connect();
                    }
                    Ok(serde_json::to_value(relay.control.snapshot())?)
                }
            }
            method::PROTOCOL_NEGOTIATE => {
                let p: rpc::NegotiateProtocol = parse(params)?;
                if p.protocol_version != 1 && p.protocol_version != rpc::PROTOCOL_VERSION {
                    return Err(invalid("Unsupported protocol version").into());
                }
                Ok(
                    json!({"protocolVersion":p.protocol_version,"methods":METHODS,"platform":"windows","agent":"codex"}),
                )
            }
            method::DAEMON_HEALTH => Ok(
                json!({"version":env!("CARGO_PKG_VERSION"),"buildNumber":option_env!("AXO_BUILD_NUMBER").unwrap_or("1").parse::<u64>().unwrap_or(1),"status":"running","ready":true,"platform":"windows","agent":"codex","codexExecutable":self.codex}),
            ),
            method::AGENTS_LIST => {
                let _: rpc::NoParams = parse(params)?;
                serde_json::to_value(self.agents()).map_err(Into::into)
            }
            method::SESSION_CREATE => self.create_session(parse(params)?).map_err(Into::into),
            method::SESSION_LIST => {
                let ids = axo_store::coding::list_sessions(&self.database.lock().unwrap(), false)?;
                Ok(
                    json!({"sessions":ids.into_iter().map(|id|self.record(id)).collect::<io::Result<Vec<_>>>()?,"resumeSessionId":null}),
                )
            }
            method::SESSION_RENAME => {
                let p: rpc::RenameSession = parse(params)?;
                let session = self.session(p.session_id)?;
                let _operation = session.operation.lock().unwrap();
                axo_store::set_manual_session_name(
                    &self.database.lock().unwrap(),
                    p.session_id,
                    p.name.as_str(),
                )?;
                Ok(json!({"saved":true}))
            }
            "axo.session.open" => {
                let id = sid(params)?;
                let session = self.session(id)?;
                let _operation = session.operation.lock().unwrap();
                let (agent, _) = axo_store::open_session_agent(&self.database.lock().unwrap(), id)?;
                if agent == AgentKind::Pi {
                    self.connect_pi(id, &session)?;
                } else {
                    self.connect(id, &session)?;
                }
                self.restore_shells(id, &session)?;
                if agent == AgentKind::Codex {
                    let backend = self.clone();
                    std::thread::spawn(move || backend.drain(id));
                }
                self.record(id).map_err(Into::into)
            }
            method::SESSION_PROMPT => self.prompt(parse(params)?).map_err(Into::into),
            "axo.session.queue"
            | "axo.session.queue.cancel"
            | "axo.session.models"
            | "axo.session.model"
            | "axo.session.model.set" => self.controls(name, params).map_err(Into::into),
            "axo.session.interrupt" => {
                let id = sid(params)?;
                self.computer.cancel_session(self, id);
                let session = self.session(id)?;
                let _operation = session.operation.lock().unwrap();
                let (agent_kind, _) =
                    axo_store::open_session_agent(&self.database.lock().unwrap(), id)?;
                if agent_kind == AgentKind::Pi {
                    return self.interrupt_pi(&session).map_err(Into::into);
                }
                let (agent, turn) = {
                    let r = session.runtime.lock().unwrap();
                    (r.agent.clone(), r.turn.clone())
                };
                if let (Some(agent), Some(turn)) = (agent, turn) {
                    let thread = axo_store::coding::thread_id(&self.database.lock().unwrap(), id)?;
                    agent.request("turn/interrupt", json!({"threadId":thread,"turnId":turn}))?;
                }
                Ok(json!({"interrupted":true}))
            }
            "axo.session.messages" => {
                let p: Messages = parse(params)?;
                self.session(p.session_id)?;
                Ok(
                    json!({"messages":axo_store::coding::messages(&self.database.lock().unwrap(),p.session_id,p.after)?}),
                )
            }
            "axo.session.transcript" => {
                let id = sid(params)?;
                Ok(json!({"path":self.write_transcript(id)?}))
            }
            "axo.session.events.poll" => {
                let p: Poll = parse(params)?;
                let session = self.session(p.session_id)?;
                let runtime = session.runtime.lock().unwrap();
                let earliest = runtime
                    .events
                    .front()
                    .and_then(|e| e["sequence"].as_u64())
                    .unwrap_or(runtime.sequence + 1);
                let mut pending = self.computer.pending(p.session_id);
                pending.extend(runtime.pending.values().cloned());
                let events: Vec<_> = runtime
                    .events
                    .iter()
                    .filter(|e| e["sequence"].as_u64().unwrap() > p.after)
                    .take(200)
                    .collect();
                Ok(
                    json!({"events":events,"sequence":runtime.sequence,"reset":p.after>runtime.sequence || p.after.saturating_add(1)<earliest,
                    "status":if pending.is_empty() {runtime.status.unwrap_or(SessionStatus::Ready)} else {SessionStatus::NeedsAttention},"error":runtime.error,"pendingRequests":pending}),
                )
            }
            "axo.session.approval.respond" => {
                let p: Approval = parse(params)?;
                let session = self.session(p.session_id)?;
                let _operation = session.operation.lock().unwrap();
                let (request, agent) = {
                    let r = session.runtime.lock().unwrap();
                    (
                        r.pending
                            .get(&p.request_id)
                            .cloned()
                            .ok_or_else(|| invalid("Approval request has expired"))?,
                        r.agent
                            .clone()
                            .ok_or_else(|| io::Error::other("Codex is not running"))?,
                    )
                };
                let method = request["method"].as_str().unwrap_or_default();
                let result = match method {
                    "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                        if !["accept", "decline", "cancel"].contains(&p.decision.as_str()) {
                            return Err(invalid("Invalid approval decision").into());
                        }
                        json!({"decision":p.decision})
                    }
                    "item/tool/requestUserInput" => {
                        json!({"answers":p.answers.unwrap_or_else(||json!({}))})
                    }
                    "mcpServer/elicitation/request" => {
                        if !["accept", "decline", "cancel"].contains(&p.decision.as_str()) {
                            return Err(invalid("Invalid MCP permission decision").into());
                        }
                        if p.decision == "accept"
                            && elicitation::confirmation_message(&request["params"]).is_none()
                        {
                            return Err(invalid("This MCP form needs a supported input renderer; no values were submitted").into());
                        }
                        json!({"action":p.decision,"content":if p.decision=="accept" {json!({})} else {Value::Null}})
                    }
                    _ => {
                        agent.reject_request(
                            request["id"].clone(),
                            "This interaction is not supported by the Axo Windows preview",
                        )?;
                        let mut runtime = session.runtime.lock().unwrap();
                        runtime.pending.remove(&p.request_id);
                        return Ok(json!({"saved":true}));
                    }
                };
                agent.respond(request["id"].clone(), result)?;
                let mut runtime = session.runtime.lock().unwrap();
                runtime.pending.remove(&p.request_id);
                let resolved = runtime
                    .remote_questions
                    .iter()
                    .filter(|(_, (request, _))| request == &p.request_id)
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>();
                for question in resolved {
                    runtime.remote_questions.remove(&question);
                    self.publish(Event::ElicitationResolved {
                        id: question,
                        session_id: p.session_id,
                        action: if p.decision == "accept" {
                            axo_protocol::elicitation::ElicitationAction::Accept
                        } else {
                            axo_protocol::elicitation::ElicitationAction::Decline
                        },
                    });
                }
                if runtime.pending.is_empty() {
                    runtime.status = Some(if runtime.turn.is_some() {
                        SessionStatus::Working
                    } else {
                        SessionStatus::Ready
                    });
                }
                Ok(json!({"saved":true}))
            }
            "axo.terminal.open" => {
                let id = sid(params)?;
                let session = self.session(id)?;
                let _operation = session.operation.lock().unwrap();
                let cwd = axo_store::session_initial_pwd(&self.database.lock().unwrap(), id)?;
                use std::os::windows::process::CommandExt;
                let mut runtime = session.runtime.lock().unwrap();
                if let Some(child) = runtime.terminal.as_mut() {
                    if child.try_wait()?.is_none() {
                        return Ok(json!({"opened":true,"processId":child.id()}));
                    }
                }
                let executable = PathBuf::from(
                    std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()),
                )
                .join("System32/WindowsPowerShell/v1.0/powershell.exe");
                // A real interactive terminal, in the Session's workspace, tracked by axod.
                let child = Command::new(executable)
                    .args(["-NoLogo", "-NoProfile", "-NoExit"])
                    .env_remove("PSModulePath")
                    .current_dir(cwd)
                    .creation_flags(0x10)
                    .spawn()?;
                let pid = child.id();
                runtime.terminal = Some(child);
                Ok(json!({"opened":true,"processId":pid}))
            }
            method::SESSION_CLOSE => {
                let id = sid(params)?;
                self.computer.cancel_session(self, id);
                let session = self.session(id)?;
                let _operation = session.operation.lock().unwrap();
                let (agent, pi, terminal, pty) = {
                    let mut r = session.runtime.lock().unwrap();
                    r.generation += 1;
                    (
                        r.agent.take(),
                        r.pi.take(),
                        r.terminal.take(),
                        std::mem::take(&mut r.terminals),
                    )
                };
                drop(pi);
                for (_, pty) in pty {
                    pty.stop();
                }
                if let Some(agent) = agent {
                    agent.stop();
                }
                if let Some(mut terminal) = terminal {
                    let _ = terminal.kill();
                    let _ = terminal.wait();
                }
                axo_store::archive_session(&mut self.database.lock().unwrap(), id, "user_closed")?;
                self.sessions.lock().unwrap().remove(&id);
                Ok(json!({"archivedSessionId":id,"replacement":null}))
            }
            method::SESSION_REOPEN => {
                let id = sid(params)?;
                axo_store::coding::reopen(&self.database.lock().unwrap(), id)?;
                self.record(id).map_err(Into::into)
            }
            "axo.daemon.stop" => Ok(json!({"stopping":true})),
            _ => Err(RpcError {
                code: -32601,
                message: format!("Method is not available on Windows: {name}"),
            }),
        }
    }

    /// Called with the Session operation lock, without the catalog or runtime lock.
    fn connect(
        self: &Arc<Self>,
        id: SessionId,
        session: &Arc<LiveSession>,
    ) -> io::Result<Arc<Codex>> {
        if let Some(agent) = session
            .runtime
            .lock()
            .unwrap()
            .agent
            .as_ref()
            .filter(|a| a.is_alive())
            .cloned()
        {
            return Ok(agent);
        }
        let last_message_timestamp =
            axo_store::coding::last_message_timestamp(&self.database.lock().unwrap(), id)?;
        let (generation, old_agent, old_pi) = {
            let mut runtime = session.runtime.lock().unwrap();
            runtime.generation += 1;
            runtime.last_message_timestamp_ms = runtime
                .last_message_timestamp_ms
                .max(last_message_timestamp);
            runtime.status = Some(SessionStatus::Starting);
            runtime.turn = None;
            runtime.pending.clear();
            runtime.pending_user_commands.clear();
            runtime.remote_command = None;
            runtime.progress.clear();
            runtime.turn_entries.clear();
            (runtime.generation, runtime.agent.take(), runtime.pi.take())
        };
        // Drop outside the runtime lock. The old reader may still report an exit; its
        // generation must not overwrite the new process's state or displayed conversation.
        drop(old_agent);
        drop(old_pi);
        match self.start_agent(id, session, generation) {
            Ok(agent) => Ok(agent),
            Err(error) => {
                let mut runtime = session.runtime.lock().unwrap();
                // Ignore the failed child's eventual EOF notification; it must not
                // replace the actionable startup error with a generic exit message.
                runtime.generation += 1;
                runtime.status = Some(SessionStatus::Unavailable);
                runtime.error = Some(error.to_string());
                drop(runtime);
                self.publish_snapshot(id);
                Err(error)
            }
        }
    }

    fn codex_parameters(&self, cwd: &Path) -> Value {
        let full = self.computer.settings.lock().unwrap().codex_full_access;
        json!({"cwd":cwd,"approvalPolicy":if full {"never"} else {"on-request"},"approvalsReviewer":"user","sandbox":if full {"danger-full-access"} else {"workspace-write"},"serviceName":"axo"})
    }

    fn start_agent(
        self: &Arc<Self>,
        id: SessionId,
        session: &Arc<LiveSession>,
        generation: u64,
    ) -> io::Result<Arc<Codex>> {
        let cwd = axo_store::session_initial_pwd(&self.database.lock().unwrap(), id)?;
        let weak = Arc::downgrade(self);
        let live = Arc::downgrade(session);
        let (thread, imported) = {
            let db = self.database.lock().unwrap();
            (
                axo_store::coding::thread_id(&db, id)?,
                axo_store::coding::imported_rollout(&db, id)?,
            )
        };
        let on_event = move |event| {
            if let (Some(backend), Some(session)) = (weak.upgrade(), live.upgrade()) {
                backend.on_event(id, &session, generation, event);
            }
        };
        let config: Vec<String> = Vec::new();
        let agent = Arc::new(if imported.is_some() {
            Codex::spawn_for_import(&self.codex, &cwd, &config, on_event)?
        } else {
            Codex::spawn_with_config(&self.codex, &cwd, &config, on_event)?
        });
        let mut parameters = self.codex_parameters(&cwd);
        let result = match (thread, imported) {
            (Some(thread), Some(path)) => {
                fork_import::resume_params(&mut parameters, &thread, &path);
                let result = agent.request("thread/resume", parameters)?;
                fork_import::verify_resume(&result, &thread, &cwd, &path)?;
                result
            }
            (Some(thread), None) => {
                parameters["threadId"] = json!(thread);
                parameters["excludeTurns"] = json!(true);
                agent.request("thread/resume", parameters)?
            }
            (None, None) => agent.request("thread/start", parameters)?,
            (None, Some(_)) => return Err(invalid("Imported Codex thread identity is missing")),
        };
        let thread = result["thread"]["id"]
            .as_str()
            .ok_or_else(|| io::Error::other("Codex did not return a thread ID"))?;
        axo_store::coding::set_thread_id(&self.database.lock().unwrap(), id, thread)?;
        self.remember_conversation(id, &result)?;
        let mut runtime = session.runtime.lock().unwrap();
        if !agent.is_alive() {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Codex exited while opening the Session",
            ));
        }
        runtime.model = codex_runtime_model(&result);
        runtime.agent = Some(agent.clone());
        runtime.status = Some(SessionStatus::Ready);
        runtime.error = None;
        Ok(agent)
    }

    fn on_event(
        self: &Arc<Self>,
        id: SessionId,
        session: &LiveSession,
        generation: u64,
        event: Value,
    ) {
        let mut runtime = session.runtime.lock().unwrap();
        if runtime.generation != generation {
            return;
        }
        let method = event["method"].as_str().unwrap_or_default();
        if method == "item/completed" {
            let item = &event["params"]["item"];
            if let (Some(item_id), Some((role, text))) = (item["id"].as_str(), message_text(item)) {
                let command = if role == "user" {
                    runtime.pending_user_commands.front().cloned().flatten()
                } else {
                    None
                };
                let started_at_ms = runtime.message_timestamp(item_id);
                match axo_store::coding::save_message_with_metadata(
                    &self.database.lock().unwrap(),
                    id,
                    item_id,
                    role,
                    &text,
                    axo_store::coding::MessageMetadata {
                        command_id: command.as_deref(),
                        started_at_ms: Some(started_at_ms),
                    },
                ) {
                    Ok(true) if role == "user" => {
                        runtime.pending_user_commands.pop_front();
                    }
                    Ok(_) => {}
                    Err(error) => {
                        log::error!("event=catalog.message_failed kind={:?}", error.kind());
                        runtime.error =
                            Some("Could not save the conversation to the catalog".into());
                    }
                }
            }
        }
        match method {
            "turn/started" => {
                runtime.turn = event["params"]["turn"]["id"].as_str().map(str::to_owned);
                runtime.status = Some(SessionStatus::Working);
                runtime.turn_entries.clear();
                runtime.progress.clear();
            }
            "turn/completed" => {
                runtime.turn = None;
                runtime.pending.clear();
                runtime.status = Some(SessionStatus::Ready);
                runtime.remote_command = None;
                runtime.pending_user_commands.clear();
                runtime.turn_entries.clear();
                runtime.progress.clear();
                if event["params"]["turn"]["status"] == "failed" {
                    runtime.error = Some(
                        event["params"]["turn"]["error"]["message"]
                            .as_str()
                            .unwrap_or("Codex turn failed")
                            .into(),
                    );
                }
            }
            "error" => {
                runtime.error = Some(
                    event["params"]["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex error")
                        .into(),
                );
            }
            "axo/codex/exited" => {
                runtime.turn = None;
                runtime.remote_command = None;
                runtime.pending_user_commands.clear();
                runtime.turn_entries.clear();
                runtime.progress.clear();
                runtime.pending.clear();
                runtime.status = Some(SessionStatus::Unavailable);
                runtime.error =
                    Some("Codex app-server exited. Open the session again to reconnect.".into());
            }
            "serverRequest/resolved" => {
                let key = event["params"]["requestId"].to_string();
                runtime.pending.remove(&key);
                if runtime.pending.is_empty() {
                    runtime.status = Some(if runtime.turn.is_some() {
                        SessionStatus::Working
                    } else {
                        SessionStatus::Ready
                    });
                }
            }
            _ => {}
        }
        if method == "item/completed" {
            if let Some(entry) = event["params"]["item"]["id"].as_str() {
                runtime.turn_entries.push(entry.to_owned());
            }
        }
        let progress = if method == "item/agentMessage/delta" {
            let item = event["params"]["itemId"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            // A completion is final. Replayed deltas must not resurrect its partial row.
            if runtime.turn.is_none() || runtime.turn_entries.contains(&item) {
                None
            } else {
                let started_at_ms = runtime.message_timestamp(&item);
                let message = runtime
                    .progress
                    .entry(item)
                    .or_insert_with(|| StreamingMessage {
                        text: String::new(),
                        started_at_ms,
                    });
                if message.text.len() < 128 * 1024 {
                    message
                        .text
                        .push_str(event["params"]["delta"].as_str().unwrap_or_default());
                }
                Some(
                    json!({"type":"message_update","message":{"role":"assistant",
                    "content":[{"type":"text","text":message.text}],"timestamp":message.started_at_ms}}),
                )
            }
        } else {
            None
        };
        if event.get("id").is_some() {
            let key = event["id"].to_string();
            runtime.pending.insert(key.clone(), event.clone());
            runtime.status = Some(SessionStatus::NeedsAttention);
            let confirmation = if matches!(
                method,
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval"
            ) {
                if method == "item/commandExecution/requestApproval" {
                    command_approval_message(&event["params"])
                } else {
                    Some(format!("Codex requests permission:\n{}", event["params"]))
                }
            } else if method == "mcpServer/elicitation/request" {
                elicitation::confirmation_message(&event["params"])
            } else {
                None
            };
            if let Some(message) = confirmation {
                // A remote approval must contain the entire action being approved. Larger
                // requests stay on the PC, rather than authorizing an unseen truncation.
                if message.chars().count() <= axo_protocol::elicitation::MAX_MESSAGE_CHARS {
                    if let Ok(question) = axo_protocol::new_uuid_v4() {
                        let now = axo_store::unix_timestamp().max(0) as u64 * 1000;
                        let elicitation = axo_protocol::elicitation::Elicitation {
                            id: question.clone(),
                            session_id: id,
                            kind: axo_protocol::elicitation::ElicitationKind::Confirm,
                            asked_by: axo_protocol::elicitation::Asker::Agent,
                            title: None,
                            message,
                            input: None,
                            form: None,
                            url: None,
                            created_at: now,
                            expires_at: now + axo_protocol::elicitation::TIMEOUT_MS,
                        };
                        runtime
                            .remote_questions
                            .insert(question, (key, elicitation.clone()));
                        self.publish(Event::ElicitationRequested { elicitation });
                    }
                }
            }
        }
        let expired = runtime
            .remote_questions
            .iter()
            .filter(|(_, (request, _))| !runtime.pending.contains_key(request))
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for question in expired {
            runtime.remote_questions.remove(&question);
            self.publish(Event::ElicitationResolved {
                id: question,
                session_id: id,
                action: axo_protocol::elicitation::ElicitationAction::Cancel,
            });
        }
        runtime.sequence += 1;
        let sequence = runtime.sequence;
        let raw_event = event.clone();
        let changed = matches!(
            method,
            "turn/started"
                | "turn/completed"
                | "axo/codex/exited"
                | "item/completed"
                | "serverRequest/resolved"
        ) || event.get("id").is_some();
        let settled = method == "turn/completed";
        if settled {
            // Never request on the reader callback itself: it also delivers the reply.
            let backend = self.clone();
            std::thread::spawn(move || {
                if let Err(error) = backend.locate_conversation(id) {
                    log::warn!(
                        "event=codex.conversation_unlocated error_kind={:?}",
                        error.kind()
                    );
                }
            });
            let backend = self.clone();
            std::thread::spawn(move || backend.drain(id));
        }
        let envelope = json!({"sequence":sequence,"event":event});
        runtime.event_bytes += envelope.to_string().len();
        runtime.events.push_back(envelope);
        while runtime.events.len() > MAX_EVENTS
            || (runtime.events.len() > 1 && runtime.event_bytes > MAX_EVENT_BYTES)
        {
            if let Some(old) = runtime.events.pop_front() {
                runtime.event_bytes = runtime.event_bytes.saturating_sub(old.to_string().len());
            }
        }
        drop(runtime);
        self.publish(Event::PiEvent {
            session_id: id,
            pi_session_id: id.to_string(),
            stream_id: generation.to_string(),
            sequence,
            name: "codex.event".into(),
            data: raw_event,
        });
        if let Some(data) = progress {
            self.publish(Event::PiEvent {
                session_id: id,
                pi_session_id: id.to_string(),
                stream_id: generation.to_string(),
                sequence,
                name: "message.update".into(),
                data,
            });
        }
        if settled {
            self.publish(Event::PiEvent {
                session_id: id,
                pi_session_id: id.to_string(),
                stream_id: generation.to_string(),
                sequence,
                name: "agent.settled".into(),
                data: Value::Null,
            });
        }
        if changed {
            self.publish_snapshot(id);
        }
    }
}

fn canonical_directory(path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(invalid("Choose an existing absolute workspace directory"));
    }
    // Windows canonical paths may contain the extended-path prefix; strip it for CLI compatibility.
    let canonical = std::fs::canonicalize(path)?;
    let text = canonical.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return Ok(PathBuf::from(format!(r"\\{unc}")));
    }
    Ok(text
        .strip_prefix(r"\\?\")
        .map(PathBuf::from)
        .unwrap_or(canonical))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn command_question_shows_the_action_and_omits_transport_metadata() {
        let mut params = json!({"threadId":"internal","command":"build --test","cwd":"C:\\src","reason":"Verify installation"});
        assert_eq!(
            command_approval_message(&params).as_deref(),
            Some(
                "Allow Codex to run this command?\n\nbuild --test\n\nWorking directory: C:\\src\n\nReason: Verify installation"
            )
        );
        params["additionalPermissions"] = json!({"network":true});
        assert!(command_approval_message(&params).is_none());
    }

    fn backend() -> Backend {
        let mut db = axo_store::Connection::open_in_memory().unwrap();
        axo_store::initialize_database(&mut db).unwrap();
        axo_store::coding::initialize(&db).unwrap();
        axo_store::coding::initialize_forks(&db).unwrap();
        Backend {
            computer: computer::Computer::default(),
            pipe: String::new(),
            database: Mutex::new(db),
            transcripts: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            codex: PathBuf::from("codex"),
            pi_bundle: None,
            fork_codex: false,
            stop: tokio::sync::Notify::new(),
            directory: std::env::temp_dir(),
            relay: Mutex::new(None),
            events: events::Events::default(),
        }
    }

    #[test]
    fn late_exit_from_old_process_cannot_disconnect_replacement() {
        let backend = backend();
        let session = LiveSession::default();
        {
            let mut r = session.runtime.lock().unwrap();
            r.generation = 2;
            r.status = Some(SessionStatus::Ready);
        }
        Arc::new(backend).on_event(
            SessionId::new_v4().unwrap(),
            &session,
            1,
            json!({"method":"axo/codex/exited","params":{}}),
        );
        let r = session.runtime.lock().unwrap();
        assert_eq!(r.status, Some(SessionStatus::Ready));
        assert_eq!(r.sequence, 0);
    }
    #[tokio::test]
    async fn a_new_subscriber_gets_existing_folder_sessions_with_their_actual_agent() {
        let backend = backend();
        let folder = std::env::temp_dir();
        let created = backend
            .create_session(
                serde_json::from_value(json!({
                    "folder": folder, "agent": "codex", "name": "Native snapshot fixture"
                }))
                .unwrap(),
            )
            .unwrap();
        let record: axo_protocol::SessionRecord = serde_json::from_value(created).unwrap();
        assert_eq!(record.agent, axo_protocol::agent::AgentKind::Codex);
        assert_eq!(record.folder, canonical_directory(&folder).unwrap());
        let subscription = backend.subscribe(None, false).unwrap();
        let events = backend
            .events
            .next(&subscription, std::time::Duration::from_secs(1), 128)
            .await
            .unwrap();
        assert!(events.iter().any(|event| matches!(event.as_ref(),
            Event::SessionSnapshot { session } if session.id == record.id && session.agent == record.agent)));
        backend.unsubscribe(&subscription).unwrap();
    }

    #[test]
    fn native_activity_is_cached_and_retained_when_its_source_is_temporarily_missing() {
        let mut backend = backend();
        let root =
            std::env::temp_dir().join(format!("axo-history-{}", SessionId::new_v4().unwrap()));
        std::fs::create_dir_all(&root).unwrap();
        backend.directory = root.clone();
        let id = SessionId::new_v4().unwrap();
        let source = root.join("native.jsonl");
        let native = [
            json!({"type":"session_meta","timestamp":"2026-01-01T00:00:00Z","payload":{"id":"native"}}),
            json!({"type":"response_item","timestamp":"2026-01-01T00:00:01Z","payload":{"type":"function_call","name":"bash","call_id":"tool","arguments":"{\"command\":\"fixture\"}"}}),
            json!({"type":"response_item","timestamp":"2026-01-01T00:00:02Z","payload":{"type":"function_call_output","call_id":"tool","output":"retained tool output"}}),
        ].iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        std::fs::write(&source, native + "\n").unwrap();
        {
            let db = backend.database.lock().unwrap();
            axo_store::coding::insert_session(&db, id, &root, "History", None).unwrap();
            axo_store::coding::set_conversation_path(&db, id, &source).unwrap();
            axo_store::coding::save_message(&db, id, "reply", "assistant", "first reply").unwrap();
        }
        let path = backend.write_transcript(id).unwrap();
        assert!(
            std::fs::read_to_string(&path)
                .unwrap()
                .contains("retained tool output")
        );
        let stamp = std::fs::metadata(&path).unwrap().modified().unwrap();
        backend.write_transcript(id).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), stamp);
        {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&source)
                .unwrap();
            writeln!(file, "{}", json!({"type":"response_item","timestamp":"2026-01-01T00:00:03Z","payload":{"type":"function_call","name":"bash","call_id":"tool-2","arguments":"{}"}})).unwrap();
            writeln!(file, "{}", json!({"type":"response_item","timestamp":"2026-01-01T00:00:04Z","payload":{"type":"function_call_output","call_id":"tool-2","output":"new tool output"}})).unwrap();
        }
        backend.write_transcript(id).unwrap();
        assert!(
            std::fs::read_to_string(&path)
                .unwrap()
                .contains("new tool output")
        );
        let archived = root.join("native.moved");
        std::fs::rename(&source, &archived).unwrap();
        axo_store::coding::save_message(
            &backend.database.lock().unwrap(),
            id,
            "reply",
            "assistant",
            "updated reply",
        )
        .unwrap();
        backend.write_transcript(id).unwrap();
        let retained = std::fs::read_to_string(&path).unwrap();
        assert!(retained.contains("retained tool output") && retained.contains("updated reply"));
        std::fs::rename(&archived, &source).unwrap();
        backend.write_transcript(id).unwrap();
        let restored = std::fs::read_to_string(&path).unwrap();
        let results = restored
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|record| {
                record["message"]["role"] == "toolResult"
                    && record["message"]["toolCallId"] == "tool"
            })
            .count();
        assert_eq!(results, 1);
        drop(backend);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pi_messages_after_a_daemon_restart_do_not_overwrite_earlier_ones() {
        let backend = Arc::new(backend());
        let id = SessionId::new_v4().unwrap();
        axo_store::coding::insert_session_for_agent(
            &backend.database.lock().unwrap(),
            id,
            &std::env::temp_dir(),
            "Pi",
            None,
            AgentKind::Pi,
        )
        .unwrap();
        for text in ["before restart", "after restart"] {
            // A restarted daemon has fresh runtime state, seeded as `connect_pi` does.
            let session = LiveSession::default();
            session.runtime.lock().unwrap().last_message_timestamp_ms =
                axo_store::coding::last_message_timestamp(&backend.database.lock().unwrap(), id)
                    .unwrap();
            backend.on_pi_event(
                id,
                &session,
                0,
                json!({"type":"message_end","message":{"role":"assistant","content":text}}),
            );
        }
        let messages =
            axo_store::coding::messages(&backend.database.lock().unwrap(), id, 0).unwrap();
        let texts: Vec<_> = messages
            .iter()
            .map(|m| m["text"].as_str().unwrap())
            .collect();
        assert_eq!(texts, ["before restart", "after restart"]);
    }

    #[test]
    fn reply_stamps_are_distinct_even_when_the_clock_has_not_advanced() {
        let mut runtime = Runtime::default();
        let first = runtime.next_message_timestamp();
        let second = runtime.next_message_timestamp();
        assert!(second > first);
        runtime.progress.insert(
            "item".into(),
            StreamingMessage {
                text: String::new(),
                started_at_ms: first,
            },
        );
        assert_eq!(runtime.message_timestamp("item"), first);
    }

    #[test]
    fn windows_negotiation_does_not_claim_apple_or_pi_features() {
        assert!(METHODS.contains(&method::SESSION_PROMPT));
        assert!(!METHODS.contains(&method::SESSION_PI_RESTART_FORCE));
        assert!(METHODS.contains(&method::RELAY_CONNECT));
    }
    #[test]
    fn unknown_or_misspelled_parameters_are_rejected() {
        assert!(serde_json::from_value::<Poll>(json!({"sessionId":"bad","after":0})).is_err());
        assert!(
            serde_json::from_value::<Messages>(
                json!({"sessionId":SessionId::new_v4().unwrap(),"aftr":1})
            )
            .is_err()
        );
    }
}
