//! Creating, closing and restoring Sessions, their panes and their processes.

use std::fs;
use std::path::Path;
use std::time::Duration;

use axo_protocol::rpc::CreateSession;
use axo_protocol::{Layout, LayoutDirection, LayoutNode};
use axo_protocol::{PaneRole, ShellId, Viewport, new_uuid_v4};

use crate::session::prompts::Origin;
use crate::sessions;
use crate::test_support::{Fixture, Pi, alive, pane, pid};

fn viewport(width: f64) -> Viewport {
    serde_json::from_value(serde_json::json!({
        "terminalArea": { "width": width, "height": 600.0 },
        "backingScale": 2.0,
        "cell": { "width": 16, "height": 34 },
        "padding": { "top": 10, "bottom": 10, "left": 2, "right": 2 },
        "dividerThickness": 1.0
    }))
    .unwrap()
}

async fn pty_size(fixture: &Fixture, id: axo_protocol::SessionId, shell: ShellId) -> (u16, u16) {
    sessions::handle(&fixture.core, id)
        .unwrap()
        .with(move |session| session.pty_size(shell))
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_session_is_listed_with_its_pi_and_stored_identity() {
    let fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    assert_eq!(record.shells.len(), 2);
    assert!(fixture.core.catalog.contains(record.id));
    let pid = pid(&record, PaneRole::Pi);
    assert!(alive(pid), "{record:?}");
    let id = record.id;
    let stored = fixture
        .core
        .store
        .call(move |database| axo_store::load_pi_process(database, id))
        .await
        .unwrap()
        .expect("Pi's identity is stored when it starts");
    assert!(stored.starts_with(&format!("{pid}:")), "{stored}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_session_starts_in_a_folder_beside_another_or_at_home_and_nothing_replaces_it() {
    let fixture = Fixture::new().await;
    let core = &fixture.core;
    let project = fixture.directory.join("project");
    fs::create_dir_all(&project).unwrap();
    assert!(
        core.catalog.records().is_empty(),
        "nothing is opened for you"
    );

    let first = sessions::create(
        core,
        axo_protocol::rpc::SessionLocation::InFolder(project.clone()).into(),
    )
    .await
    .unwrap();
    assert_eq!(first.folder, project);
    assert!(
        first
            .shells
            .iter()
            .all(|shell| shell.initial_pwd == project)
    );
    assert_eq!(
        first.pi_session_file.as_deref().and_then(Path::parent),
        Some(core.pi_directories.transcripts.as_path()),
        "a transcript is under its Mac's folder, by the Session's id"
    );
    let beside = sessions::create(
        core,
        axo_protocol::rpc::SessionLocation::Like(first.id).into(),
    )
    .await
    .unwrap();
    assert_eq!(beside.folder, project);
    assert_eq!(beside.name, "Session 2", "numbered within its folder");
    let home = sessions::create(core, CreateSession::default())
        .await
        .unwrap();
    assert_eq!(home.folder, core.home);

    // A relative folder, or a folder and a Session at once, cannot be asked for at all
    // (`CreateSession`'s parsing); a folder that is not there is refused here.
    for refused in
        [axo_protocol::rpc::SessionLocation::InFolder(fixture.directory.join("missing")).into()]
    {
        assert!(sessions::create(core, refused).await.is_err());
    }

    for session in [&first, &beside, &home] {
        sessions::close(core, session.id).await.unwrap();
    }
    assert!(
        core.catalog.records().is_empty(),
        "closing the last Session leaves none"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_manual_name_is_kept_apart_from_pis() {
    let fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    let renamed = crate::ops::rename(&fixture.core, record.id, "Sidebar label".into())
        .await
        .unwrap();
    assert_eq!(renamed.name, record.name, "Pi's name stays Pi's");
    assert_eq!(renamed.manual_name.as_deref(), Some("Sidebar label"));
    assert!(
        crate::ops::rename(&fixture.core, record.id, String::new())
            .await
            .is_err(),
        "a name has 1 to 80 characters"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn fork_has_independent_identity_and_preserves_source_history() {
    let fixture = Fixture::new().await;
    let source = fixture.new_session().await;
    let path = source.pi_session_file.as_ref().unwrap();
    let bytes = b"{\"type\":\"session\",\"version\":3,\"id\":\"parent\",\"cwd\":\"/tmp\"}\n{\"type\":\"message\",\"id\":\"entry\"}\n";
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
    let child = sessions::fork(&fixture.core, source.id).await.unwrap();
    assert_ne!(child.id, source.id);
    assert_eq!(child.folder, source.folder);
    let copy = fs::read_to_string(child.pi_session_file.unwrap()).unwrap();
    let header: serde_json::Value = serde_json::from_str(copy.lines().next().unwrap()).unwrap();
    assert_eq!(header["id"], child.id.to_string());
    assert!(copy.contains("\"id\":\"entry\""));
    assert_eq!(fs::read(path).unwrap(), bytes);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_imported_transcript_is_copied_without_touching_the_source_and_through_symlinks() {
    let fixture = Fixture::new().await;
    let directory = &fixture.directory;
    let source = directory.join("source.jsonl");
    let destination = directory.join("owned-copy.jsonl");
    fs::write(
        &source,
        b"{\"type\":\"session\",\"version\":3,\"id\":\"source-id\",\"cwd\":\"/work\"}\n{\"type\":\"message\",\"id\":\"entry\"}\n",
    )
    .unwrap();
    sessions::copy_pi_transcript(&source, &destination, Path::new("/target")).unwrap();
    assert!(source.is_file());
    let copied = fs::read_to_string(&destination).unwrap();
    let mut lines = copied.lines();
    let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    assert_eq!(header["id"], "source-id");
    assert_eq!(header["cwd"], "/target", "the copy works in its new folder");
    assert_eq!(
        lines.next().unwrap(),
        "{\"type\":\"message\",\"id\":\"entry\"}"
    );

    let link = directory.join("linked.jsonl");
    std::os::unix::fs::symlink(&source, &link).unwrap();
    let linked_copy = directory.join("linked-copy.jsonl");
    sessions::copy_pi_transcript(&link, &linked_copy, Path::new("/target")).unwrap();
    assert!(
        !fs::symlink_metadata(&linked_copy)
            .unwrap()
            .file_type()
            .is_symlink()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_import_validates_every_entry_and_keeps_their_bytes_or_leaves_nothing() {
    let fixture = Fixture::new().await;
    let directory = &fixture.directory;
    let header = "{\"type\":\"session\",\"version\":3,\"id\":\"source-id\",\"cwd\":\"/work\"}\n";
    let copy = |name: &str, entries: &str| {
        let source = directory.join(format!("{name}.jsonl"));
        let destination = directory.join(format!("{name}-copy.jsonl"));
        let original = format!("{header}{entries}");
        fs::write(&source, &original).unwrap();
        let copied = sessions::copy_pi_transcript(&source, &destination, Path::new("/target"));
        assert_eq!(fs::read_to_string(&source).unwrap(), original, "{name}");
        copied.map(|()| fs::read_to_string(&destination).unwrap())
    };
    for (name, entries) in [
        ("second-line", "not json\n{\"type\":\"message\"}\n"),
        (
            "later-line",
            "{\"type\":\"message\"}\n{\"type\":\n{\"type\":\"message\"}\n",
        ),
        (
            "truncated-tail",
            "{\"type\":\"message\"}\n{\"type\":\"message\",\"id\"",
        ),
        ("not-an-object", "42\n"),
        ("two-in-one-line", "{\"a\":1}{\"b\":2}\n"),
    ] {
        let error = copy(name, entries).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData, "{name}");
        assert!(
            !directory.join(format!("{name}-copy.jsonl")).exists(),
            "{name}: no partial copy is left"
        );
    }
    // Entries keep their exact bytes; a whole final entry without its newline gets one.
    let entries = "{ \"type\" : \"message\", \"text\":\"\\u00e9 ✓\" }\n\n{\"type\":\"message\"}";
    let copied = copy("valid", entries).unwrap();
    assert_eq!(copied.split_once('\n').unwrap().1, format!("{entries}\n"));
    assert_eq!(copy("header-only", "").unwrap().lines().count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_a_session_stops_its_processes_and_forgets_it() {
    let fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    let extra = crate::ops::create_shell(&fixture.core, record.id)
        .await
        .unwrap();
    let mut pids: Vec<i32> = record.shells.iter().map(|s| s.process_id as i32).collect();
    pids.push(extra.process_id as i32);
    assert_eq!(pids.len(), 3);
    sessions::close(&fixture.core, record.id).await.unwrap();
    assert!(!fixture.core.catalog.contains(record.id));
    assert!(!fixture.core.registry.contains(record.id));
    fixture
        .until("its processes to stop", || {
            pids.iter().all(|pid| !alive(*pid))
        })
        .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_terminal_whose_program_exits_leaves_the_session_at_once() {
    let fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    let terminal = pane(&record, PaneRole::Terminal);
    // Wake the lazy companion terminal first so it has a live shell process to kill.
    crate::ops::write_text(
        &fixture.core,
        record.id,
        terminal,
        axo_protocol::rpc::TerminalText::try_from("\n".to_owned()).unwrap(),
    )
    .await
    .unwrap();
    let terminal_pid = pid(&fixture.listed(record.id).unwrap(), PaneRole::Terminal);
    assert!(terminal_pid > 1, "woken terminal must have a real PID");
    // SAFETY: kills the stand-in shell this test's core started.
    assert_eq!(unsafe { libc::kill(terminal_pid, libc::SIGKILL) }, 0);
    fixture
        .until("the terminal to leave its Session", || {
            fixture
                .listed(record.id)
                .is_some_and(|listed| listed.shells.iter().all(|shell| shell.id != terminal))
        })
        .await;
    assert!(
        fixture.listed(record.id).is_some(),
        "the Session stays open"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pi_that_exits_leaves_its_pane_unavailable_and_its_identity_cleared() {
    let fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    // SAFETY: kills the stand-in Pi this test's core started.
    assert_eq!(
        unsafe { libc::kill(pid(&record, PaneRole::Pi), libc::SIGKILL) },
        0
    );
    fixture
        .until("the Pi pane to be unavailable", || {
            fixture
                .listed(record.id)
                .is_some_and(|listed| pid(&listed, PaneRole::Pi) == 0)
        })
        .await;
    let id = record.id;
    let stored = fixture
        .core
        .store
        .call(move |database| axo_store::load_pi_process(database, id))
        .await
        .unwrap();
    assert_eq!(stored, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_pi_is_not_an_exited_one() {
    let fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    let pi = pid(&record, PaneRole::Pi);
    // SAFETY: signals the stand-in Pi this test's core started.
    assert_eq!(unsafe { libc::kill(pi, libc::SIGSTOP) }, 0);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(pid(&fixture.listed(record.id).unwrap(), PaneRole::Pi), pi);
    // SAFETY: as above.
    assert_eq!(unsafe { libc::kill(pi, libc::SIGCONT) }, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pane_runs_on_a_real_pty_whose_master_axod_alone_keeps() {
    let fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    let terminal = pane(&record, PaneRole::Terminal);
    // Companion terminal starts dormant with no PTY allocated until woken.
    assert!(
        !sessions::handle(&fixture.core, record.id)
            .unwrap()
            .with(move |session| session.has_running_pty(terminal))
            .await
            .unwrap()
    );
    crate::ops::write_text(
        &fixture.core,
        record.id,
        terminal,
        axo_protocol::rpc::TerminalText::try_from("\n".to_owned()).unwrap(),
    )
    .await
    .unwrap();
    let (close_on_exec, device) = sessions::handle(&fixture.core, record.id)
        .unwrap()
        .with(move |session| session.pty(terminal))
        .await
        .unwrap()
        .unwrap();
    assert!(device.starts_with("/dev/"), "{device}");
    assert!(close_on_exec, "no child inherits another pane's PTY");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_latest_viewport_sizes_unattached_panes_and_new_ones() {
    let fixture = Fixture::new().await;
    let core = &fixture.core;
    let record = fixture.new_session().await;
    let id = record.id;
    let first = pane(&record, PaneRole::Pi);
    crate::ops::close_shell(core, id, pane(&record, PaneRole::Terminal))
        .await
        .unwrap();
    assert_eq!(pty_size(&fixture, id, first).await, (24, 80));

    sessions::set_viewport(core, viewport(1000.0))
        .await
        .unwrap();
    assert_eq!(pty_size(&fixture, id, first).await, (34, 124));

    // A new pane starts at the whole area until the client's layout places it.
    let second = crate::ops::create_shell(core, id).await.unwrap().id;
    assert_eq!(pty_size(&fixture, id, second).await, (34, 124));
    let split = LayoutNode::Split {
        id: new_uuid_v4().unwrap(),
        direction: LayoutDirection::Right,
        ratio: 0.5,
        first: Box::new(LayoutNode::Pane { shell_id: first }),
        second: Box::new(LayoutNode::Pane { shell_id: second }),
    };
    crate::ops::set_layout(core, id, Layout::try_from(split).unwrap())
        .await
        .unwrap();
    assert_eq!(pty_size(&fixture, id, first).await, (34, 61));
    assert_eq!(pty_size(&fixture, id, second).await, (34, 61));

    let stored = core
        .store
        .call(|database| axo_store::load_viewport(database))
        .await
        .unwrap();
    assert_eq!(stored, Some(viewport(1000.0)), "kept for the next axod");
}

#[tokio::test(flavor = "multi_thread")]
async fn sessions_and_their_panes_survive_a_restart_and_the_host_keeps_its_identity() {
    let mut fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    let (host, generation) = (
        fixture.core.host_id.clone(),
        fixture.core.host_generation.clone(),
    );
    let pids: Vec<i32> = record.shells.iter().map(|s| s.process_id as i32).collect();
    fixture.restart().await;
    assert!(
        pids.iter().all(|pid| !alive(*pid)),
        "stopping axod stops its panes"
    );
    let restored = fixture.listed(record.id).expect("restored");
    assert_eq!(restored.pi_session_file, record.pi_session_file);
    assert_eq!(
        restored.shells.iter().map(|s| s.role).collect::<Vec<_>>(),
        record.shells.iter().map(|s| s.role).collect::<Vec<_>>()
    );
    assert_eq!(fixture.core.host_id, host, "the Mac is the same Mac");
    assert_ne!(fixture.core.host_generation, generation, "but a new run");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_terminal_whose_folder_is_gone_is_closed_instead_of_failing_restore() {
    let mut fixture = Fixture::new().await;
    let folder = fixture.directory.join("gone");
    fs::create_dir_all(&folder).unwrap();
    let record = sessions::create(
        &fixture.core,
        axo_protocol::rpc::SessionLocation::InFolder(folder.clone()).into(),
    )
    .await
    .unwrap();
    let other = fixture.new_session().await;
    let terminal = pane(&record, PaneRole::Terminal);
    crate::sessions::stop(&fixture.core).await;
    fs::remove_dir_all(&folder).unwrap();
    fixture.restart().await;

    let restored = fixture
        .listed(record.id)
        .expect("the Session is still open");
    assert!(restored.shells.iter().all(|shell| shell.id != terminal));
    assert!(
        fixture.listed(other.id).is_some(),
        "the others are restored"
    );
    let state: String = fixture
        .core
        .store
        .call(move |database| {
            database
                .query_row(
                    "SELECT state FROM shells WHERE id = ?1",
                    rusqlite::params![terminal.get()],
                    |row| row.get(0),
                )
                .map_err(std::io::Error::other)
        })
        .await
        .unwrap();
    assert_eq!(state, "archived");
}

#[tokio::test(flavor = "multi_thread")]
async fn axod_is_ready_once_the_pis_it_started_are_up() {
    let mut fixture = Fixture::with(Pi::Fake { turn_ms: 0 }).await;
    let record = fixture.new_session().await;
    fixture.wait_for_pi(record.id).await;
    fixture.restart().await;
    // The Session was active just now, so its Pi starts with axod; axod is ready once it binds.
    fixture
        .until("axod to be ready", || {
            fixture
                .core
                .ready
                .load(std::sync::atomic::Ordering::Acquire)
        })
        .await;
    let listed = fixture.listed(record.id).unwrap();
    assert!(listed.pi_session_id.is_some(), "{listed:?}");
}

/// A Pi mid-turn when axod stops is told so once the next axod restores it, and only that once.
#[tokio::test(flavor = "multi_thread")]
async fn a_pi_working_when_axod_stops_is_told_once_the_next_axod_restores_it() {
    let mut fixture = Fixture::with(Pi::Fake { turn_ms: 30_000 }).await;
    let record = fixture.new_session().await;
    fixture.wait_for_pi(record.id).await;
    sessions::prompt(
        &fixture.core,
        crate::session::prompts::Outgoing {
            session_id: record.id,
            text: axo_protocol::rpc::PromptText::parse("a long job".into()).unwrap(),
            delivery: axo_protocol::rpc::PromptDelivery::FollowUp,
            origin: Origin::Person,
        },
        None,
        Vec::new(),
        Duration::ZERO,
    )
    .await
    .unwrap();
    fixture
        .until("Pi to be working", || {
            fixture.core.catalog.view().sessions[&record.id].working
        })
        .await;
    fixture.set_turn_ms(0);
    fixture.restart().await;
    let notice = "RESUME_TURN";
    fixture
        .until("the restored Pi to receive a message-free resume", || {
            fixture.pi_log().contains(notice)
        })
        .await;
    let taken = fixture
        .core
        .store
        .call(|database| axo_store::take_daemon_stop(database))
        .await
        .unwrap();
    assert_eq!(taken, None, "the record is acted on once");

    // This axod stopped with nothing working, so the one after it tells no one.
    fixture.wait_for_pi(record.id).await;
    fixture
        .until("the recovered turn to be observed settled", || {
            // Receipt is logged before agent.start reaches the actor. Initial not-working
            // is not settlement: stop then, and recovery correctly survives another boot.
            let view = fixture.core.catalog.view();
            let session = &view.sessions[&record.id];
            !session.working && !session.recoverable
        })
        .await;
    fixture.restart().await;
    fixture.wait_for_pi(record.id).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fixture.pi_log().matches(notice).count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_creation_name_is_visible_immediately_and_survives_auto_titles_and_restart() {
    let mut fixture = Fixture::with(Pi::Fake { turn_ms: 0 }).await;
    let request = axo_protocol::rpc::CreateSession {
        location: axo_protocol::rpc::SessionLocation::InFolder(fixture.directory.clone()),
        name: Some(axo_protocol::rpc::SessionName::parse("Preset helper".into()).unwrap()),
        agent: axo_protocol::agent::AgentKind::Pi,
    };
    let created = sessions::create(&fixture.core, request).await.unwrap();
    assert_eq!(created.manual_name.as_deref(), Some("Preset helper"));
    assert_eq!(
        fixture.listed(created.id).unwrap().manual_name,
        created.manual_name
    );
    let id = created.id;
    fixture
        .core
        .store
        .call(move |database| {
            axo_store::describe_session(database, id, Some("Pi automatic title"), None)
        })
        .await
        .unwrap();
    fixture.restart().await;
    let restored = fixture.listed(id).unwrap();
    assert_eq!(restored.name, "Pi automatic title");
    assert_eq!(restored.manual_name.as_deref(), Some("Preset helper"));
    sessions::stop(&fixture.core).await;
}

async fn working_session(fixture: &Fixture) -> axo_protocol::SessionRecord {
    let record = fixture.new_session().await;
    fixture.wait_for_pi(record.id).await;
    sessions::prompt(
        &fixture.core,
        crate::session::prompts::Outgoing {
            session_id: record.id,
            text: axo_protocol::rpc::PromptText::parse("original interrupted work".into()).unwrap(),
            delivery: axo_protocol::rpc::PromptDelivery::FollowUp,
            origin: Origin::Person,
        },
        None,
        vec![],
        Duration::ZERO,
    )
    .await
    .unwrap();
    fixture
        .until("the original work to start", || {
            fixture.core.catalog.view().sessions[&record.id].working
        })
        .await;
    record
}

#[tokio::test(flavor = "multi_thread")]
async fn an_explicit_working_pi_restart_resumes_without_a_new_user_message() {
    let fixture = Fixture::with(Pi::Fake { turn_ms: 30_000 }).await;
    let record = working_session(&fixture).await;
    let old = pid(&record, PaneRole::Pi);
    let terminal = pid(&record, PaneRole::Terminal);
    fixture.set_turn_ms(0);
    sessions::handle(&fixture.core, record.id)
        .unwrap()
        .call(|session| Box::pin(session.restart_for_client()))
        .await
        .unwrap()
        .unwrap();
    fixture
        .until("one resume control", || {
            fixture.pi_log().matches("RESUME_TURN").count() == 1
        })
        .await;
    let after = fixture.listed(record.id).unwrap();
    assert_ne!(pid(&after, PaneRole::Pi), old);
    assert_eq!(pid(&after, PaneRole::Terminal), terminal);
    let transcript = fs::read_to_string(after.pi_session_file.unwrap()).unwrap();
    let users = transcript
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|row| row["type"] == "message" && row["message"]["role"] == "user")
        .count();
    assert_eq!(
        users, 1,
        "Recovery must not fabricate a second user message"
    );
    assert!(!fixture.pi_log().contains("the session was stopped"));
    sessions::stop(&fixture.core).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn restarting_an_idle_pi_does_not_invent_work() {
    let fixture = Fixture::with(Pi::Fake { turn_ms: 0 }).await;
    let record = fixture.new_session().await;
    fixture.wait_for_pi(record.id).await;
    let old = pid(&fixture.listed(record.id).unwrap(), PaneRole::Pi);
    sessions::handle(&fixture.core, record.id)
        .unwrap()
        .call(|session| Box::pin(session.restart_for_client()))
        .await
        .unwrap()
        .unwrap();
    fixture
        .until("idle replacement Pi", || {
            fixture.listed(record.id).is_some_and(|row| {
                let next = pid(&row, PaneRole::Pi);
                next > 0 && next != old
            })
        })
        .await;
    fixture.wait_for_pi(record.id).await;
    assert!(!fixture.pi_log().contains("RESUME_TURN"));
    sessions::stop(&fixture.core).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn explicit_stop_intent_is_not_resurrected_even_before_its_receipt() {
    for daemon_restart in [false, true] {
        let mut fixture = Fixture::with(Pi::Fake { turn_ms: 30_000 }).await;
        let record = working_session(&fixture).await;
        let old = pid(&record, PaneRole::Pi);
        // The same admission used by ops::stop_turn, before any stop I/O/receipt. Leave the
        // fake running to expose a stale "working" observation at restart.
        let link = sessions::handle(&fixture.core, record.id)
            .unwrap()
            .with(|session| session.pi_stop_link())
            .await
            .unwrap()
            .unwrap();
        drop(link);
        {
            let view = fixture.core.catalog.view();
            assert!(view.sessions[&record.id].working);
            assert!(!view.sessions[&record.id].recoverable);
        }
        fixture.set_turn_ms(0);
        if daemon_restart {
            fixture.restart().await;
        } else {
            sessions::handle(&fixture.core, record.id)
                .unwrap()
                .call(|session| Box::pin(session.restart_for_client()))
                .await
                .unwrap()
                .unwrap();
        }
        fixture
            .until("a replacement after explicit stop intent", || {
                fixture.listed(record.id).is_some_and(|row| {
                    let next = pid(&row, PaneRole::Pi);
                    next > 0 && next != old
                })
            })
            .await;
        fixture.wait_for_pi(record.id).await;
        assert!(!fixture.pi_log().contains("RESUME_TURN"));
        sessions::stop(&fixture.core).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_real_prompt_supersedes_unclaimed_restart_recovery() {
    let fixture = Fixture::with(Pi::Fake { turn_ms: 30_000 }).await;
    let record = working_session(&fixture).await;
    fixture.set_startup_ms(300);
    fixture.set_turn_ms(0);
    sessions::handle(&fixture.core, record.id)
        .unwrap()
        .call(|session| Box::pin(session.restart_for_client()))
        .await
        .unwrap()
        .unwrap();
    sessions::prompt(
        &fixture.core,
        crate::session::prompts::Outgoing {
            session_id: record.id,
            text: axo_protocol::rpc::PromptText::parse("new real request".into()).unwrap(),
            delivery: axo_protocol::rpc::PromptDelivery::FollowUp,
            origin: Origin::Person,
        },
        None,
        vec![],
        Duration::ZERO,
    )
    .await
    .unwrap();
    assert!(
        !fixture.core.catalog.view().sessions[&record.id].recoverable,
        "An accepted queued prompt must not recreate old recovery intent"
    );
    fixture
        .until("the queued real request", || {
            fixture.pi_log().contains("SENT:new real request")
        })
        .await;
    assert!(!fixture.pi_log().contains("RESUME_TURN"));
    sessions::stop(&fixture.core).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn recovery_survives_another_graceful_stop_before_the_replacement_is_ready() {
    let mut fixture = Fixture::with(Pi::Fake { turn_ms: 30_000 }).await;
    let record = working_session(&fixture).await;
    fixture.set_turn_ms(0);
    let gate = fixture.directory.join("startup-gate");
    fs::write(&gate, "hold").unwrap();
    fixture.restart().await;
    fixture
        .until("captured recovery in the startup catalog", || {
            fixture
                .core
                .catalog
                .view()
                .sessions
                .get(&record.id)
                .is_some_and(|e| e.recoverable)
        })
        .await;
    assert!(
        !fixture.pi_log().contains("RESUME_TURN"),
        "The first replacement must remain behind the gate"
    );
    fixture.restart().await;
    fs::write(&gate, "open").unwrap();
    fixture
        .until("one recovered turn after the second boot", || {
            fixture.pi_log().matches("RESUME_TURN").count() == 1
        })
        .await;
    fixture
        .until("recovered turn to settle", || {
            !fixture.core.catalog.view().sessions[&record.id].recoverable
        })
        .await;
    assert!(!fixture.pi_log().contains("the session was stopped"));
    sessions::stop(&fixture.core).await;
}

/// A layout the store cannot read is no reason to lose the Session: it is restored with its panes
/// and no layout, which clients lay out themselves.
#[tokio::test(flavor = "multi_thread")]
async fn a_session_whose_stored_layout_is_damaged_is_restored_without_it() {
    let mut fixture = Fixture::new().await;
    let record = fixture.new_session().await;
    crate::sessions::stop(&fixture.core).await;
    let id = record.id;
    fixture
        .core
        .store
        .call(move |database| {
            database
                .execute(
                    "UPDATE sessions SET layout_json = '{not a layout' WHERE id = ?1",
                    rusqlite::params![id.to_string()],
                )
                .map_err(std::io::Error::other)
        })
        .await
        .unwrap();
    fixture.restart().await;
    let restored = fixture.listed(record.id).expect("restored");
    assert_eq!(restored.shells.len(), 2);
    assert_eq!(restored.layout, None, "a damaged layout is ignored");
}
