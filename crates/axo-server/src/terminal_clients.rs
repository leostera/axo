//! Narrow external-terminal attachment grants, never signed-app/person or agent authority.
use crate::core::{Core, lock};
use axo_agent::process::ProcessIdentity;
use axo_ipc::peer::Peer;
use axo_protocol::{
    SessionId,
    elicitation::{Asker, ElicitationAction, RequestElicitation},
    rpc,
};
use std::sync::{Arc, Mutex};

const LIMIT: usize = 256;
#[derive(Clone, Copy)]
struct Grant {
    session: SessionId,
    process: ProcessIdentity,
}
#[derive(Default)]
pub(crate) struct TerminalClients(Mutex<Vec<Grant>>);
impl TerminalClients {
    // Called on the blocking pool. Never hold this mutex while querying OS process metadata.
    fn grant(&self, process: ProcessIdentity, session: SessionId) -> bool {
        let snapshot = lock(&self.0).clone();
        let dead: Vec<_> = snapshot
            .iter()
            .filter(|g| !g.process.is_running())
            .map(|g| g.process)
            .collect();
        if !process.is_running() {
            return false;
        }
        let mut grants = lock(&self.0);
        grants.retain(|g| !dead.contains(&g.process));
        if grants
            .iter()
            .any(|g| g.process == process && g.session == session)
        {
            return true;
        }
        if grants.len() == LIMIT {
            return false;
        }
        grants.push(Grant { session, process });
        true
    }
    pub(crate) fn permits(&self, process: ProcessIdentity, session: SessionId) -> bool {
        lock(&self.0)
            .iter()
            .any(|g| g.process == process && g.session == session)
    }
}

/// The creating external process may attach only to the Session it just created.
/// Known managed agents never gain cross-Session attachment through creation.
pub(crate) fn creator(core: &Core, peer: &Peer) -> Option<ProcessIdentity> {
    if crate::callers::session_of(core, peer).is_some() {
        return None;
    }
    crate::callers::caller_process(peer)
}
pub(crate) async fn register(
    core: Arc<Core>,
    process: ProcessIdentity,
    session: SessionId,
) -> bool {
    tokio::task::spawn_blocking(move || core.terminal_clients.grant(process, session))
        .await
        .unwrap_or(false)
}

/// An existing Session requires an explicit human answer, bound to this exact process birth.
pub(crate) async fn authorize(
    core: Arc<Core>,
    session: SessionId,
) -> Result<rpc::WriteAccepted, jsonrpc_core::Error> {
    let peer = axo_ipc::peer::current();
    let process =
        crate::callers::caller_process(&peer).ok_or_else(crate::callers::not_that_session)?;
    if !core.registry.contains(session) {
        return Err(crate::handlers::invalid_params(
            "Session is not open locally",
        ));
    }
    if let Some(owner) = crate::callers::session_of(&core, &peer) {
        return if owner == session {
            Ok(rpc::WriteAccepted { accepted: true })
        } else {
            Err(crate::callers::not_that_session())
        };
    }
    if core.terminal_clients.permits(process, session) {
        return Ok(rpc::WriteAccepted { accepted: true });
    }
    let outcome = core.questions.request(core.as_ref(),RequestElicitation {
        session_id: session, title: Some("Allow terminal attachment".into()),
        message: format!("Allow terminal process {} to read and type into Session {session}? This permits this process only, until it exits; it does not authorize other Sessions or human answers.",process.pid),
        asked_by: Asker::Agent,
    },std::time::Duration::from_millis(axo_protocol::elicitation::TIMEOUT_MS)).await?;
    if outcome.action != ElicitationAction::Accept || !core.registry.contains(session) {
        return Err(crate::callers::not_that_session());
    }
    if !register(core, process, session).await {
        return Err(crate::handlers::invalid_params(
            "terminal permission could not be retained; no attachment authorized",
        ));
    }
    Ok(rpc::WriteAccepted { accepted: true })
}

pub(crate) fn may_attach(core: &Core, peer: &Peer, session: SessionId) -> bool {
    crate::callers::may_type_into(core, peer, session)
        || (core.registry.contains(session)
            && crate::callers::caller_process(peer)
                .is_some_and(|process| core.terminal_clients.permits(process, session)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grant_is_exactly_one_process_birth_and_session_not_an_ancestry_or_person_grant() {
        let grants = TerminalClients::default();
        let process = ProcessIdentity::of(std::process::id()).unwrap();
        let a = SessionId::parse("00000000-0000-4000-8000-000000000001").unwrap();
        let b = SessionId::parse("00000000-0000-4000-8000-000000000002").unwrap();
        assert!(grants.grant(process, a));
        assert!(grants.permits(process, a));
        assert!(!grants.permits(process, b));
        assert!(!grants.permits(
            ProcessIdentity {
                started: process.started + 1,
                ..process
            },
            a
        ));
    }
}
