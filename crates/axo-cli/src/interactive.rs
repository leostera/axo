//! External terminals render an existing daemon-owned PTY; this client owns no agent process.
use super::Failure;
use axo_client::{Client, LocalCatalog};
use axo_protocol::{Availability, PaneRole, SessionId, SessionRecord, ShellId, ShellRecord, rpc};
use axo_pty::{attach, process::WindowSize};
use clap::ArgMatches;
use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::{self, IsTerminal};
use std::os::fd::{AsFd, AsRawFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::Duration;
use tokio::io::unix::AsyncFd;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::{mpsc, watch};

const QUEUE_LIMIT: usize = 64 * 1024;
const INPUT_STALL_TIMEOUT: Duration = Duration::from_secs(5);
const ENTER: &[u8] = b"\x1b[?1049h\x1b[H";
const LEAVE: &[u8] =
    b"\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[<u\x1b[0m\x1b[?25h\x1b[?1049l";

pub(super) async fn run(matches: &ArgMatches, path: &Path) -> Result<(), Failure> {
    if matches.get_flag("json") || !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(Failure::input(
            "interactive axo needs a terminal on stdin/stdout and no --json; use axo session create for scripts",
        ));
    }
    let requested = matches
        .subcommand_matches("attach")
        .and_then(|m| m.get_one::<String>("session"))
        .map(|value| super::sid(value))
        .transpose()?
        .map(|value| SessionId::parse(&value).expect("sid validated"));
    if requested.is_none() && std::env::var_os("AXO_SESSION_ID").is_some() {
        return Err(Failure::input(
            "already inside an Axo Session; use an external terminal for bare axo, or explicitly attach to your own Session",
        ));
    }
    let terminal = Terminal::open()?;
    let report = terminal.file.try_clone()?;
    let result = start(matches, path, requested, terminal).await;
    result.map_err(|mut error| {
        let message = format!("\r\naxo: {}\r\n", super::safe_diagnostic(&error.message));
        // Never fall back to inherited blocking stderr when a renderer has stopped reading.
        let _ = write(report.as_raw_fd(), message.as_bytes());
        error.message.clear();
        error
    })
}

async fn start(
    matches: &ArgMatches,
    path: &Path,
    requested: Option<SessionId>,
    terminal: Terminal,
) -> Result<(), Failure> {
    if let Some(id) = requested {
        terminal.notice(&format!(
            "Waiting for permission to attach to Session {id}; answer on an Axo device.\r\n"
        ));
    }
    let timeout = Duration::from_millis(
        matches
            .get_one::<u64>("timeout-ms")
            .copied()
            .unwrap_or(if requested.is_some() { 300_000 } else { 60_000 }),
    );
    let mut interrupt = signal(SignalKind::interrupt())?;
    let prepared = tokio::select! {
        result = tokio::time::timeout(timeout, prepare(path, requested)) => result
            .map_err(|_| Failure::transport("Session startup timed out; creation may have run. Check axo session list before retrying"))??,
        _ = interrupt.recv() => return Err(Failure { code: 130, message: "startup interrupted; creation may have run. Check axo session list before retrying".into() }),
    };
    let id = prepared.id;
    terminal.notice(&format!(
        "Axo Session {id}\r\nDetach: Ctrl-] then d. Reattach: axo attach {id}\r\n"
    ));
    let result = tokio::select! {
        result = attach_and_run(path, prepared, terminal) => result,
        _ = interrupt.recv() => Err(Failure { code: 130, message: "terminal detached".into() }),
    };
    result.map_err(|mut error| {
        error.message.push_str(&format!(
            "\nSession {id} was not closed. Reattach: axo attach {id}"
        ));
        error
    })
}

async fn client(path: &Path) -> Result<Client, Failure> {
    let mut client = Client::connect_checked(path, |stream| {
        axo_ipc::peer::verify_axod_listener(stream.as_fd()).map_err(|_| {
            axo_client::Error::Transport("the local listener is not trusted axod".into())
        })
    })
    .await.map_err(|error| Failure::transport(format!("{error}; check axo daemon status or open Axo once to complete daemon setup. This command never starts or restarts axod")))?;
    client.negotiate().await?;
    Ok(client)
}

