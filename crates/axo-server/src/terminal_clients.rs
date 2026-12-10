//! Narrow external-terminal attachment grants, never signed-app/person or agent authority.
//!
//! A terminal on this Mac is the person's (RFD0100): any process of the person's own user
//! that runs in no Session attaches to an open local Session without asking. Such a process
//! could already create a Session and attach to it, read transcripts on disk and run Pi
//! itself, so a question would protect nothing it could not reach anyway. What stays
//! narrow: a Session's own processes never attach to another Session; a grant is bound to
//! one process birth and Session, is not general RPC input, and never answers questions.
use crate::core::{Core, lock};
use axo_agent::process::ProcessIdentity;
use axo_ipc::peer::Peer;
use axo_protocol::{SessionId, SessionRecord, rpc};
use std::sync::{Arc, Mutex};

const LIMIT: usize = 256;
#[derive(Clone, Copy)]
struct Grant {
    session: SessionId,
    process: ProcessIdentity,
    /// The Session whose Pi imported this one with `/axo-import` while `process` held a grant
    /// for it. Only such a handed-on grant is followed; creation and approval set none.
    imported_from: Option<SessionId>,
}
#[derive(Default)]
pub(crate) struct TerminalClients(Mutex<Vec<Grant>>);
impl TerminalClients {
    // Called on the blocking pool. Never hold this mutex while querying OS process metadata.
    fn grant(&self, process: ProcessIdentity, session: SessionId) -> bool {
        if !process.is_running() {
            return false;
        }
        let mut grants = self.forget_exited();
        if grants
            .iter()
            .any(|g| g.process == process && g.session == session)
        {
            return true;
        }
        if grants.len() == LIMIT {
            return false;
        }
        grants.push(Grant {
            session,
            process,
            imported_from: None,
        });
        true
    }

