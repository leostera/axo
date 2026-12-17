//! The host's connection to the Axo relay: one authenticated WebSocket per linked host,
//! reconnected with backoff, over which remote clients list, create and drive Sessions.
//!
//! - `status`: the connection state Axo.app shows, and its manual retry.
//! - `socket`: connecting, and reading and sending whole messages (shared with `peers`).
//! - `session`: one connected session: negotiate, register, then serve until it closes.
//!
//! The connection is a task on axod's runtime (RFD0034, step 7). It waits on the socket, local
//! events, the outgoing queue, the heartbeat, stopping and the control's wake-up at once;
//! nothing polls, and whatever blocks (the Keychain, the host's answers, jobs) runs on the
//! blocking pool.
//! - `dispatch`: answering `axo.remote.*` requests through the host.
//! - `jobs`: bash, computer use, inference and sign-ins, each on a task of its own.
//! - `prompts`: the account's prompts, in the order they came, one Session at a time.
//! - `elicitation`: a person's answers to an agent's questions (RFD0029).
//! - `wire`: the JSON-RPC message types.

mod elicitation;
mod forward;
mod jobs;
mod owned_jobs;
mod prompts;
mod session;
mod socket;
mod status;
#[cfg(test)]
mod test_support;
mod wire;

pub use session::current_timestamp;
pub(crate) use socket::{
    MAX_FRAME_BYTES, RelaySink, RelayStream, connect_websocket, host_websocket_request, receive,
    send_json,
};
pub use status::{RelayControl, unavailable_status};

use std::io;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use axo_ipc::Stop;

use axo_protocol::HostKind;
use elicitation::ELICITATION_REQUESTED;
use futures_util::StreamExt;
use session::{RelaySessionContext, answer_requests, relay_session, rpc_call};
use socket::relay_websocket_request;
use tungstenite::protocol::WebSocketConfig;
use wire::{HOST_CAPABILITIES, HostRegistration, NegotiateParams};

use crate::credential::HostCredentialStore;
use crate::endpoint::RelayEndpoint;
use crate::fragments::Reassembler;
use crate::host::RelayHost;
use crate::link::{AccountLink, HostLinkStore, host_label};
use crate::outbound::{Priority, RelayChannel};
use crate::peers::{PeersDependencies, PeersWorker};
use crate::sync::{SyncStore, SyncWaker, SyncWorker};

/// How often axod renews its lease on the HostDO: `LIMITS.heartbeatMs` (RFD0037).
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);
const MAX_RECONNECT_DELAY: Duration = Duration::from_secs(30);
const FIRST_RECONNECT_DELAY: Duration = Duration::from_secs(1);

/// The wait before the next connection attempt: a second at first, doubling across attempts that
/// fail, up to [`MAX_RECONNECT_DELAY`]. A connection that registered starts it over, however long
/// it lived and however it ended, so a socket dropped after hours comes back in a second.
struct Backoff {
    delay: Duration,
}

impl Backoff {
    fn new() -> Self {
        Self {
            delay: FIRST_RECONNECT_DELAY,
        }
    }

    fn reset(&mut self) {
        self.delay = FIRST_RECONNECT_DELAY;
    }

    /// The wait before this attempt; the next one waits twice as long.
    fn next(&mut self) -> Duration {
        let delay = self.delay;
        self.delay = (delay * 2).min(MAX_RECONNECT_DELAY);
        delay
    }
}

/// How one connection ended.
struct ConnectionEnd {
    /// It got as far as `axo.host.register`, so this Mac was online.
    registered: bool,
    result: io::Result<()>,
}

#[cfg(not(windows))]
const NOT_LINKED: &str = "This Mac is not linked to an Axo account.";
#[cfg(windows)]
const NOT_LINKED: &str = "This PC is not linked to an Axo account.";

pub struct RelayWorker {
    stop: Stop,
    control: Arc<RelayControl>,
    channel: Arc<RelayChannel>,
    task: Option<tokio::task::JoinHandle<()>>,
    waker: SyncWaker,
    /// Uploads every Session's transcript while the socket is open (RFD0018).
    sync: SyncWorker,
    /// Keeps this Mac's copy of the other Macs' Sessions (RFD0022).
    peers: Option<PeersWorker>,
}