async fn prepare(path: &Path, requested: Option<SessionId>) -> Result<SessionRecord, Failure> {
    let mut client = client(path).await?;
    if !client.supports(rpc::method::TERMINAL_AUTHORIZE)
        || !client.supports(rpc::method::TERMINAL_CREATE)
    {
        return Err(Failure::transport(
            "this daemon does not support external terminal Sessions yet; update Axo through its normal safe workflow. No Session was created",
        ));
    }
    let record = match requested {
        Some(id) => {
            let record = LocalCatalog::load(&mut client)
                .await?
                .session(id)
                .cloned()
                .ok_or_else(|| Failure {
                    code: 4,
                    message: "that Session is not open; no Session was created".into(),
                })?;
            let accepted: rpc::WriteAccepted = client
                .call_typed(
                    rpc::method::TERMINAL_AUTHORIZE,
                    serde_json::json!({"sessionId":id}),
                )
                .await?;
            if !accepted.accepted {
                return Err(Failure::transport("terminal attachment was not approved"));
            }
            record
        }
        None => {
            let folder = std::fs::canonicalize(std::env::current_dir()?)?;
            client
                .create_terminal_session(rpc::SessionLocation::InFolder(folder).into())
                .await
                .map_err(|error| {
                    Failure::transport(format!(
                        "{error}; creation may have run. Check axo session list before retrying"
                    ))
                })?
        }
    };
    Ok(record)
}

async fn ready(path: &Path, mut record: SessionRecord) -> Result<SessionRecord, Failure> {
    let pane = agent_pane(&record)?;
    if pane.availability == Availability::Dormant {
        let mut client = client(path).await?;
        record = tokio::time::timeout(Duration::from_secs(15), client.wake_pi(record.id, pane.id))
            .await
            .map_err(|_| {
                Failure::transport(
                    "agent wake outcome is uncertain; inspect this Session before retrying",
                )
            })??;
    }
    let pane = agent_pane(&record)?;
    if pane.availability != Availability::Available || pane.process_id == 0 {
        return Err(Failure {
            code: 4,
            message: format!(
                "agent pane is unavailable; inspect Session {} rather than starting another",
                record.id
            ),
        });
    }
    Ok(record)
}

fn agent_pane(record: &SessionRecord) -> Result<&ShellRecord, Failure> {
    let mut panes = record
        .shells
        .iter()
        .filter(|shell| shell.role == PaneRole::Pi);
    let pane = panes
        .next()
        .ok_or_else(|| Failure::transport("Session has no agent pane"))?;
    if panes.next().is_some() {
        return Err(Failure::transport("Session has ambiguous agent panes"));
    }
    Ok(pane)
}

async fn resize(
    path: &Path,
    session: SessionId,
    shell: ShellId,
    size: WindowSize,
) -> Result<(), Failure> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut c = client(path).await?;
        let reply: rpc::ResizeAccepted = c.call_typed(rpc::method::TERMINAL_RESIZE,
            serde_json::json!({"sessionId":session,"shellId":shell,"rows":size.rows(),"columns":size.columns()})).await?;
        if !reply.accepted || reply.rows != u32::from(size.rows()) || reply.columns != u32::from(size.columns()) {
            return Err(Failure::transport("daemon did not acknowledge the requested terminal grid"));
        }
        Ok(())
    }).await.map_err(|_| Failure::transport("terminal resize outcome is uncertain; no automatic retry"))?
}

async fn attach_and_run(
    path: &Path,
    record: SessionRecord,
    mut terminal: Terminal,
) -> Result<(), Failure> {
    let record = ready(path, record).await?;
    loop {
        match attach_once(path, &record, terminal).await? {
            End::Resume => {
                terminal = Terminal::open()?;
            }
            End::Detached => return Ok(()),
            End::Signal(number) => {
                return Err(Failure {
                    code: (128 + number) as u8,
                    message: "terminal detached; Session keeps running".into(),
                });
            }
            End::StreamEnded => {
                let pane = agent_pane(&record)?;
                let mut c = client(path).await?;
                let catalog = LocalCatalog::load(&mut c).await?;
                if catalog
                    .session(record.id)
                    .and_then(|s| s.shells.iter().find(|s| s.id == pane.id))
                    .is_some_and(|shell| shell.availability != Availability::Available)
                {
                    return Ok(());
                }
                return Err(Failure::transport(
                    "terminal output disconnected while the Session may still be running; reconnect explicitly",
                ));
            }
        }
    }
}