    /// Drops the grants of processes that have exited, and returns the rest still locked.
    // Called on the blocking pool: queries every grantee's process outside the lock.
    fn forget_exited(&self) -> std::sync::MutexGuard<'_, Vec<Grant>> {
        let snapshot = lock(&self.0).clone();
        let exited: Vec<_> = snapshot
            .iter()
            .filter(|g| !g.process.is_running())
            .map(|g| g.process)
            .collect();
        let mut grants = lock(&self.0);
        grants.retain(|g| !exited.contains(&g.process));
        grants
    }

    /// `previous`'s Pi imported `imported`: each process granted `previous` has that grant
    /// moved to `imported`, marked as handed on from it. Replacing keeps the table bounded:
    /// an import never needs room, so it never leaves a terminal behind at the limit. The
    /// terminal's live attachment is unaffected (admission is checked once, at attach).
    /// Answers how many were handed on.
    // Called on the blocking pool.
    fn hand_on(&self, previous: SessionId, imported: SessionId) -> usize {
        let mut grants = self.forget_exited();
        let mut handed_on = Vec::new();
        for grant in grants.iter_mut().filter(|g| g.session == previous) {
            *grant = Grant {
                session: imported,
                process: grant.process,
                imported_from: Some(previous),
            };
            handed_on.push(grant.process);
        }
        // A process that already held `imported` keeps one grant for it: the handed-on one.
        grants.retain(|g| {
            g.session != imported || g.imported_from.is_some() || !handed_on.contains(&g.process)
        });
        handed_on.len()
    }

    /// The Session imported from `previous` while `process` held `previous`.
    fn imported_from(&self, process: ProcessIdentity, previous: SessionId) -> Option<SessionId> {
        lock(&self.0)
            .iter()
            .find(|g| g.process == process && g.imported_from == Some(previous))
            .map(|g| g.session)
    }

    /// The running processes granted `session`, oldest grant first.
    // Called on the blocking pool.
    fn granted(&self, session: SessionId) -> Vec<u32> {
        self.forget_exited()
            .iter()
            .filter(|g| g.session == session)
            .map(|g| g.process.pid)
            .collect()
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

/// After `previous`'s current Pi imported `imported` (`/axo-import`), the external terminals
/// already granted `previous` may attach to `imported` too. Never anyone else.
pub(crate) async fn hand_on(core: Arc<Core>, previous: SessionId, imported: SessionId) -> usize {
    tokio::task::spawn_blocking(move || core.terminal_clients.hand_on(previous, imported))
        .await
        .unwrap_or(0)
}

/// `axo.terminal.follow`: the open Session `previous`'s Pi imported while this exact external
/// process held `previous`, so a terminal attached to it moves along. Nothing for anyone else:
/// not global focus, not managed callers, not other processes.
pub(crate) fn follow(core: &Core, previous: SessionId) -> Option<SessionRecord> {
    let peer = axo_ipc::peer::current();
    let process = crate::callers::caller_process(&peer)?;
    let imported = core.terminal_clients.imported_from(process, previous)?;
    if !core.registry.contains(imported) || crate::callers::session_of(core, &peer).is_some() {
        return None;
    }
    core.catalog.record(imported)
}

/// `axo.terminal.clients`: the terminal processes attached to `session`, for Axo.app to bring
/// the window running one forward instead of opening another. Only Axo.app may ask: which
/// processes run where is nothing other callers need.
pub(crate) async fn attached(
    core: Arc<Core>,
    session: SessionId,
) -> Result<rpc::TerminalClients, jsonrpc_core::Error> {
    if !axo_ipc::peer::current().is(axo_ipc::peer::Signer::AxoApp) {
        return Err(crate::callers::not_that_session());
    }
    let process_ids = tokio::task::spawn_blocking(move || core.terminal_clients.granted(session))
        .await
        .unwrap_or_default();
    Ok(rpc::TerminalClients { process_ids })
}

/// `axo.terminal.authorize`: a Session's own processes may attach only to it; any other
/// process of this user on this Mac is granted the open local Session without a question,
/// bound to its exact process birth.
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

    #[test]
    fn only_a_grantee_of_the_importing_session_follows_its_import_and_its_grant_moves() {
        let grants = TerminalClients::default();
        let process = ProcessIdentity::of(std::process::id()).unwrap();
        let later = ProcessIdentity {
            started: process.started + 1,
            ..process
        };
        let [a, b, c, unrelated] = [1u128, 2, 3, 4].map(SessionId::from_u128);
        assert!(grants.grant(process, a));
        assert!(grants.grant(process, unrelated));
        assert_eq!(
            grants.imported_from(process, a),
            None,
            "creation hands nothing on"
        );
        assert_eq!(grants.hand_on(c, b), 0, "no grantee, nothing handed on");
        assert!(!grants.permits(process, b));
        assert_eq!(grants.hand_on(a, b), 1);
        assert!(grants.permits(process, b));
        assert!(
            !grants.permits(process, a),
            "the grant moved, it did not grow"
        );
        assert!(grants.permits(process, unrelated), "other grants stay");
        assert_eq!(grants.imported_from(process, a), Some(b));
        assert_eq!(
            grants.imported_from(later, a),
            None,
            "another process birth"
        );
        assert_eq!(grants.imported_from(process, b), None);
        assert_eq!(grants.imported_from(process, unrelated), None);
        assert_eq!(grants.hand_on(a, c), 0, "an import is handed on once");
        // A chain: each import follows from the Session the terminal is on now.
        assert_eq!(grants.hand_on(b, c), 1);
        assert_eq!(grants.imported_from(process, b), Some(c));
        assert!(grants.permits(process, c) && !grants.permits(process, b));
        assert_eq!(lock(&grants.0).len(), 2);
    }

    #[test]
    fn a_process_already_holding_the_import_keeps_one_handed_on_grant() {
        let grants = TerminalClients::default();
        let process = ProcessIdentity::of(std::process::id()).unwrap();
        let [a, b] = [1u128, 2].map(SessionId::from_u128);
        assert!(grants.grant(process, b));
        assert!(grants.grant(process, a));
        assert_eq!(grants.hand_on(a, b), 1);
        assert_eq!(lock(&grants.0).len(), 1);
        assert_eq!(grants.imported_from(process, a), Some(b));
    }

    #[test]
    fn an_exited_process_is_neither_granted_nor_handed_on() {
        let grants = TerminalClients::default();
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let process = ProcessIdentity::of(child.id()).unwrap();
        let [a, b] = [1u128, 2].map(SessionId::from_u128);
        assert!(grants.grant(process, a));
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(grants.hand_on(a, b), 0);
        assert!(!grants.permits(process, a), "its grant went with it");
        assert!(!grants.grant(process, b));
    }

    #[test]
    fn a_session_lists_its_running_terminals_oldest_first_and_forgets_exited_ones() {
        let grants = TerminalClients::default();
        let [a, b] = [1u128, 2].map(SessionId::from_u128);
        let mut first = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let mut second = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let [one, two] = [&first, &second].map(|c| ProcessIdentity::of(c.id()).unwrap());
        assert!(grants.grant(one, a));
        assert!(grants.grant(two, b));
        assert!(grants.grant(two, a));
        assert_eq!(grants.granted(a), [one.pid, two.pid]);
        assert_eq!(grants.granted(b), [two.pid]);
        first.kill().unwrap();
        first.wait().unwrap();
        assert_eq!(grants.granted(a), [two.pid], "an exited terminal is not offered");
        second.kill().unwrap();
        second.wait().unwrap();
        assert!(grants.granted(a).is_empty() && grants.granted(b).is_empty());
    }

    #[test]
    fn handing_on_needs_no_room_at_the_limit() {
        let grants = TerminalClients::default();
        let process = ProcessIdentity::of(std::process::id()).unwrap();
        for session in 0..LIMIT as u128 {
            assert!(grants.grant(process, SessionId::from_u128(session + 1)));
        }
        let mut previous = SessionId::from_u128(1);
        for next in 0..3 * LIMIT as u128 {
            let imported = SessionId::from_u128(LIMIT as u128 + next + 1);
            assert_eq!(grants.hand_on(previous, imported), 1);
            assert_eq!(grants.imported_from(process, previous), Some(imported));
            assert!(grants.permits(process, imported));
            previous = imported;
        }
        assert_eq!(lock(&grants.0).len(), LIMIT);
    }
}