/// What the relay worker needs from axod.
pub struct RelayDependencies {
    pub host: Arc<dyn RelayHost>,
    /// What the uploader reads and keeps (RFD0018).
    pub sync: Arc<dyn SyncStore>,
    pub endpoint: RelayEndpoint,
    pub links: Arc<dyn HostLinkStore>,
    pub credentials: Arc<dyn HostCredentialStore>,
    /// Where the other Macs' Sessions are copied (RFD0022); None copies nothing.
    pub peers: Option<crate::peers::PeersPaths>,
    /// Where prompts' attachments are fetched to, `~/.axo/assets` (RFD0030); None refuses
    /// prompts that have any.
    pub assets_directory: Option<std::path::PathBuf>,
}

/// How long stopping waits for the connection to say goodbye.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(5);

impl RelayWorker {
    /// Starts the connection on `runtime`. It stays idle until the host is linked, then keeps one
    /// authenticated connection to the relay, reconnecting with backoff, until `stop`.
    pub fn start(
        dependencies: RelayDependencies,
        runtime: tokio::runtime::Handle,
        stop: Stop,
    ) -> io::Result<Self> {
        if let Some(directory) = dependencies.assets_directory.clone() {
            // What an older Axo left readable by other users is closed (see `assets`).
            runtime.spawn_blocking(move || {
                if let Err(error) = crate::assets::make_private(&directory) {
                    log::warn!("event=assets.make_private_failed error={error}");
                }
            });
        }
        let observed_host = Arc::downgrade(&dependencies.host);
        let control = Arc::new(
            RelayControl::new(host_label(), HostKind::current()).with_observer(Box::new(
                move |status| {
                    if let Some(host) = observed_host.upgrade() {
                        host.publish_relay_status(status);
                    }
                },
            )),
        );
        let channel = RelayChannel::new();
        let waker = SyncWaker::default();
        let sync = SyncWorker::start(
            Arc::clone(&dependencies.sync),
            dependencies.host.identity().clone(),
            Arc::clone(&channel),
            waker.clone(),
            runtime.clone(),
            stop.clone(),
        )?;
        let peers = match dependencies.peers.clone() {
            Some(paths) => Some(PeersWorker::start(
                PeersDependencies {
                    host_id: dependencies.host.identity().host_id.clone(),
                    endpoint: dependencies.endpoint.clone(),
                    links: Arc::clone(&dependencies.links),
                    credentials: Arc::clone(&dependencies.credentials),
                    sessions_directory: paths.sessions_directory,
                    index: paths.index,
                    live: paths.live,
                },
                runtime.clone(),
                stop.clone(),
            )?),
            None => None,
        };
        let task = runtime.spawn(run_reconnect_loop(
            Arc::new(dependencies),
            stop.clone(),
            Arc::clone(&control),
            Arc::clone(&channel),
            waker.clone(),
        ));
        Ok(Self {
            stop,
            control,
            channel,
            task: Some(task),
            waker,
            sync,
            peers,
        })
    }

    pub fn control_handle(&self) -> Arc<RelayControl> {
        Arc::clone(&self.control)
    }

    /// What other threads use to send requests and notifications to the cloud.
    pub fn channel_handle(&self) -> Arc<RelayChannel> {
        Arc::clone(&self.channel)
    }

    /// Stops the connection and waits for it to close. Await it on axod's runtime.
    pub async fn shutdown(&mut self) {
        self.stop.stop();
        self.waker.wake();
        crate::finish_task(&mut self.task, SHUTDOWN_WAIT).await;
        self.sync.join().await;
        if let Some(peers) = &mut self.peers {
            peers.join().await;
        }
    }
}