async fn attach_once(
    path: &Path,
    record: &SessionRecord,
    terminal: Terminal,
) -> Result<End, Failure> {
    let pane = agent_pane(record)?;
    let size = terminal.size()?;
    let mut prepared = None;
    for _ in 0..3 {
        resize(path, record.id, pane.id, size).await?;
        let (socket, shell) = (pane.attach_socket_path.clone(), pane.id.get());
        let snapshot = tokio::task::spawn_blocking(move || {
            attach::open_snapshot_checked(&socket, shell, |stream| {
                axo_ipc::peer::verify_axod_listener(stream.as_fd())
            })
        })
        .await
        .map_err(|_| Failure::transport("terminal attachment worker ended"))?
        .map_err(|error| Failure::transport(format!("cannot attach terminal: {error}")))?;
        if snapshot.size() == size {
            prepared = Some(snapshot);
            break;
        }
    }
    let prepared = prepared.ok_or_else(|| {
        Failure::transport("another view kept resizing this pane; attachment held")
    })?;
    let master = prepared.attachment().pty.try_clone()?;
    // Query only: descriptor status belongs to the daemon's shared open file description.
    let flags = unsafe { libc::fcntl(master.as_raw_fd(), libc::F_GETFL) };
    if flags < 0
        || flags & libc::O_NONBLOCK == 0
        || unsafe { libc::isatty(master.as_raw_fd()) } != 1
    {
        return Err(Failure::transport(
            "daemon supplied a blocking or invalid PTY; update/restart the daemon through its normal approved workflow",
        ));
    }
    let control = prepared.attachment().control.try_clone()?;
    control.set_nonblocking(true)?; // This client's socket endpoint, never the shared PTY.
    let (tx, mut sizes) = watch::channel(size);
    let (failed, mut errors) = mpsc::channel(1);
    let (socket, session, shell) = (path.to_path_buf(), record.id, pane.id);
    let worker = tokio::spawn(async move {
        while sizes.changed().await.is_ok() {
            let size = *sizes.borrow_and_update();
            if let Err(error) = resize(&socket, session, shell, size).await {
                let _ = failed.send(error).await;
                return;
            }
        }
    });
    let result = bridge(
        terminal,
        master,
        control,
        prepared.replay(),
        tx,
        &mut errors,
    )
    .await;
    worker.abort(); // Geometry only; no agent lifecycle operation or input replay.
    result
}

enum End {
    Detached,
    StreamEnded,
    Resume,
    Signal(i32),
}

