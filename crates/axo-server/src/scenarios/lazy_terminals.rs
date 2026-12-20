//! Lazy / dormant companion terminal PTYs and safe idle terminal reaping.

use std::fs;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::time::{Duration, Instant};

use axo_managed_agents::Principal;
use axo_protocol::rpc::{SessionLocation, TerminalBytes, TerminalText};
use axo_protocol::{Availability, PaneRole, SessionId, ShellId, Viewport};
use axo_pty::WindowSize;
use axo_pty::attach::{self, Attachment};
use serde_json::json;

use crate::agents::protocols_service;
use crate::core::lock;
use crate::idle_pis;
use crate::ops;
use crate::sessions;
use crate::settings::ShellCommand;
use crate::test_support::{Fixture, Pi, alive, pane, pid};

async fn has_running_pty(fixture: &Fixture, id: SessionId, shell: ShellId) -> bool {
    sessions::handle(&fixture.core, id)
        .unwrap()
        .with(move |session| session.has_running_pty(shell))
        .await
        .unwrap()
}

async fn total_running_terminals(fixture: &Fixture) -> usize {
    let mut count = 0;
    for handle in fixture.core.registry.all() {
        count += handle
            .with(|session| session.running_terminal_count())
            .await
            .unwrap_or(0);
    }
    count
}

async fn attach(fixture: &Fixture, shell: ShellId) -> Attachment {
    let socket = fixture.core.attach_socket_path.clone();
    tokio::task::spawn_blocking(move || attach::connect(&socket, shell.get()))
        .await
        .unwrap()
        .unwrap()
}

fn use_real_sh(fixture: &Fixture) {
    // Use POSIX `/bin/sh` with no login startup noise so tests run real commands quickly and
    // deterministically with real job control / child processes.
    lock(&fixture.core.settings).shell_command = ShellCommand::parse("/bin/sh").unwrap();
}

