//! The same selection and freshness rules apply before any native history importer.
use axo_protocol::{SessionId, agent::AgentKind, rpc::SessionName};
use axo_relay::peers::PeerLive;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;

pub(crate) const METHOD: &str = "axo.remote.session.branch";

/// On a new pairing the command socket can be ready before the follower's
/// five-second pairing poll. Inspection still authenticates the live listing.
pub(crate) async fn wait_for_listing(live: &PeerLive) {
    const WAIT: Duration = Duration::from_secs(7);
    let _ = tokio::time::timeout(WAIT, async {
        loop {
            let since = live.version();
            if live.is_connected() {
                break;
            }
            live.wait_for_change(since, WAIT).await;
        }
    })
    .await;
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Params<T> {
    pub target: T,
    pub source_host_id: String,
    pub session_id: SessionId,
    pub epoch: u64,
    pub head: u64,
    pub request_id: SessionId,
    pub folder: Option<PathBuf>,
    pub agent: Option<AgentKind>,
    #[serde(flatten)]
    pub point: Point,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Point {
    pub cursor: u64,
    pub hash: String,
    pub before: bool,
    #[serde(default)]
    pub whole: bool,
    pub expected_head: Option<u64>,
    pub name: Option<SessionName>,
}

impl Point {
    pub fn valid(&self, head: u64) -> bool {
        (1..=head).contains(&self.cursor)
            && (!self.whole || (!self.before && self.cursor == head))
            && self.expected_head.is_none_or(|value| value == head)
            && self.hash.strip_prefix("sha256:").is_some_and(|hex| {
                hex.len() == 64
                    && hex
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
    }

    /// Fork and restore read a fixed prefix, even if the old source was appended to.
    /// Backtrack and edit must still own the observed tip of the active session.
    pub fn requires_idle(&self) -> bool {
        self.before || self.expected_head.is_some()
    }

    pub fn current(&self, observed: u64, actual: u64, idle: bool) -> bool {
        if self.requires_idle() {
            actual == observed && idle
        } else {
            actual >= observed
        }
    }
}