async fn bridge(
    mut terminal: Terminal,
    master: std::os::fd::OwnedFd,
    control: std::os::unix::net::UnixStream,
    replay: &[u8],
    sizes: watch::Sender<WindowSize>,
    errors: &mut mpsc::Receiver<Failure>,
) -> Result<End, Failure> {
    let mut winch = signal(SignalKind::window_change())?;
    let mut hup = signal(SignalKind::hangup())?;
    let mut term = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut suspend = signal(SignalKind::from_raw(libc::SIGTSTP))?;
    // SAFETY: each registration takes an owned descriptor with a stable AsRawFd;
    // none is closed/replaced until that AsyncFd drops. All three are nonblocking.
    let tty = unsafe { AsyncFd::register(terminal.file.try_clone()?) }.map_err(io::Error::from)?;
    let master = unsafe { AsyncFd::register(master) }.map_err(io::Error::from)?;
    let control = unsafe { AsyncFd::register(control) }.map_err(io::Error::from)?;
    let mut input = VecDeque::with_capacity(QUEUE_LIMIT);
    let mut output: VecDeque<u8> = ENTER.iter().copied().collect();
    let mut replay_at = 0;
    let mut stream_ended = false;
    let mut detaching = false;
    let mut detach_deadline = tokio::time::Instant::now();
    let mut input_deadline = tokio::time::Instant::now();
    let mut escape = Escape::default();
    let mut scratch = [0_u8; 4096];
    terminal.enter()?;
    loop {
        terminal.pending_input = input.len() + usize::from(escape.pending);
        if detaching && input.is_empty() {
            return Ok(End::Detached);
        }
        if stream_ended && output.is_empty() && replay_at == replay.len() {
            return Ok(End::StreamEnded);
        }
        if replay_at < replay.len() && output.len() < QUEUE_LIMIT {
            let end = (replay_at + QUEUE_LIMIT - output.len()).min(replay.len());
            output.extend(&replay[replay_at..end]);
            replay_at = end;
        }
        tokio::select! {
            _ = tokio::time::sleep_until(input_deadline), if !input.is_empty() && !detaching => {
                return Err(Failure::transport("agent input made no progress for five seconds; detached without replaying unsent input"));
            },
            _ = tokio::time::sleep_until(detach_deadline), if detaching => {
                terminal.notice(&format!("\r\nDetached with {} unsent input bytes; not replayed.\r\n", input.len()));
                return Ok(End::Detached);
            },
            _ = hup.recv() => return Ok(End::Signal(libc::SIGHUP)),
            _ = term.recv() => return Ok(End::Signal(libc::SIGTERM)),
            _ = interrupt.recv() => return Ok(End::Signal(libc::SIGINT)),
            _ = suspend.recv() => {
                terminal.restore();
                // Stop this CLI alone, after restoring its terminal. Resume continues here.
                unsafe { libc::raise(libc::SIGSTOP); }
                return Ok(End::Resume); // A fresh checked snapshot redraws after explicit fg/resume.
            },
            _ = winch.recv() => { sizes.send_replace(terminal.size()?); },
            Some(error) = errors.recv() => return Err(error),
            ready = tty.readable(), if !detaching && input.len() + scratch.len() + 1 <= QUEUE_LIMIT => {
                let mut ready = ready?;
                match ready.try_io(|fd| read(fd.get_ref().as_raw_fd(), &mut scratch)) {
                    Ok(Ok(0)) => return Ok(End::Detached),
                    Ok(Ok(count)) => {
                        if input.is_empty() { input_deadline = tokio::time::Instant::now() + INPUT_STALL_TIMEOUT; }
                        if escape.feed(&scratch[..count], &mut input) {
                            if escape.discarded_tail > 0 { terminal.notice("\r\nInput after the detach chord was discarded, not sent to the shell.\r\n"); }
                            detaching = true;
                            detach_deadline = tokio::time::Instant::now() + Duration::from_millis(250);
                        }
                    },
                    Ok(Err(error)) if error.raw_os_error() == Some(libc::EIO) => return Ok(End::Detached),
                    Ok(Err(error)) => return Err(error.into()), Err(_) => {},
                }
            },
            ready = master.writable(), if !input.is_empty() => {
                let mut ready = ready?;
                match ready.try_io(|fd| write(fd.get_ref().as_raw_fd(), input.as_slices().0)) {
                    Ok(Ok(count)) => { input.drain(..count); input_deadline = tokio::time::Instant::now() + INPUT_STALL_TIMEOUT; },
                    Ok(Err(error)) => return Err(error.into()), Err(_) => {},
                }
            },
            ready = control.readable(), if !stream_ended && replay_at == replay.len() && output.len() + scratch.len() <= QUEUE_LIMIT => {
                let mut ready = ready?;
                match ready.try_io(|fd| read(fd.get_ref().as_raw_fd(), &mut scratch)) {
                    Ok(Ok(0)) => { stream_ended = true; },
                    Ok(Ok(count)) => output.extend(&scratch[..count]),
                    Ok(Err(error)) => return Err(error.into()), Err(_) => {},
                }
            },
            ready = tty.writable(), if !output.is_empty() => {
                let mut ready = ready?;
                match ready.try_io(|fd| write(fd.get_ref().as_raw_fd(), output.as_slices().0)) {
                    Ok(Ok(count)) => { output.drain(..count); },
                    Ok(Err(error)) => return Err(error.into()), Err(_) => {},
                }
            },
        }
    }
}

fn read(fd: RawFd, bytes: &mut [u8]) -> io::Result<usize> {
    // SAFETY: this descriptor stays owned during the call; bytes is initialized writable memory.
    let count = unsafe { libc::read(fd, bytes.as_mut_ptr().cast(), bytes.len()) };
    if count < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(count as usize)
    }
}
fn write(fd: RawFd, bytes: &[u8]) -> io::Result<usize> {
    // SAFETY: this descriptor stays owned during the call; bytes is valid for its length.
    let count = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
    if count < 0 {
        Err(io::Error::last_os_error())
    } else if count == 0 {
        Err(io::Error::new(
            io::ErrorKind::WriteZero,
            "terminal write made no progress",
        ))
    } else {
        Ok(count as usize)
    }
}

#[derive(Default)]
struct Escape {
    pending: bool,
    discarded_tail: usize,
}
impl Escape {
    fn feed(&mut self, bytes: &[u8], output: &mut VecDeque<u8>) -> bool {
        for (index, &byte) in bytes.iter().enumerate() {
            if self.pending {
                self.pending = false;
                if byte == b'd' {
                    self.discarded_tail = bytes.len() - index - 1;
                    return true;
                }
                output.push_back(0x1d);
                if byte != 0x1d {
                    output.push_back(byte);
                }
            } else if byte == 0x1d {
                self.pending = true;
            } else {
                output.push_back(byte);
            }
        }
        false
    }
}

