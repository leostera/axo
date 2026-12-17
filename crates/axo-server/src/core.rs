//! What every part of axod shares (RFD0041): the store, events, the catalog, where things live,
//! and the services that are not about any one Session: questions, computer use, this Mac's input
//! key, the account's assets, and each folder's git state. Nothing here holds a lock across
//! anything slow; each Session's own state is its task's.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axo_computer_use::{ComputerHost, ComputerUse};
use axo_protocol::elicitation::{Asker, InputRequest};
use axo_protocol::{Event, SessionId, Viewport};
use axo_questions::{Answer, Questions, QuestionsHost};
use jsonrpc_core::Error as RpcError;
use tokio::sync::{Notify, watch};

use crate::catalog::Catalog;
use crate::events::Events;
use crate::peers::Peers;
use crate::settings::Settings;
use crate::store::Store;
use crate::transcripts::PiDirectories;
use crate::workspace_state::WorkspaceStates;

/// How long a focus a Pi's `/resume` asked for is handed to a client that lists Sessions.
const PENDING_FOCUS_LIFETIME: Duration = Duration::from_secs(10);

pub(crate) struct Core {
    pub(crate) store: Store,
    pub(crate) events: Events,
    pub(crate) catalog: Catalog,
    /// The open Sessions' tasks.
    pub(crate) registry: crate::sessions::Registry,
    pub(crate) host_id: String,
    /// This run's identity of the Mac, new each start.
    pub(crate) host_generation: String,
    /// The user's home directory, canonical: where a Session starts when nothing says where.
    pub(crate) home: PathBuf,
    pub(crate) attach_socket_path: PathBuf,
    /// Where axod listens, for agents that call back into it (RFD0015).
    pub(crate) agent_socket: PathBuf,
    pub(crate) pi_directories: PiDirectories,
    /// Every Mac's transcripts by host (RFD0022); other Macs' are copies.
    pub(crate) sessions_directory: PathBuf,
    pub(crate) settings: Mutex<Settings>,
    pub(crate) local_pins: crate::local_pins::LocalPins,
    pub(crate) terminal_clients: crate::terminal_clients::TerminalClients,
    /// The latest client's terminal area; panes no client is attached to are sized from it.
    pub(crate) viewport: watch::Sender<Option<Viewport>>,
    /// Every Pi holds its read end, and goes when axod does (RFD0041).
    pub(crate) lifeline: axo_agent::Lifeline,
    /// Notified when something changes in the bridge sockets' directory.
    pub(crate) bridges_changed: Arc<Notify>,
    /// Who prompted whom, for the agents' rate limits.
    pub(crate) provenance: Mutex<crate::session::prompts::PromptProvenance>,
    pub(crate) timers: crate::timers::Timers,
    /// Managed-agents submission wakeup coordinator (RFD0101).
    pub(crate) submissions: crate::agents::tracker::SubmissionTracker,
    /// Pis being launched, or stopped because their Session moved on meanwhile.
    pub(crate) pi_launches: crate::session::pi::PiLaunches,
    /// Limits simultaneous Pi process launches (prevents restart thundering-herd auth timeouts).
    pub(crate) pi_launch_permits: Arc<tokio::sync::Semaphore>,
    /// Archived Sessions being reopened: their transcripts are not deleted meanwhile (RFD0027).
    pub(crate) reopening: Mutex<HashSet<SessionId>>,
    /// Each Session's folder as git saw it when its agent last settled (RFD0022).
    pub(crate) workspace_states: WorkspaceStates,
    /// The other Macs and their Sessions' panes here (RFD0024).
    pub(crate) peers: Peers,
    /// Codex's and OpenCode's servers, which their Sessions' tools run under (RFD0072, RFD0073).
    pub(crate) agent_servers: Arc<crate::callers::AgentServers>,
    /// What agents here are asking the person (RFD0029).
    pub(crate) questions: Arc<Questions>,
    /// Computer use here (RFD0028).
    pub(crate) computer: Arc<ComputerUse>,
    /// The account's assets while the relay is connected (RFD0030).
    pub(crate) assets: Arc<axo_assets::AssetSlot>,
    /// This Mac's input key (RFD0029).
    pub(crate) input_keys: crate::input_key::InputKeys,
    /// Ambient kernel-verified SUDO_ASKPASS server for unexpected sudo prompts.
    pub(crate) askpass: Option<crate::askpass::Askpass>,
    /// The focus a Pi's `/resume` asked for, for clients that list rather than stream.
    pending_focus: Mutex<Option<(SessionId, Instant)>>,
    /// Set once axod has started its Pis (see `registry::Launch`).
    pub(crate) ready: AtomicBool,
    /// Set as axod begins to stop: nothing new starts.
    pub(crate) stopping: AtomicBool,
}