fn viewport(width: f64) -> Viewport {
    serde_json::from_value(json!({
        "terminalArea": { "width": width, "height": 600.0 },
        "backingScale": 2.0,
        "cell": { "width": 16, "height": 34 },
        "padding": { "top": 10, "bottom": 10, "left": 2, "right": 2 },
        "dividerThickness": 1.0
    }))
    .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn creating_and_restoring_sessions_allocates_zero_companion_terminal_ptys() {
    let mut fixture = Fixture::with(Pi::Fake { turn_ms: 0 }).await;
    let project = fixture.directory.join("project");
    fs::create_dir_all(&project).unwrap();

    let mut created = Vec::new();
    for _ in 0..5 {
        let record = sessions::create(
            &fixture.core,
            SessionLocation::InFolder(project.clone()).into(),
        )
        .await
        .unwrap();
        let terminal = record
            .shells
            .iter()
            .find(|shell| shell.role == PaneRole::Terminal)
            .expect("companion terminal metadata present");
        assert_eq!(terminal.availability, Availability::Available);
        assert_eq!(terminal.process_id, 0);
        assert!(terminal.pty_device.is_empty());
        assert_eq!(terminal.initial_pwd, project);
        assert!(!has_running_pty(&fixture, record.id, terminal.id).await);
        created.push((record.id, terminal.id));
    }
    assert_eq!(
        total_running_terminals(&fixture).await,
        0,
        "newly created sessions must allocate 0 companion terminal PTYs"
    );

    // Stop, age all sessions past ACTIVE_ON_START (>1h) so Pis restore dormant too, then restore.
    sessions::stop(&fixture.core).await;
    fixture
        .core
        .store
        .call(|database| {
            database
                .execute(
                    "UPDATE sessions SET created_at = ?1, last_message_at = NULL",
                    rusqlite::params![axo_store::unix_timestamp() - 7200],
                )
                .map_err(std::io::Error::other)?;
            Ok(())
        })
        .await
        .unwrap();
    let (core, previous) = crate::open_core(
        &fixture.directory,
        &fixture.directory.join("sessions"),
        &fixture.directory.join("axod.sock"),
    )
    .unwrap();
    sessions::restore(&core, previous).await.unwrap();
    fixture.core = core;

    assert_eq!(
        total_running_terminals(&fixture).await,
        0,
        "restoring dormant sessions must allocate 0 companion terminal PTYs"
    );
    for (session_id, terminal_id) in created {
        let listed = fixture.listed(session_id).expect("session restored");
        let terminal = listed
            .shells
            .iter()
            .find(|shell| shell.id == terminal_id)
            .expect("terminal metadata preserved across restore");
        assert_eq!(terminal.role, PaneRole::Terminal);
        assert_eq!(terminal.availability, Availability::Available);
        assert_eq!(terminal.process_id, 0);
        assert!(terminal.pty_device.is_empty());
        assert_eq!(terminal.initial_pwd, project);
        assert!(!has_running_pty(&fixture, session_id, terminal_id).await);
        let pi = pane(&listed, PaneRole::Pi);
        assert!(!has_running_pty(&fixture, session_id, pi).await);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn listing_and_inspecting_dormant_sessions_never_wakes_companion_terminal_ptys() {
    let mut fixture = Fixture::new().await;
    fixture.listen_admitting(crate::callers::may_type_into);
    let record = fixture.new_session().await;
    let terminal = pane(&record, PaneRole::Terminal);
    assert!(!has_running_pty(&fixture, record.id, terminal).await);

    // 1. Catalog listing
    let listed = fixture.core.catalog.records();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].shells.len(), 2);

    // 2. Shell busy query
    let busy = ops::busy(&fixture.core, record.id, terminal).await.unwrap();
    assert!(!busy.busy);
    assert!(busy.foreground_process.is_none());

    // 3. Screen read (RPC)
    let screen = ops::screen(&fixture.core, record.id, terminal, 100)
        .await
        .unwrap();
    assert!(screen.text.is_empty());
    assert!(!screen.truncated);

    // 4. Resize + viewport update
    ops::resize(
        &fixture.core,
        record.id,
        terminal,
        WindowSize::new(36, 120).unwrap(),
    )
    .await
    .unwrap();
    sessions::set_viewport(&fixture.core, viewport(1000.0))
        .await
        .unwrap();

    // 5. Session wake (only wakes Pi, never companion terminals)
    let _ = ops::wake(&fixture.core, record.id, None).await.unwrap();

    // 6. MCP terminals_list and terminals_read
    let listed_mcp = protocols_service::dispatch(
        &fixture.core,
        &Principal::Person,
        "terminals_list",
        json!({ "scope": record.id.to_string() }),
    )
    .await
    .unwrap()
    .unwrap();
    let terminals = listed_mcp["terminals"].as_array().unwrap();
    assert_eq!(terminals.len(), 1, "{listed_mcp}");
    let terminal_id = terminals[0]["id"].as_str().unwrap().to_owned();
    assert_eq!(terminal_id, format!("{}:{}", record.id, terminal.get()));
    assert_eq!(terminals[0]["status"], "running");

    let read_mcp = protocols_service::dispatch(
        &fixture.core,
        &Principal::Person,
        "terminals_read",
        json!({ "terminalId": terminal_id }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(read_mcp["screen"], "");
    assert_eq!(read_mcp["status"], "running");

    // 7. Unauthorized attach attempt must reject without waking
    let socket = fixture.core.attach_socket_path.clone();
    let refused = tokio::task::spawn_blocking(move || attach::open(&socket, terminal.get()))
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(refused.kind(), std::io::ErrorKind::PermissionDenied);

    // Confirm 0 companion terminal PTYs were allocated across all inspection operations.
    assert!(!has_running_pty(&fixture, record.id, terminal).await);
    assert_eq!(total_running_terminals(&fixture).await, 0);
    assert_eq!(
        pid(&fixture.listed(record.id).unwrap(), PaneRole::Terminal),
        0
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn attaching_to_a_dormant_terminal_transparently_wakes_it_and_runs_commands() {
    let mut fixture = Fixture::new().await;
    use_real_sh(&fixture);
    fixture.listen();

    let project = fixture.directory.join("work-attach");
    fs::create_dir_all(&project).unwrap();
    let record = sessions::create(
        &fixture.core,
        SessionLocation::InFolder(project.clone()).into(),
    )
    .await
    .unwrap();
    let terminal = pane(&record, PaneRole::Terminal);
    assert!(!has_running_pty(&fixture, record.id, terminal).await);

    // Resize while dormant: must be preserved when the PTY spawns on attach.
    ops::resize(
        &fixture.core,
        record.id,
        terminal,
        WindowSize::new(40, 132).unwrap(),
    )
    .await
    .unwrap();
    assert!(!has_running_pty(&fixture, record.id, terminal).await);

    let mut attachment = attach(&fixture, terminal).await;
    assert!(has_running_pty(&fixture, record.id, terminal).await);
    let size = sessions::handle(&fixture.core, record.id)
        .unwrap()
        .with(move |session| session.pty_size(terminal))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(size, (40, 132));

    let listed = fixture.listed(record.id).unwrap();
    let shell = listed.shells.iter().find(|s| s.id == terminal).unwrap();
    assert!(shell.process_id > 0);
    assert!(shell.pty_device.starts_with("/dev/"), "{shell:?}");
    assert_eq!(shell.initial_pwd, project);

    // Run a command over the attached PTY master and confirm cwd + output.
    let expected_cwd = project.to_string_lossy().into_owned();
    let master_fd = attachment.pty.as_raw_fd();
    let output = tokio::task::spawn_blocking(move || {
        // SAFETY: duplicates the attachment's live PTY master for writing.
        let dup = unsafe { libc::dup(master_fd) };
        assert!(dup >= 0);
        // SAFETY: `dup` is a freshly duplicated owned descriptor.
        let mut writer = unsafe { fs::File::from_raw_fd(dup) };
        writer
            .write_all(b"pwd; printf 'AXO_LAZY_%s\\n' ATTACH_OK\n")
            .unwrap();
        attachment
            .control
            .set_read_timeout(Some(Duration::from_millis(200)))
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut collected = Vec::new();
        let mut buf = [0_u8; 4096];
        while Instant::now() < deadline {
            match attachment.control.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    collected.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&collected);
                    if text.contains("AXO_LAZY_ATTACH_OK") {
                        return text.into_owned();
                    }
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(error) => panic!("read attach stream: {error}"),
            }
        }
        String::from_utf8_lossy(&collected).into_owned()
    })
    .await
    .unwrap();
    assert!(
        output.contains("AXO_LAZY_ATTACH_OK") && output.contains(&expected_cwd),
        "unexpected terminal output: {output:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn writing_to_a_dormant_terminal_via_rpc_and_mcp_wakes_it_transparently() {
    let fixture = Fixture::new().await;
    use_real_sh(&fixture);

    // 1. RPC sequenced input (`ops::write_input`)
    let first = fixture.new_session().await;
    let first_terminal = pane(&first, PaneRole::Terminal);
    assert!(!has_running_pty(&fixture, first.id, first_terminal).await);
    let cmd = TerminalBytes::from_base64(&axo_protocol::base64::encode(
        b"printf 'AXO_RPC_%s\\n' WAKE_OK\n",
    ))
    .unwrap();
    ops::write_input(&fixture.core, first.id, first_terminal, 0, cmd)
        .await
        .unwrap();
    assert!(has_running_pty(&fixture, first.id, first_terminal).await);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let screen = ops::screen(&fixture.core, first.id, first_terminal, 50)
            .await
            .unwrap();
        if screen.text.contains("AXO_RPC_WAKE_OK") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "woken terminal screen never showed RPC output: {:?}",
            screen.text
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // 2. MCP `terminals_write` + `terminals_read`
    let second = fixture.new_session().await;
    let second_terminal = pane(&second, PaneRole::Terminal);
    assert!(!has_running_pty(&fixture, second.id, second_terminal).await);
    let mcp_id = format!("{}:{}", second.id, second_terminal.get());
    let wrote = protocols_service::dispatch(
        &fixture.core,
        &Principal::Person,
        "terminals_write",
        json!({
            "terminalId": mcp_id,
            "data": "printf 'AXO_MCP_%s\\n' WAKE_OK\n",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(wrote["terminalId"], mcp_id);
    assert!(has_running_pty(&fixture, second.id, second_terminal).await);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let read = protocols_service::dispatch(
            &fixture.core,
            &Principal::Person,
            "terminals_read",
            json!({ "terminalId": mcp_id }),
        )
        .await
        .unwrap()
        .unwrap();
        if read["screen"]
            .as_str()
            .is_some_and(|s| s.contains("AXO_MCP_WAKE_OK"))
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "MCP woken terminal never showed output: {read}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_terminal_reaping_sleeps_idle_shells_without_disturbing_attached_or_busy_ones() {
    let mut fixture = Fixture::new().await;
    use_real_sh(&fixture);
    fixture.listen();

    // Session A: woken, unattached, completely idle shell prompt.
    let idle_session = fixture.new_session().await;
    let idle_shell = pane(&idle_session, PaneRole::Terminal);
    ops::write_text(
        &fixture.core,
        idle_session.id,
        idle_shell,
        TerminalText::try_from("printf 'AXO_IDLE_%s\\n' READY\n".to_owned()).unwrap(),
    )
    .await
    .unwrap();

    // Session B: woken, has an active attached client.
    let attached_session = fixture.new_session().await;
    let attached_shell = pane(&attached_session, PaneRole::Terminal);
    let _viewer = attach(&fixture, attached_shell).await;

    // Session C: woken, unattached, running an active foreground command (`sleep 30`).
    let fg_session = fixture.new_session().await;
    let fg_shell = pane(&fg_session, PaneRole::Terminal);
    ops::write_text(
        &fixture.core,
        fg_session.id,
        fg_shell,
        TerminalText::try_from("sleep 30\n".to_owned()).unwrap(),
    )
    .await
    .unwrap();

    // Session D: woken, unattached, running a background child process (`sleep 30 &`).
    let bg_session = fixture.new_session().await;
    let bg_shell = pane(&bg_session, PaneRole::Terminal);
    ops::write_text(
        &fixture.core,
        bg_session.id,
        bg_shell,
        TerminalText::try_from("sleep 30 </dev/null >/dev/null 2>&1 & printf 'AXO_BG_%s\\n' STARTED\n".to_owned()).unwrap(),
    )
    .await
    .unwrap();

    // Wait for A's echo to settle, C's foreground sleep to be active, and D's background job to start.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let a_ready = ops::screen(&fixture.core, idle_session.id, idle_shell, 20)
            .await
            .unwrap()
            .text
            .contains("AXO_IDLE_READY");
        let a_not_busy = !ops::busy(&fixture.core, idle_session.id, idle_shell)
            .await
            .unwrap()
            .busy;
        let c_busy = ops::busy(&fixture.core, fg_session.id, fg_shell)
            .await
            .unwrap()
            .busy;
        let d_started = ops::screen(&fixture.core, bg_session.id, bg_shell, 20)
            .await
            .unwrap()
            .text
            .contains("AXO_BG_STARTED");
        if a_ready && a_not_busy && c_busy && d_started {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "setup timed out: a_ready={a_ready} a_not_busy={a_not_busy} c_busy={c_busy} d_started={d_started}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let idle_old_pid = pid(&fixture.listed(idle_session.id).unwrap(), PaneRole::Terminal);
    let attached_pid = pid(
        &fixture.listed(attached_session.id).unwrap(),
        PaneRole::Terminal,
    );
    let fg_pid = pid(&fixture.listed(fg_session.id).unwrap(), PaneRole::Terminal);
    let bg_pid = pid(&fixture.listed(bg_session.id).unwrap(), PaneRole::Terminal);
    assert!(idle_old_pid > 1 && attached_pid > 1 && fg_pid > 1 && bg_pid > 1);

    // Reap with a 0-second threshold: ONLY Session A (idle, unattached, no children) may sleep.
    let reaped = idle_pis::reap_idle_terminals(&fixture.core, Duration::ZERO).await;
    assert_eq!(reaped, vec![(idle_session.id, idle_shell)]);

    // Session A returned to dormant cleanly: PTY released, process stopped, metadata intact.
    assert!(!has_running_pty(&fixture, idle_session.id, idle_shell).await);
    let after_a = fixture.listed(idle_session.id).unwrap();
    let after_a_shell = after_a.shells.iter().find(|s| s.id == idle_shell).unwrap();
    assert_eq!(after_a_shell.process_id, 0);
    assert!(after_a_shell.pty_device.is_empty());
    assert_eq!(after_a_shell.availability, Availability::Available);
    fixture
        .until("reaped idle shell process to exit", || !alive(idle_old_pid))
        .await;

    // Sessions B (attached), C (foreground command), and D (background child) stay untouched!
    for (label, sid, sh, original_pid) in [
        ("attached", attached_session.id, attached_shell, attached_pid),
        ("foreground", fg_session.id, fg_shell, fg_pid),
        ("background", bg_session.id, bg_shell, bg_pid),
    ] {
        assert!(
            has_running_pty(&fixture, sid, sh).await,
            "{label} terminal must not be reaped"
        );
        assert!(alive(original_pid), "{label} shell PID must stay alive");
        assert_eq!(
            pid(&fixture.listed(sid).unwrap(), PaneRole::Terminal),
            original_pid,
            "{label} catalog PID must stay unchanged"
        );
    }

    // Re-waking the reaped Session A terminal works transparently with a fresh shell process.
    ops::write_text(
        &fixture.core,
        idle_session.id,
        idle_shell,
        TerminalText::try_from("printf 'AXO_REWOKE_%s\\n' OK\n".to_owned()).unwrap(),
    )
    .await
    .unwrap();
    assert!(has_running_pty(&fixture, idle_session.id, idle_shell).await);
    let rewoke_pid = pid(&fixture.listed(idle_session.id).unwrap(), PaneRole::Terminal);
    assert!(rewoke_pid > 1 && rewoke_pid != idle_old_pid);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let screen = ops::screen(&fixture.core, idle_session.id, idle_shell, 50)
            .await
            .unwrap();
        if screen.text.contains("AXO_REWOKE_OK") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "rewoken terminal never showed output: {:?}",
            screen.text
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    sessions::stop(&fixture.core).await;
}