struct Terminal {
    file: File,
    original: libc::termios,
    raw: bool,
    pending_input: usize,
}
impl Terminal {
    fn open() -> Result<Self, Failure> {
        let mut name = [0 as libc::c_char; 1024];
        // SAFETY: stdin is a terminal; ttyname_r writes at most name.len() bytes.
        let error = unsafe { libc::ttyname_r(libc::STDIN_FILENO, name.as_mut_ptr(), name.len()) };
        if error != 0 {
            return Err(io::Error::from_raw_os_error(error).into());
        }
        // SAFETY: successful ttyname_r produced a terminated path in name.
        let name = unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) };
        use std::os::unix::ffi::OsStrExt;
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(std::ffi::OsStr::from_bytes(name.to_bytes()))?;
        // SAFETY: zeroed stat storage is initialized by fstat before inspection.
        let same = |fd| -> io::Result<libc::dev_t> {
            let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
            if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(unsafe { stat.assume_init() }.st_rdev)
        };
        if same(file.as_raw_fd())? != same(libc::STDIN_FILENO)?
            || same(file.as_raw_fd())? != same(libc::STDOUT_FILENO)?
        {
            return Err(Failure::input(
                "stdin and stdout must use this controlling terminal",
            ));
        }
        // SAFETY: these calls inspect this process's controlling terminal and process group.
        if unsafe { libc::tcgetpgrp(file.as_raw_fd()) } != unsafe { libc::getpgrp() } {
            return Err(Failure::input(
                "interactive axo must be in the terminal's foreground",
            ));
        }
        let mut original = std::mem::MaybeUninit::<libc::termios>::uninit();
        // SAFETY: tcgetattr initializes exactly one termios on success.
        if unsafe { libc::tcgetattr(file.as_raw_fd(), original.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error().into());
        }
        Ok(Self {
            file,
            original: unsafe { original.assume_init() },
            raw: false,
            pending_input: 0,
        })
    }
    fn size(&self) -> io::Result<WindowSize> {
        let mut size = std::mem::MaybeUninit::<libc::winsize>::uninit();
        // SAFETY: ioctl initializes the correctly sized winsize buffer.
        if unsafe { libc::ioctl(self.file.as_raw_fd(), libc::TIOCGWINSZ, size.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let size = unsafe { size.assume_init() };
        WindowSize::new(size.ws_row.into(), size.ws_col.into()).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "terminal has no positive grid size",
            )
        })
    }
    fn notice(&self, text: &str) {
        let _ = write(self.file.as_raw_fd(), text.as_bytes());
    }
    fn enter(&mut self) -> io::Result<()> {
        let mut raw = self.original;
        // SAFETY: raw is initialized; TCSANOW preserves pending input instead of flushing it.
        unsafe {
            libc::cfmakeraw(&mut raw);
        }
        if unsafe { libc::tcsetattr(self.file.as_raw_fd(), libc::TCSANOW, &raw) } != 0 {
            return Err(io::Error::last_os_error());
        }
        self.raw = true;
        Ok(())
    }
    fn restore(&mut self) {
        if self.raw {
            let mut unread: libc::c_int = 0;
            // SAFETY: FIONREAD writes one initialized integer for this live terminal.
            unsafe {
                libc::ioctl(self.file.as_raw_fd(), libc::FIONREAD, &mut unread);
            }
            if self.pending_input > 0 || unread > 0 {
                self.notice(&format!("\r\nDiscarding {} unsent and {} unread input bytes; none replayed to the shell.\r\n", self.pending_input, unread.max(0)));
            }
            // Pending raw keys belong to this client, never the parent shell. TCIFLUSH
            // discards input only and does not wait for a stopped output renderer.
            // SAFETY: the descriptor and saved settings remain owned and initialized.
            unsafe {
                libc::tcflush(self.file.as_raw_fd(), libc::TCIFLUSH);
                libc::tcsetattr(self.file.as_raw_fd(), libc::TCSANOW, &self.original);
            }
            let _ = write(self.file.as_raw_fd(), LEAVE); // Best-effort display cleanup; never block on a stopped renderer.
            self.raw = false;
        }
    }
}
impl Drop for Terminal {
    fn drop(&mut self) {
        self.restore();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn detach_is_explicit_and_split_prefixes_preserve_other_bytes() {
        let mut escape = Escape::default();
        let mut bytes = VecDeque::new();
        assert!(!escape.feed(b"a\x03\xff\x1d", &mut bytes));
        assert!(!escape.feed(b"x\x1d\x1dz", &mut bytes));
        assert_eq!(
            bytes.iter().copied().collect::<Vec<_>>(),
            b"a\x03\xff\x1dx\x1dz"
        );
        assert!(escape.feed(b"\x1dd", &mut bytes));
    }
}