impl Drop for RelayWorker {
    fn drop(&mut self) {
        self.stop.stop();
        self.waker.wake();
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

/// The asset sweep of one socket, stopped when the socket ends.
struct SweepTask(tokio::task::JoinHandle<()>);

impl Drop for SweepTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Sweeps the assets folder now and every [`crate::assets::SWEEP_EVERY`] after.
async fn keep_swept(source: crate::assets::AssetSource) {
    loop {
        if let Err(error) = crate::assets::sweep(&source).await {
            log::warn!("event=assets.sweep_failed error={error}");
        }
        tokio::time::sleep(crate::assets::SWEEP_EVERY).await;
    }
}

async fn run_reconnect_loop(
    dependencies: Arc<RelayDependencies>,
    stop: Stop,
    control: Arc<RelayControl>,
    channel: Arc<RelayChannel>,
    waker: SyncWaker,
) {
    let mut backoff = Backoff::new();
    while !stop.is_stopped() {
        let link = match dependencies.links.load_link().await {
            Ok(link) => link,
            Err(error) => {
                control.mark_disconnected(&error);
                log::warn!("event=relay.link_unavailable reason={error}");
                wait_for_reconnect(&control, &stop, backoff.next()).await;
                continue;
            }
        };
        // Only a linked host connects; linking requests a reconnect, which ends this wait.
        let Some(account) = link.account().cloned() else {
            control.mark_disconnected(NOT_LINKED);
            backoff.reset();
            wait_for_reconnect(&control, &stop, FIRST_RECONNECT_DELAY).await;
            continue;
        };

        control.mark_connecting();
        let end = run_connection(&dependencies, account, &stop, &control, &channel, &waker).await;
        match end.result {
            Ok(()) if stop.is_stopped() => break,
            Ok(()) => {
                control.mark_disconnected("relay connection ended");
                log::warn!("event=relay.connection_ended");
            }
            Err(error) => {
                control.mark_disconnected(&error);
                log::warn!("event=relay.connection_retry reason={error}");
            }
        }
        if stop.is_stopped() {
            break;
        }
        if end.registered {
            backoff.reset();
        }
        if wait_for_reconnect(&control, &stop, backoff.next()).await {
            backoff.reset();
        }
    }
}

/// Waits `delay`, or less if a reconnect is asked for (true) or axod stops.
async fn wait_for_reconnect(control: &RelayControl, stop: &Stop, delay: Duration) -> bool {
    let until = Instant::now() + delay;
    loop {
        if stop.is_stopped() {
            return false;
        }
        if control.reconnect_requested.swap(false, Ordering::Relaxed) {
            return true;
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        tokio::select! {
            () = tokio::time::sleep(left) => {}
            () = control.woken() => {}
            () = stop.stopped() => {}
        }
    }
}

async fn run_connection(
    dependencies: &RelayDependencies,
    account: AccountLink,
    stop: &Stop,
    control: &Arc<RelayControl>,
    channel: &Arc<RelayChannel>,
    waker: &SyncWaker,
) -> ConnectionEnd {
    let mut registered = false;
    let result = connect_and_serve(
        dependencies,
        account,
        stop,
        control,
        channel,
        waker,
        &mut registered,
    )
    .await;
    ConnectionEnd { registered, result }
}

/// Connects, registers (setting `registered`), and serves the socket until it ends.
async fn connect_and_serve(
    dependencies: &RelayDependencies,
    account: AccountLink,
    stop: &Stop,
    control: &Arc<RelayControl>,
    channel: &Arc<RelayChannel>,
    waker: &SyncWaker,
    registered: &mut bool,
) -> io::Result<()> {
    let sessions = &dependencies.host;
    let identity = sessions.identity().clone();
    let request = {
        let (endpoint, account, host_id, credentials) = (
            dependencies.endpoint.clone(),
            account.clone(),
            identity.host_id.clone(),
            Arc::clone(&dependencies.credentials),
        );
        // The credential comes from the Keychain, which may take its time.
        crate::blocking(move || {
            relay_websocket_request(&endpoint, &account, &host_id, credentials.as_ref())
        })
        .await?
    };

    let websocket_config = WebSocketConfig::default()
        .read_buffer_size(8192)
        .write_buffer_size(4096)
        .max_write_buffer_size(131_072)
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let socket = connect_websocket(request, websocket_config).await?;
    let (mut sink, mut stream) = socket.split();

    let mut request_number = 0_u64;
    // Partial messages die with this socket (RFD0016, Transport).
    let mut reassembler = Reassembler::default();
    rpc_call(
        &mut sink,
        &mut stream,
        &mut reassembler,
        &mut request_number,
        "axo.protocol.negotiate",
        NegotiateParams {
            protocol_version: axo_protocol::rpc::PROTOCOL_VERSION,
        },
        sessions,
        control,
    )
    .await?;
    let subscription_id = sessions.subscribe_remote_events()?;
    let unsubscribe = |subscription_id: &str| {
        let _ = sessions.unsubscribe_remote_events(subscription_id);
    };
    let label = host_label();
    let registration = HostRegistration {
        protocol_version: axo_protocol::rpc::PROTOCOL_VERSION,
        host_id: &identity.host_id,
        host_generation: &identity.host_generation,
        label: &label,
        host_kind: HostKind::current(),
        model: crate::model::host_model(),
        capabilities: HOST_CAPABILITIES,
        sessions: [],
    };
    if let Err(error) = rpc_call(
        &mut sink,
        &mut stream,
        &mut reassembler,
        &mut request_number,
        "axo.host.register",
        registration,
        sessions,
        control,
    )
    .await
    {
        unsubscribe(&subscription_id);
        return Err(error);
    }
    control.mark_connected();
    *registered = true;

    // Tasks queue onto this socket only while it lives (RFD0016, Transport).
    let socket = channel.attach();
    // Ask the account to replay assignments on each connection, including for
    // sessions prompted locally. Older relays ignore unrecognized notifications.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let _ = channel.notify(
        "axo.host.context.ready",
        serde_json::json!({}),
        Priority::Control,
    );
    // A new socket needs a new handshake: the uploader starts it now.
    waker.wake();
    // What agents are asking the person goes up again on every socket (RFD0029).
    for elicitation in sessions.pending_elicitations() {
        let _ = channel.notify(
            ELICITATION_REQUESTED,
            serde_json::to_value(&elicitation).expect("an elicitation serializes"),
            Priority::Control,
        );
    }
    let assets =
        dependencies
            .assets_directory
            .as_ref()
            .map(|directory| crate::assets::AssetSource {
                endpoint: dependencies.endpoint.clone(),
                account: account.clone(),
                host_id: identity.host_id.clone(),
                credentials: Arc::clone(&dependencies.credentials),
                directory: directory.clone(),
            });
    // Local callers fetch the account's assets through this socket's account while it lives.
    sessions.set_asset_source(assets.clone());
    // The person's deletes reach this Mac's copies while the socket lives (RFD0074).
    let _sweeping = assets
        .clone()
        .map(|source| SweepTask(tokio::spawn(keep_swept(source))));
    let context = Arc::new(RelaySessionContext {
        sessions: Arc::clone(sessions),
        identity,
        subscription_id: subscription_id.clone(),
        stop: stop.clone(),
        control: Arc::clone(control),
        channel: Arc::clone(channel),
        replies: socket.replies.clone(),
        waker: waker.clone(),
        socket_id: format!("axod-{}-{}", std::process::id(), socket.epoch),
        account_id: account.account_id().to_owned(),
        assets,
        jobs: Arc::new(owned_jobs::OwnedJobs::default()),
        prompts: prompts::PromptLanes::new(Arc::clone(sessions), socket.replies),
    });
    // The host\'s answers, in order, beside the loop, so a slow one never holds up the socket.
    let (requests, waiting) = tokio::sync::mpsc::unbounded_channel();
    let answering = tokio::spawn(answer_requests(waiting, Arc::clone(&context)));
    let result = relay_session(
        &mut sink,
        &mut stream,
        &mut reassembler,
        &mut request_number,
        &context,
        socket.outgoing,
        requests,
    )
    .await;
    context.jobs.close();
    let _ = answering.await;
    channel.detach(socket.epoch);
    sessions.set_asset_source(None);
    unsubscribe(&subscription_id);
    result
}

#[cfg(test)]
mod tests {
    use super::{Backoff, FIRST_RECONNECT_DELAY, HEARTBEAT_INTERVAL, MAX_RECONNECT_DELAY};
    use std::time::Duration;

    #[test]
    fn failed_attempts_back_off_and_a_registered_connection_starts_over() {
        let mut backoff = Backoff::new();
        let waits: Vec<u64> = (0..7).map(|_| backoff.next().as_secs()).collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 30, 30]);
        // A connection registered, lived for hours, and dropped: the next try is in a second.
        backoff.reset();
        assert_eq!(backoff.next(), FIRST_RECONNECT_DELAY);
        assert!(backoff.next() < MAX_RECONNECT_DELAY);
    }

    /// A limit from `LIMITS` in `packages/axo-api/src/contracts.ts`, in milliseconds.
    fn cloud_limit(name: &str) -> u64 {
        let contracts = include_str!("../../../packages/axo-api/src/contracts.ts");
        let line = contracts
            .lines()
            .find_map(|line| line.trim().strip_prefix(&format!("{name}: ")))
            .unwrap_or_else(|| panic!("LIMITS.{name} is in contracts.ts"));
        line.trim_end_matches(',').replace('_', "").parse().unwrap()
    }

    #[test]
    fn the_heartbeat_is_the_clouds_and_fits_twice_in_its_lease() {
        // RFD0037 (specs/relay/host-lease.spock): a live Mac never loses its route.
        let heartbeat = Duration::from_millis(cloud_limit("heartbeatMs"));
        let lease = Duration::from_millis(cloud_limit("leaseMs"));
        let deadline = Duration::from_millis(cloud_limit("deadlineMs"));
        assert_eq!(HEARTBEAT_INTERVAL, heartbeat);
        assert!(2 * HEARTBEAT_INTERVAL + deadline <= lease);
    }
}