/// What `Core::new` needs that is decided at startup.
pub(crate) struct CoreParts {
    pub(crate) store: Store,
    pub(crate) host_id: String,
    pub(crate) host_generation: String,
    pub(crate) home: PathBuf,
    pub(crate) attach_socket_path: PathBuf,
    pub(crate) agent_socket: PathBuf,
    pub(crate) pi_directories: PiDirectories,
    pub(crate) sessions_directory: PathBuf,
    pub(crate) settings: Settings,
    pub(crate) viewport: Option<Viewport>,
    pub(crate) lifeline: axo_agent::Lifeline,
    pub(crate) askpass: Option<crate::askpass::Askpass>,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Core {
    pub(crate) fn new(parts: CoreParts) -> Self {
        #[cfg(target_os = "linux")]
        let computer = Arc::new(axo_computer_use::ComputerUse::with_privacy_file(
            parts
                .agent_socket
                .parent()
                .unwrap_or(&parts.home)
                .join("gui-privacy.json"),
        ));
        #[cfg(not(target_os = "linux"))]
        let computer = Arc::default();
        Self {
            store: parts.store,
            events: Events::default(),
            catalog: Catalog::default(),
            registry: crate::sessions::Registry::default(),
            host_id: parts.host_id,
            host_generation: parts.host_generation,
            home: parts.home,
            attach_socket_path: parts.attach_socket_path,
            agent_socket: parts.agent_socket,
            pi_directories: parts.pi_directories,
            sessions_directory: parts.sessions_directory,
            settings: Mutex::new(parts.settings),
            local_pins: crate::local_pins::LocalPins::default(),
            terminal_clients: Default::default(),
            viewport: watch::channel(parts.viewport).0,
            lifeline: parts.lifeline,
            bridges_changed: Arc::new(Notify::new()),
            provenance: Mutex::default(),
            timers: crate::timers::Timers::default(),
            submissions: crate::agents::tracker::SubmissionTracker::default(),
            pi_launches: Default::default(),
            pi_launch_permits: Arc::new(tokio::sync::Semaphore::new(4)),
            reopening: Mutex::default(),
            workspace_states: WorkspaceStates::default(),
            peers: Peers::default(),
            agent_servers: Arc::default(),
            questions: Arc::default(),
            computer,
            assets: Arc::default(),
            input_keys: Default::default(),
            askpass: parts.askpass,
            pending_focus: Mutex::default(),
            ready: AtomicBool::new(false),
            stopping: AtomicBool::new(false),
        }
    }

    pub(crate) fn settings(&self) -> Settings {
        lock(&self.settings).clone()
    }

    pub(crate) fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::Acquire)
    }

    /// Clients focus `session_id`: live subscribers at once, and a client that lists Sessions
    /// within a short window, so a much later resync cannot replay a stale focus change.
    pub(crate) fn request_focus(&self, session_id: SessionId) {
        self.events.publish(Event::SessionFocus { session_id });
        *lock(&self.pending_focus) = Some((session_id, Instant::now()));
    }

    pub(crate) fn take_pending_focus(&self) -> Option<SessionId> {
        lock(&self.pending_focus)
            .take()
            .filter(|(_, requested)| requested.elapsed() < PENDING_FOCUS_LIFETIME)
            .map(|(session_id, _)| session_id)
    }

    /// Asks for a form and waits; an accepted form comes with its values.
    pub(crate) async fn ask_with(
        &self,
        session_id: SessionId,
        message: &str,
        asked_by: Asker,
        input: Option<InputRequest>,
        timeout: Duration,
    ) -> Result<Answer, RpcError> {
        self.questions
            .ask_with(self, session_id, message, asked_by, input, timeout)
            .await
    }
}

impl QuestionsHost for Core {
    fn has_session(&self, session: SessionId) -> bool {
        !self.is_stopping() && self.catalog.contains(session)
    }

    fn publish(&self, event: Event) {
        // Establish scheduling protection before any client can answer and then press Send.
        if let Event::ElicitationRequested { elicitation } = &event
            && let Some(session) = self.registry.get(elicitation.session_id)
        {
            let question = elicitation.clone();
            session.post(move |session| {
                session.protect_human_turn();
                session.show_pi_agent_question(question);
            });
        }
        if let Event::ElicitationResolved { session_id, id, .. } = &event
            && let Some(session) = self.registry.get(*session_id)
        {
            let id = id.clone();
            session.post(move |session| session.dismiss_pi_agent_question(&id));
        }
        self.events.publish(event);
    }

    fn input_key(&self) -> Option<&axo_seal::InputKey> {
        self.input_keys.loaded()
    }

    fn act_as(&self, session: SessionId) -> Result<(), jsonrpc_core::Error> {
        crate::callers::act_as(self, &axo_ipc::peer::current(), session)
    }
}

impl ComputerHost for Core {
    fn ask_with<'a>(
        &'a self,
        session_id: SessionId,
        message: &'a str,
        asked_by: Asker,
        input: Option<InputRequest>,
        timeout: Duration,
    ) -> axo_computer_use::HostFuture<'a, Result<Answer, RpcError>> {
        Box::pin(Core::ask_with(
            self, session_id, message, asked_by, input, timeout,
        ))
    }

    fn input_key(&self) -> axo_computer_use::HostFuture<'_, Option<&axo_seal::InputKey>> {
        Box::pin(self.input_keys.get())
    }

    #[cfg(target_os = "linux")]
    fn sudo_context(&self, session: SessionId) -> Option<axo_computer_use::SudoContext> {
        let directory = self
            .catalog
            .view()
            .sessions
            .get(&session)?
            .record
            .folder
            .clone();
        let executable = std::env::current_exe().ok()?;
        axo_computer_use::SudoContext::new(directory, executable.parent()?.join("axo-askpass")).ok()
    }
    fn agent_socket(&self) -> Option<PathBuf> {
        Some(self.agent_socket.clone())
    }
}
