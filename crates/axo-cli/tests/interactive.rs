//! A real outer terminal -> actual CLI -> private axod -> fake Pi. No personal service or UI.
use super::{cli, cli_binary, support};
use serde_json::Value;
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Terminal {
    master: File,
    slave: File,
    child: Child,
    bytes: Vec<u8>,
    original: libc::termios,
    receipt: std::path::PathBuf,
}
impl Terminal {
    fn start(daemon: &support::Axod, folder: &std::path::Path, args: &[&str]) -> Self {
        Self::with_env(daemon, folder, args, &[])
    }
    fn with_env(
        daemon: &support::Axod,
        folder: &std::path::Path,
        args: &[&str],
        env: &[(&str, &str)],
    ) -> Self {
        let (mut master, mut slave) = (-1, -1);
        let mut size = libc::winsize {
            ws_row: 25,
            ws_col: 90,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: openpty fills two owned descriptors; null termios selects defaults.
        assert_eq!(
            unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    &mut size,
                )
            },
            0
        );
        // SAFETY: successful openpty returned two distinct descriptors, owned exactly once.
        let (master, slave) = unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) };
        for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
            // SAFETY: private fixture descriptors are live; only CLOEXEC is changed.
            assert_eq!(
                unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) },
                0
            );
        }
        // SAFETY: this unshared test-side master is owned by this fixture only.
        let status = unsafe { libc::fcntl(master.as_raw_fd(), libc::F_GETFL) };
        assert_eq!(
            unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFL, status | libc::O_NONBLOCK) },
            0
        );
        let original = settings(&slave);
        let receipt = daemon.home().join(format!(
            "terminal-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut command = Command::new(support::runfile("AXO_CLI_TERMINAL_SUPERVISOR"));
        command
            .arg(cli_binary())
            .arg(&receipt)
            .arg("--socket")
            .arg(daemon.socket())
            .args(args)
            .current_dir(folder)
            .env_remove("AXO_SOCKET")
            .env_remove("AXO_SESSION_ID")
            .envs(env.iter().copied())
            .stdin(Stdio::from(slave.try_clone().unwrap()))
            .stdout(Stdio::from(slave.try_clone().unwrap()))
            .stderr(Stdio::from(slave.try_clone().unwrap()));
        // SAFETY: only async-signal-safe session/terminal syscalls run after fork.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0
                    || libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0
                    || libc::tcsetpgrp(0, libc::getpgrp()) < 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Self {
            master,
            slave,
            child: command.spawn().unwrap(),
            bytes: Vec::new(),
            original,
            receipt,
        }
    }
    fn wait(&mut self, what: &str, mut done: impl FnMut(&Self) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !done(self) {
            let mut bytes = [0; 8192];
            match self.master.read(&mut bytes) {
                Ok(n) => self.bytes.extend_from_slice(&bytes[..n]),
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                    ) => {}
                Err(e) if e.raw_os_error() == Some(libc::EIO) => {}
                Err(e) => panic!("{what}: {e}"),
            }
            assert!(self.bytes.len() < 2 * 1024 * 1024);
            assert!(
                Instant::now() < deadline,
                "{what}: {}",
                String::from_utf8_lossy(&self.bytes)
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    fn ready(&mut self) {
        self.wait("CLI to enter raw mode", |s| {
            settings(&s.slave).c_lflag & libc::ICANON == 0
        });
    }
    fn send(&mut self, bytes: &[u8]) {
        let mut pending = bytes;
        let deadline = Instant::now() + Duration::from_secs(5);
        while !pending.is_empty() {
            match self.master.write(pending) {
                Ok(n) if n > 0 => pending = &pending[n..],
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5))
                }
                other => panic!("cannot type into private terminal: {other:?}"),
            }
            assert!(Instant::now() < deadline);
        }
    }
    fn sees(&mut self, bytes: &[u8]) {
        self.wait("terminal bytes", |s| {
            s.bytes.windows(bytes.len()).any(|w| w == bytes)
        });
    }
    fn drain(&mut self) {
        let mut bytes = [0; 8192];
        match self.master.read(&mut bytes) {
            Ok(n) => self.bytes.extend_from_slice(&bytes[..n]),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) => {}
            Err(e) if e.raw_os_error() == Some(libc::EIO) => {}
            Err(e) => panic!("private terminal read: {e}"),
        }
    }
    fn exit(&mut self) -> std::process::ExitStatus {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            self.drain(); // Like a terminal renderer, keep draining while the session leader exits.
            if let Some(status) = std::fs::read_to_string(self.receipt.with_extension("status"))
                .ok()
                .and_then(|s| s.parse::<i32>().ok())
            {
                self.drain();
                return std::process::ExitStatus::from_raw(status);
            }
            assert!(
                self.child.try_wait().unwrap().is_none(),
                "terminal supervisor exited early"
            );
            assert!(Instant::now() < deadline, "CLI did not detach");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    fn signal(&self, number: i32) {
        let pid = std::fs::read_to_string(self.receipt.with_extension("pid"))
            .unwrap()
            .parse::<i32>()
            .unwrap();
        // SAFETY: this exact fixture CLI remains an owned unreaped child of the supervisor.
        assert_eq!(unsafe { libc::kill(pid, number) }, 0);
    }
    fn no_typeahead(&self) {
        let mut count: libc::c_int = -1;
        // SAFETY: query only our private outer terminal's queued input, not its output.
        assert_eq!(
            unsafe { libc::ioctl(self.slave.as_raw_fd(), libc::FIONREAD, &mut count) },
            0
        );
        assert_eq!(
            count, 0,
            "agent-intended typeahead must never reach the outer shell"
        );
    }
    fn restored(&self) {
        let after = settings(&self.slave);
        assert_eq!(
            (
                after.c_iflag,
                after.c_oflag,
                after.c_cflag,
                after.c_lflag & !libc::PENDIN,
                after.c_cc
            ),
            (
                self.original.c_iflag,
                self.original.c_oflag,
                self.original.c_cflag,
                self.original.c_lflag & !libc::PENDIN,
                self.original.c_cc
            )
        );
        // PENDIN above is transient kernel input-retyping state, not a saved configuration.
        // Compare public/settable file-status flags, not Darwin's private tty classification.
        let public_flags =
            libc::O_ACCMODE | libc::O_NONBLOCK | libc::O_APPEND | libc::O_ASYNC | libc::O_SYNC;
        // SAFETY: this is a query on the fixture's still-open slave.
        assert_eq!(
            unsafe { libc::fcntl(self.slave.as_raw_fd(), libc::F_GETFL) } & public_flags,
            std::fs::read_to_string(self.receipt.with_extension("flags"))
                .unwrap()
                .parse::<i32>()
                .unwrap()
                & public_flags
        );
    }
}
impl Drop for Terminal {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            // SAFETY: this exact private child is still owned and unreaped; never a service PID.
            unsafe {
                libc::kill(self.child.id() as i32, libc::SIGCONT);
                libc::kill(self.child.id() as i32, libc::SIGTERM);
            }
            let deadline = Instant::now() + Duration::from_secs(1);
            while self.child.try_wait().ok().flatten().is_none() && Instant::now() < deadline {
                self.drain();
                std::thread::sleep(Duration::from_millis(10));
            }
            if self.child.try_wait().ok().flatten().is_none() {
                let _ = self.child.kill();
            }
            // Do not let a failed private fixture hang the whole test process in wait4.
            let deadline = Instant::now() + Duration::from_secs(1);
            while self.child.try_wait().ok().flatten().is_none() && Instant::now() < deadline {
                self.drain();
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
}
fn settings(file: &File) -> libc::termios {
    let mut value = std::mem::MaybeUninit::<libc::termios>::uninit();
    // SAFETY: tcgetattr initializes the entire termios on success.
    assert_eq!(
        unsafe { libc::tcgetattr(file.as_raw_fd(), value.as_mut_ptr()) },
        0
    );
    unsafe { value.assume_init() }
}
fn pi(session: &Value) -> &Value {
    session["shells"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["role"] == "pi")
        .unwrap()
}

fn linked_echo() -> (support::hub::FakeHub, support::Axod, Value) {
    let hub = support::hub::FakeHub::start();
    let daemon = support::Axod::with(support::Options {
        relay_url: Some(hub.url()),
        env: vec![
            ("AXO_FAKE_PI_TERMINAL_ECHO".into(), "1".into()),
            ("AXO_FAKE_PI_TERMINAL_IMPORT".into(), "1".into()),
        ],
        ..Default::default()
    });
    daemon.ok(
        "axo.relay.link",
        serde_json::json!({"code":support::hub::CODE}),
    );
    hub.wait_until_connected();
    let registration = hub.wait_for_request("axo.host.register");
    let target = serde_json::json!({"hostId":registration["params"]["hostId"],"hostGeneration":registration["params"]["hostGeneration"]});
    (hub, daemon, target)
}

fn approve_attachment(
    daemon: &support::Axod,
    hub: &support::hub::FakeHub,
    target: &Value,
    expected: &str,
) {
    let question = daemon.wait_for("scoped terminal permission", || {
        daemon.ok("axo.elicitation.list", serde_json::json!({}))["elicitations"]
            .as_array()?
            .first()
            .cloned()
    });
    assert_eq!(question["sessionId"], expected);
    hub.ok(
        "axo.elicitation.resolve",
        serde_json::json!({"target":target,"elicitationId":question["id"],"action":"accept"}),
    );
}

#[test]
fn resume_finds_latest_created_in_cwd_without_creating_or_replacing_the_agent() {
    let (hub, daemon, target) = linked_echo();
    let folder = daemon.home().join("resume-project");
    std::fs::create_dir(&folder).unwrap();
    let old = daemon.ok("axo.session.create", serde_json::json!({"folder":folder}));
    let newest = daemon.ok("axo.session.create", serde_json::json!({"folder":folder}));
    daemon.wait_for_pi(&newest);
    let elsewhere = daemon.ok(
        "axo.session.create",
        serde_json::json!({"folder":daemon.home()}),
    );
    let id = newest["id"].as_str().unwrap();
    let pid = pi(&newest)["processId"].clone();
    let mut terminal = Terminal::start(&daemon, &folder, &["resume"]);
    approve_attachment(&daemon, &hub, &target, id);
    terminal.sees(format!("Axo Session {id}").as_bytes());
    terminal.ready();
    terminal.send(b"resumed-same-process");
    terminal.sees(b"resumed-same-process");
    terminal.send(b"\x1dd");
    assert!(terminal.exit().success());
    terminal.restored();
    assert_eq!(daemon.sessions().len(), 3);
    assert_eq!(
        pi(&daemon
            .sessions()
            .into_iter()
            .find(|s| s["id"] == id)
            .unwrap())["processId"],
        pid
    );
    assert_ne!(old["id"], newest["id"]);
    assert_ne!(elsewhere["id"], newest["id"]);
    let empty = daemon.home().join("empty-project");
    std::fs::create_dir(&empty).unwrap();
    let mut none = Terminal::start(&daemon, &empty, &["resume"]);
    assert_eq!(none.exit().code(), Some(4));
    none.restored();
    assert_eq!(daemon.sessions().len(), 3);
}

#[test]
fn attach_picker_searches_before_authorizing_and_cancel_restores_terminal_without_mutation() {
    let (hub, daemon, target) = linked_echo();
    daemon.ok(
        "axo.session.create",
        serde_json::json!({"folder":daemon.home(),"name":"database migration"}),
    );
    let wanted = daemon.ok(
        "axo.session.create",
        serde_json::json!({"folder":daemon.home(),"name":"Frontend search target"}),
    );
    daemon.wait_for_pi(&wanted);
    let mut picker = Terminal::start(&daemon, &daemon.home(), &["attach"]);
    picker.sees(b"Search: ");
    picker.send(b"Frntsrch\r");
    let id = wanted["id"].as_str().unwrap();
    approve_attachment(&daemon, &hub, &target, id);
    picker.sees(format!("Axo Session {id}").as_bytes());
    picker.send(b"picker-attached");
    picker.sees(b"picker-attached");
    picker.send(b"\x1dd");
    assert!(picker.exit().success());
    picker.restored();
    picker.no_typeahead();
    let mut cancelled = Terminal::start(&daemon, &daemon.home(), &["attach"]);
    cancelled.sees(b"Search: ");
    cancelled.send(b"unmatched-name\x03");
    assert_eq!(cancelled.exit().code(), Some(130));
    cancelled.restored();
    cancelled.no_typeahead();
    assert_eq!(daemon.sessions().len(), 2);
    assert!(
        daemon.ok("axo.elicitation.list", serde_json::json!({}))["elicitations"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

fn import_source(daemon: &support::Axod) -> (std::path::PathBuf, String) {
    let source = daemon.home().join("original transcript.jsonl");
    let bytes = concat!(
        "{\"type\":\"session\",\"version\":3,\"id\":\"11111111-1111-4111-8111-111111111111\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"cwd\":\"/original\"}\n",
        "{\"type\":\"message\",\"id\":\"entry\",\"parentId\":null,\"timestamp\":\"2026-01-01T00:00:01Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"retained-import-history\"}],\"timestamp\":1767225601000}}\n"
    ).to_owned();
    std::fs::write(&source, &bytes).unwrap();
    (source, bytes)
}

#[test]
fn cli_import_copies_history_and_attaches_without_a_second_creation_or_permission_prompt() {
    let (_hub, daemon, _target) = linked_echo();
    let folder = daemon.home().join("import-project");
    std::fs::create_dir(&folder).unwrap();
    let (source, bytes) = import_source(&daemon);
    let mut terminal = Terminal::start(
        &daemon,
        &folder,
        &["session", "import", "../original transcript.jsonl"],
    );
    terminal.ready();
    terminal.sees(b"Axo Session ");
    let sessions = daemon.sessions();
    assert_eq!(sessions.len(), 1);
    let imported = &sessions[0];
    assert_eq!(
        std::path::Path::new(imported["folder"].as_str().unwrap()),
        folder.canonicalize().unwrap()
    );
    let copy = std::path::Path::new(imported["piSessionFile"].as_str().unwrap());
    assert_ne!(copy, source);
    assert!(
        std::fs::read_to_string(copy)
            .unwrap()
            .contains("retained-import-history")
    );
    assert_eq!(std::fs::read_to_string(&source).unwrap(), bytes);
    terminal.send(b"imported-agent-input");
    terminal.sees(b"imported-agent-input");
    terminal.send(b"\x1dd");
    assert!(terminal.exit().success());
    terminal.restored();
    assert_eq!(daemon.sessions().len(), 1);
    assert!(
        daemon.ok("axo.elicitation.list", serde_json::json!({}))["elicitations"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn slash_import_moves_the_same_external_terminal_to_the_imported_conversation_without_destroying_either()
 {
    let (_hub, daemon, _target) = linked_echo();
    let folder = daemon.home().join("slash-import-project");
    std::fs::create_dir(&folder).unwrap();
    let (source, bytes) = import_source(&daemon);
    let mut terminal = Terminal::start(&daemon, &folder, &[]);
    terminal.ready();
    // Raw PTY admission can precede Pi's extension startup; wait for the command owner.
    let original = daemon.wait_for_pi(&daemon.sessions()[0]);
    terminal.send(format!("/axo-import \"{}\"\r", source.display()).as_bytes());
    let imported = daemon.wait_for("slash import creates owned successor", || {
        daemon
            .sessions()
            .into_iter()
            .find(|s| s["id"] != original["id"])
    });
    terminal.sees(b"Switched to the imported conversation");
    terminal.sees(format!("Axo Session {}", imported["id"].as_str().unwrap()).as_bytes());
    terminal.send(b"input-after-import-handoff");
    terminal.sees(b"input-after-import-handoff");
    terminal.send(b"\x1dd");
    assert!(terminal.exit().success());
    terminal.restored();
    terminal.no_typeahead();
    assert_eq!(std::fs::read_to_string(&source).unwrap(), bytes);
    assert!(
        std::fs::read_to_string(imported["piSessionFile"].as_str().unwrap())
            .unwrap()
            .contains("retained-import-history")
    );
    assert_eq!(daemon.sessions().len(), 2);
    assert_eq!(
        pi(&daemon
            .sessions()
            .into_iter()
            .find(|s| s["id"] == original["id"])
            .unwrap())["processId"],
        pi(&original)["processId"]
    );
    assert!(
        daemon.ok("axo.elicitation.list", serde_json::json!({}))["elicitations"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn bare_axo_creates_once_in_cwd_and_detach_reattaches_the_same_live_agent() {
    let hub = support::hub::FakeHub::start();
    let daemon = support::Axod::with(support::Options {
        relay_url: Some(hub.url()),
        env: vec![("AXO_FAKE_PI_TERMINAL_ECHO".into(), "1".into())],
        ..Default::default()
    });
    daemon.ok(
        "axo.relay.link",
        serde_json::json!({"code":support::hub::CODE}),
    );
    hub.wait_until_connected();
    let registration = hub.wait_for_request("axo.host.register");
    let target = serde_json::json!({"hostId":registration["params"]["hostId"],"hostGeneration":registration["params"]["hostGeneration"]});
    let folder = daemon.home().join("project");
    std::fs::create_dir(&folder).unwrap();
    let mut terminal = Terminal::start(&daemon, &folder, &[]);
    terminal.ready();
    let sessions = daemon.sessions();
    assert_eq!(sessions.len(), 1);
    let session = &sessions[0];
    let id = session["id"].as_str().unwrap();
    let pid = pi(session)["processId"].clone();
    assert_eq!(
        std::path::Path::new(session["folder"].as_str().unwrap()),
        folder.canonicalize().unwrap()
    );
    terminal.send(b"raw-cli-\x03\xff\x1b[A");
    terminal.sees(b"raw-cli-\x03\xff\x1b[A");
    terminal.send(b"\r\nreplay-marker\r\n");
    terminal.sees(b"replay-marker");
    let size = libc::winsize {
        ws_row: 31,
        ws_col: 103,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: ioctl resizes only this fixture's outer PTY and signals its CLI foreground group.
    assert_eq!(
        unsafe { libc::ioctl(terminal.master.as_raw_fd(), libc::TIOCSWINSZ, &size) },
        0
    );
    daemon.wait_for("SIGWINCH to reach the managed pane", || {
        let device = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
            .open(pi(session)["ptyDevice"].as_str()?)
            .ok()?;
        let mut size = libc::winsize {
            ws_row: 0,
            ws_col: 0,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: query the private fixture's slave geometry only; no second reader or input.
        (unsafe { libc::ioctl(device.as_raw_fd(), libc::TIOCGWINSZ, &mut size) } == 0
            && size.ws_row == 31
            && size.ws_col == 103)
            .then_some(())
    });
    terminal.send(b"\x1dd");
    assert!(terminal.exit().success());
    terminal.restored();
    assert_eq!(daemon.sessions().len(), 1);
    assert_eq!(pi(&daemon.sessions()[0])["processId"], pid);
    let mut second = Terminal::start(&daemon, &folder, &["attach", id]);
    let question = daemon.wait_for("a scoped terminal permission question", || {
        daemon.ok("axo.elicitation.list", serde_json::json!({}))["elicitations"]
            .as_array()?
            .first()
            .cloned()
    });
    assert_eq!(question["sessionId"], id);
    assert!(
        daemon
            .call(
                "axo.elicitation.resolve",
                serde_json::json!({"elicitationId":question["id"],"action":"accept"})
            )
            .is_err(),
        "terminal grant must not imply human-answer authority"
    );
    hub.ok(
        "axo.elicitation.resolve",
        serde_json::json!({"target":target,"elicitationId":question["id"],"action":"accept"}),
    );
    second.ready();
    second.sees(b"replay-marker");
    assert_eq!(daemon.sessions().len(), 1);
    assert_eq!(pi(&daemon.sessions()[0])["processId"], pid);
    // A hangup detaches this renderer, not the daemon's agent.
    second.signal(libc::SIGHUP);
    assert_eq!(second.exit().code(), Some(129));
    second.restored();
    assert_eq!(pi(&daemon.sessions()[0])["processId"], pid);
}

#[test]
fn noninteractive_default_and_json_never_create_a_session() {
    let daemon = support::Axod::start();
    assert_eq!(cli(&daemon, &[]).status.code(), Some(2));
    let mut terminal = Terminal::start(&daemon, &daemon.home(), &["--json"]);
    assert_eq!(terminal.exit().code(), Some(2));
    terminal.restored();
    assert!(daemon.sessions().is_empty());
}

#[test]
fn stalled_agent_input_exits_boundedly_and_never_replays_typeahead_into_the_shell() {
    let daemon = support::Axod::with(support::Options {
        env: vec![("AXO_FAKE_PI_TERMINAL_PAUSE_INPUT".into(), "1".into())],
        ..Default::default()
    });
    let mut terminal = Terminal::start(&daemon, &daemon.home(), &[]);
    terminal.ready();
    let session = daemon.sessions()[0].clone();
    let started = Instant::now();
    let mut typed = 0;
    let mut blocked = false;
    while started.elapsed() < Duration::from_secs(2) && typed < 256 * 1024 {
        match terminal.master.write(&[b'z'; 4096]) {
            Ok(n) => typed += n,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                blocked = true;
                std::thread::sleep(Duration::from_millis(5))
            }
            other => panic!("private paste: {other:?}"),
        }
    }
    // Read admission reserves a 4KiB chunk plus a possible held escape prefix:
    // backpressure starts at 60KiB, not at the allocation's full 64KiB capacity.
    assert!(
        blocked && typed >= 60 * 1024,
        "fixture never reached input backpressure: {typed}"
    );
    assert_eq!(terminal.exit().code(), Some(3));
    assert!(started.elapsed() < Duration::from_secs(8));
    terminal.restored();
    terminal.no_typeahead();
    assert!(String::from_utf8_lossy(&terminal.bytes).contains("unsent input"));
    assert_eq!(
        pi(&daemon.sessions()[0])["processId"],
        pi(&session)["processId"]
    );
}

#[test]
fn stopped_renderer_cannot_delay_signal_cleanup_and_does_not_stop_the_agent() {
    let daemon = support::Axod::with(support::Options {
        env: vec![("AXO_FAKE_PI_TERMINAL_FLOOD".into(), "1".into())],
        ..Default::default()
    });
    let mut terminal = Terminal::start(&daemon, &daemon.home(), &[]);
    terminal.ready();
    let session = daemon.sessions()[0].clone();
    std::thread::sleep(Duration::from_millis(300)); // Deliberately do NOT drain the renderer.
    terminal.signal(libc::SIGTERM);
    let deadline = Instant::now() + Duration::from_secs(2);
    while settings(&terminal.slave).c_lflag & libc::ICANON == 0 {
        assert!(
            Instant::now() < deadline,
            "blocked renderer prevented raw-mode cleanup"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(terminal.exit().code(), Some(143));
    terminal.restored();
    assert_eq!(
        pi(&daemon.sessions()[0])["processId"],
        pi(&session)["processId"]
    );
}

#[test]
fn suspend_resume_reattaches_the_same_agent_and_detach_does_not_feed_the_outer_shell() {
    let daemon = support::Axod::with(support::Options {
        env: vec![("AXO_FAKE_PI_TERMINAL_ECHO".into(), "1".into())],
        ..Default::default()
    });
    let mut terminal = Terminal::start(&daemon, &daemon.home(), &[]);
    terminal.ready();
    let session = daemon.sessions()[0].clone();
    terminal.signal(libc::SIGTSTP);
    terminal.wait("restore before job suspension", |s| {
        settings(&s.slave).c_lflag & libc::ICANON != 0
    });
    terminal.restored();
    terminal.signal(libc::SIGCONT);
    terminal.ready();
    terminal.send(b"after-resume");
    terminal.sees(b"after-resume");
    terminal.send(b"\x1ddprintf should-not-reach-the-shell\n");
    assert!(terminal.exit().success());
    terminal.restored();
    terminal.no_typeahead();
    assert_eq!(
        pi(&daemon.sessions()[0])["processId"],
        pi(&session)["processId"]
    );
}

#[test]
fn unavailable_daemon_and_nested_default_fail_without_creating_sessions() {
    let mut daemon = support::Axod::start();
    let mut nested = Terminal::with_env(
        &daemon,
        &daemon.home(),
        &[],
        &[("AXO_SESSION_ID", "00000000-0000-4000-8000-000000000001")],
    );
    assert_eq!(nested.exit().code(), Some(2));
    nested.restored();
    assert!(daemon.sessions().is_empty());
    daemon.stop();
    let mut missing = Terminal::start(&daemon, &daemon.home(), &[]);
    assert_eq!(missing.exit().code(), Some(3));
    missing.restored();
    assert!(String::from_utf8_lossy(&missing.bytes).contains("complete daemon setup"));
    daemon.restart();
    assert!(daemon.sessions().is_empty());
}

#[test]
fn an_older_daemon_contract_cannot_create_an_unattachable_session() {
    use std::io::{BufRead, BufReader};
    let mut daemon = support::Axod::start();
    daemon.stop();
    let socket = daemon.socket();
    if socket.exists() {
        std::fs::remove_file(&socket).unwrap();
    }
    let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream);
        let mut request = String::new();
        if reader.read_line(&mut request).unwrap() == 0 {
            return false;
        } // Signed CLI rejects the fake identity even earlier.
        let request: Value = serde_json::from_str(&request).unwrap();
        assert_eq!(request["method"], "axo.protocol.negotiate");
        writeln!(reader.get_mut(),"{}",serde_json::json!({"jsonrpc":"2.0","id":request["id"],"result":{"protocolVersion":2,"methods":["axo.session.create"]}})).unwrap();
        let mut mutation = String::new();
        assert_eq!(
            reader.read_line(&mut mutation).unwrap(),
            0,
            "no create request may follow an old contract"
        );
        true
    });
    let mut terminal = Terminal::start(&daemon, &daemon.home(), &[]);
    assert_eq!(terminal.exit().code(), Some(3));
    terminal.restored();
    if server.join().unwrap() {
        assert!(String::from_utf8_lossy(&terminal.bytes).contains("No Session was created"));
    }
    std::fs::remove_file(socket).unwrap();
    daemon.restart();
    assert!(daemon.sessions().is_empty());
}

#[test]
fn declined_and_cancelled_attachment_requests_never_grant_control() {
    let hub = support::hub::FakeHub::start();
    let daemon = support::Axod::with(support::Options {
        relay_url: Some(hub.url()),
        ..Default::default()
    });
    daemon.ok(
        "axo.relay.link",
        serde_json::json!({"code":support::hub::CODE}),
    );
    hub.wait_until_connected();
    let registration = hub.wait_for_request("axo.host.register");
    let target = serde_json::json!({"hostId":registration["params"]["hostId"],"hostGeneration":registration["params"]["hostGeneration"]});
    let session = daemon.new_session();
    let id = session["id"].as_str().unwrap();
    let mut declined = Terminal::start(&daemon, &daemon.home(), &["attach", id]);
    let pending = || {
        daemon.ok("axo.elicitation.list", serde_json::json!({}))["elicitations"]
            .as_array()
            .unwrap()
            .clone()
    };
    let question = daemon.wait_for("terminal permission question", || {
        pending().first().cloned()
    });
    hub.ok(
        "axo.elicitation.resolve",
        serde_json::json!({"target":target,"elicitationId":question["id"],"action":"decline"}),
    );
    assert_eq!(declined.exit().code(), Some(4));
    declined.restored();
    let mut cancelled = Terminal::start(&daemon, &daemon.home(), &["attach", id]);
    daemon.wait_for("a new permission question", || pending().first().cloned());
    cancelled.signal(libc::SIGINT);
    assert_eq!(cancelled.exit().code(), Some(130));
    cancelled.restored();
    daemon.wait_for("disconnected question withdrawn", || {
        pending().is_empty().then_some(())
    });
    assert_eq!(
        pi(&daemon.sessions()[0])["processId"],
        pi(&session)["processId"]
    );
}
