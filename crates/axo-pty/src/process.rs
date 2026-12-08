//! Launching programs on a pseudo-terminal, resizing them, writing their input, and stopping
//! them.
//!
//! Invariants:
//! - A spawned child is a session leader whose controlling terminal is its PTY, with the PTY on
//!   stdin/stdout/stderr. Its process group therefore receives job-control signals.
//! - Every descriptor Axod creates is close-on-exec; a child inherits only its PTY and the
//!   descriptors listed in `SpawnOptions::inherit`.
//! - Output is drained from the moment of spawn by the process's `TerminalOutput` pump.

#[cfg(target_os = "linux")]
pub(crate) use crate::linux::open_pty;
#[cfg(target_vendor = "apple")]
use std::ffi::CStr;
use std::io;
#[cfg(target_vendor = "apple")]
use std::os::fd::FromRawFd;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};

use crate::exit::WatchedChild;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crate::output::TerminalOutput;

/// A terminal size in character cells. Both dimensions are at least one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowSize {
    rows: u16,
    columns: u16,
}

impl WindowSize {
    /// The size a PTY starts with until a client reports its own.
    pub const DEFAULT: WindowSize = WindowSize {
        rows: 24,
        columns: 80,
    };

    /// Parses client-supplied dimensions; `None` if either is zero or exceeds `u16::MAX`.
    pub fn new(rows: u32, columns: u32) -> Option<WindowSize> {
        let rows = u16::try_from(rows).ok().filter(|rows| *rows > 0)?;
        let columns = u16::try_from(columns).ok().filter(|columns| *columns > 0)?;
        Some(WindowSize { rows, columns })
    }

    pub fn rows(self) -> u16 {
        self.rows
    }

    pub fn columns(self) -> u16 {
        self.columns
    }

    pub(crate) fn to_winsize(self) -> libc::winsize {
        libc::winsize {
            ws_row: self.rows,
            ws_col: self.columns,
            ws_xpixel: 0,
            ws_ypixel: 0,
        }
    }
}

/// A running child on its own PTY.
#[derive(Debug)]
pub struct PtyProcess {
    pub child: WatchedChild,
    /// Shared with attached clients for input, resizing and termios queries; only the output
    /// pump reads it.
    pub master: OwnedFd,
    /// The slave device path, e.g. `/dev/ttys004`.
    pub device: String,
    pub output: Arc<TerminalOutput>,
}

/// Starts `command` on a new PTY of `size`. `inherit` lists descriptors the child keeps across
/// exec (they stay close-on-exec in this process, so concurrent launches never leak them).
/// The highest descriptor the child must look at: the highest this process has open now, as the
/// kernel lists them, plus room for a few opened before the fork. Descriptors opened meanwhile
/// take the lowest free numbers, so the child marks the whole range up to it. Looping up to the
/// open-files limit instead took over a second where that limit is high.
#[cfg(target_vendor = "apple")]
fn highest_open_descriptor() -> RawFd {
    const ROOM: RawFd = 64;
    let size = std::mem::size_of::<libc::proc_fdinfo>();
    let mut listed: Vec<libc::proc_fdinfo> = Vec::new();
    for _ in 0..4 {
        // SAFETY: a null buffer asks for the size the list needs.
        let needed = unsafe {
            libc::proc_pidinfo(
                libc::getpid(),
                libc::PROC_PIDLISTFDS,
                0,
                std::ptr::null_mut(),
                0,
            )
        };
        if needed <= 0 {
            break;
        }
        let capacity = needed as usize / size + 16;
        listed = Vec::with_capacity(capacity);
        // SAFETY: the buffer holds `capacity` entries; the call fills at most that many bytes.
        let filled = unsafe {
            libc::proc_pidinfo(
                libc::getpid(),
                libc::PROC_PIDLISTFDS,
                0,
                listed.as_mut_ptr().cast(),
                (capacity * size) as libc::c_int,
            )
        };
        if filled > 0 && (filled as usize) < capacity * size {
            // SAFETY: the kernel initialized `filled` bytes of whole entries.
            unsafe { listed.set_len(filled as usize / size) };
            break;
        }
    }
    match listed.iter().map(|info| info.proc_fd).max() {
        Some(highest) => highest + ROOM,
        // The list is unavailable: look as far as the usual open-files limit.
        None => 1024,
    }
}

pub fn spawn(mut command: Command, size: WindowSize, inherit: &[RawFd]) -> io::Result<PtyProcess> {
    let OpenedPty {
        master,
        slave,
        device,
    } = open_pty(size)?;
    let slave_fd = slave.as_raw_fd();
    let inherit = inherit.to_vec();
    #[cfg(target_vendor = "apple")]
    let highest = highest_open_descriptor();
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // SAFETY: the closure runs in the forked child before exec and only makes async-signal-safe
    // calls: it creates a session, makes the PTY its controlling terminal and foreground group,
    // connects the standard streams, closes every other descriptor at exec, and clears
    // close-on-exec on the inherited ones.
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() == -1
                || libc::ioctl(slave_fd, libc::TIOCSCTTY as libc::c_ulong, 0) == -1
                || libc::tcsetpgrp(slave_fd, libc::getpgrp()) == -1
            {
                return Err(io::Error::last_os_error());
            }
            for target in [libc::STDIN_FILENO, libc::STDOUT_FILENO, libc::STDERR_FILENO] {
                if libc::dup2(slave_fd, target) == -1 {
                    return Err(io::Error::last_os_error());
                }
            }
            libc::close(slave_fd);
            // macOS has no atomic SOCK_CLOEXEC: a socket another thread is opening as this fork
            // happens is not close-on-exec yet. Inherited, it would keep that socket alive in the
            // shell, such as axod's listener after axod stopped. So nothing passes but `inherit`.
            #[cfg(target_os = "linux")]
            crate::linux::cloexec_descriptors()?;
            #[cfg(target_vendor = "apple")]
            for descriptor in 3..=highest {
                if !inherit.contains(&descriptor) {
                    libc::fcntl(descriptor, libc::F_SETFD, libc::FD_CLOEXEC);
                }
            }
            for descriptor in &inherit {
                if libc::fcntl(*descriptor, libc::F_SETFD, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let mut child = WatchedChild::new(command.spawn()?)?;
    drop(slave);
    match TerminalOutput::start(&master) {
        Ok(output) => Ok(PtyProcess {
            child,
            master,
            device,
            output,
        }),
        Err(error) => {
            // It never started serving. Its exit is watched on the caller's runtime, which
            // `WatchedChild::new` just found, so it is stopped and reaped there.
            if let Ok(runtime) = crate::runtime::handle() {
                runtime.spawn(async move { stop_async(&mut child, SHELL_STOP_GRACE).await });
            }
            Err(error)
        }
    }
}

/// A freshly opened PTY pair and the slave's device path.
pub(crate) struct OpenedPty {
    pub(crate) master: OwnedFd,
    pub(crate) slave: OwnedFd,
    pub(crate) device: String,
}

/// Opens a PTY pair of `size`, both ends close-on-exec.
///
/// Step by step rather than through libc's `openpty` and `ttyname_r`: those look the slave up by
/// device number, and under many concurrent PTY launches the lookup intermittently failed
/// (`ERANGE` from `ttyname_r`, a negative errno from `openpty`), failing the shell or Pi launch.
/// The master reports its slave's name directly (`TIOCPTYGNAME`), so nothing is looked up.
#[cfg(target_vendor = "apple")]
pub(crate) fn open_pty(size: WindowSize) -> io::Result<OpenedPty> {
    let master = open_master()?;
    set_cloexec(master.as_raw_fd())?;
    for (request, step) in [
        (libc::TIOCPTYGRANT, "TIOCPTYGRANT"),
        (libc::TIOCPTYUNLK, "TIOCPTYUNLK"),
    ] {
        // SAFETY: both requests take no argument and act on the open master.
        if unsafe { libc::ioctl(master.as_raw_fd(), request as libc::c_ulong) } == -1 {
            return Err(step_error(step));
        }
    }
    // TIOCPTYGNAME writes a NUL-terminated path of at most 128 bytes.
    let mut name = [0 as libc::c_char; 128];
    // SAFETY: name is writable storage of the size TIOCPTYGNAME requires.
    if unsafe {
        libc::ioctl(
            master.as_raw_fd(),
            libc::TIOCPTYGNAME as libc::c_ulong,
            name.as_mut_ptr(),
        )
    } == -1
    {
        return Err(step_error("TIOCPTYGNAME"));
    }
    let device_name = CStr::from_bytes_until_nul(name_bytes(&name))
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "PTY name is not terminated"))?;
    let device = device_name
        .to_str()
        .map(str::to_owned)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "PTY path is not UTF-8"))?;
    // SAFETY: device_name is a NUL-terminated path; open returns a new descriptor or -1.
    let slave_fd = unsafe {
        libc::open(
            device_name.as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
        )
    };
    if slave_fd == -1 {
        return Err(step_error("open slave"));
    }
    // SAFETY: open returned a new descriptor owned from here on.
    let slave = unsafe { OwnedFd::from_raw_fd(slave_fd) };
    let size = size.to_winsize();
    // SAFETY: size is initialized and the master descriptor is open.
    if unsafe {
        libc::ioctl(
            master.as_raw_fd(),
            libc::TIOCSWINSZ,
            &size as *const libc::winsize,
        )
    } == -1
    {
        return Err(step_error("TIOCSWINSZ"));
    }
    // Set the master's policy while we are still its only owner. The embedded kqueue writer
    // must be able to return WouldBlock, or surface teardown can join a thread stuck in write.
    // The child uses the separate slave description, whose blocking behavior stays unchanged.
    #[cfg(target_os = "macos")]
    prepare_master_for_embedding(&master)?;
    Ok(OpenedPty {
        master,
        slave,
        device,
    })
}

#[cfg(target_os = "macos")]
fn prepare_master_for_embedding(master: &OwnedFd) -> io::Result<()> {
    // SAFETY: the new master is owned here and has not been shared with a pump or client.
    let flags = unsafe { libc::fcntl(master.as_raw_fd(), libc::F_GETFL) };
    if flags == -1 {
        return Err(step_error("F_GETFL master"));
    }
    // SAFETY: only this newly-created master's status flags change; the slave is independent.
    if unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
        return Err(step_error("F_SETFL master"));
    }
    Ok(())
}

/// XNU's "redrive open" (`sys/errno.h`): the kernel lost a race allocating the PTY and gave up
/// after its own retries (`vn_open_auth`). Seen under many concurrent PTY launches.
#[cfg(any(test, target_vendor = "apple"))]
const EREDRIVEOPEN: i32 = -6;

/// How often to retry a lost allocation race, backing off 1 ms more each time (at most ~0.2 s).
#[cfg(any(test, target_vendor = "apple"))]
const MASTER_OPEN_ATTEMPTS: u64 = 20;

/// Opens a new PTY master, retrying only the kernel's allocation race.
#[cfg(target_vendor = "apple")]
fn open_master() -> io::Result<OwnedFd> {
    retrying_lost_allocation_races(
        || {
            // SAFETY: posix_openpt opens a new master and returns its descriptor or -1.
            let master_fd = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY) };
            if master_fd == -1 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: posix_openpt returned a new descriptor owned from here on.
            Ok(unsafe { OwnedFd::from_raw_fd(master_fd) })
        },
        thread::sleep,
    )
}

/// Calls `open` until it succeeds, fails with anything but `EREDRIVEOPEN`, or has been tried
/// `MASTER_OPEN_ATTEMPTS` times, pausing 1 ms longer before each retry.
#[cfg(any(test, target_vendor = "apple"))]
fn retrying_lost_allocation_races<T>(
    mut open: impl FnMut() -> io::Result<T>,
    mut pause: impl FnMut(Duration),
) -> io::Result<T> {
    let mut attempt = 1;
    loop {
        let error = match open() {
            Ok(opened) => return Ok(opened),
            Err(error) => error,
        };
        if error.raw_os_error() != Some(EREDRIVEOPEN) || attempt == MASTER_OPEN_ATTEMPTS {
            return Err(with_step("posix_openpt", error));
        }
        log::warn!("event=pty.open_retry reason=eredriveopen attempt={attempt}");
        pause(Duration::from_millis(attempt));
        attempt += 1;
    }
}

/// The C name buffer as bytes.
#[cfg(target_vendor = "apple")]
fn name_bytes(name: &[libc::c_char; 128]) -> &[u8] {
    // SAFETY: c_char and u8 have the same size and alignment; the slice covers the same memory.
    unsafe { std::slice::from_raw_parts(name.as_ptr().cast::<u8>(), name.len()) }
}

/// The last OS error, naming the PTY step that failed.
#[cfg(target_vendor = "apple")]
fn step_error(step: &str) -> io::Error {
    with_step(step, io::Error::last_os_error())
}

/// `error` with the PTY step that failed, keeping its kind.
#[cfg(any(test, target_vendor = "apple"))]
fn with_step(step: &str, error: io::Error) -> io::Error {
    io::Error::new(error.kind(), format!("{step}: {error}"))
}

/// Applies `size` to the PTY and tells the child. The kernel signals the foreground group; the
/// direct SIGWINCH also reaches a shell that moved itself to another group.
pub fn resize(master: &OwnedFd, child: &WatchedChild, size: WindowSize) -> io::Result<()> {
    let size = size.to_winsize();
    // SAFETY: size is initialized and the master descriptor is open.
    if unsafe {
        libc::ioctl(
            master.as_raw_fd(),
            libc::TIOCSWINSZ,
            &size as *const libc::winsize,
        )
    } == -1
    {
        return Err(io::Error::last_os_error());
    }
    signal(child, libc::SIGWINCH);
    Ok(())
}

/// The PTY's current size.
pub fn window_size(master: &OwnedFd) -> io::Result<WindowSize> {
    let mut size = libc::winsize {
        ws_row: 0,
        ws_col: 0,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: size is writable and the master descriptor is open.
    if unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCGWINSZ, &mut size) } == -1 {
        return Err(io::Error::last_os_error());
    }
    WindowSize::new(size.ws_row.into(), size.ws_col.into())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "PTY has no valid grid size"))
}

/// Resizes only when the size differs, so an unchanged layout never interrupts the program
/// with a SIGWINCH. Returns whether it resized.
pub fn resize_if_changed(
    master: &OwnedFd,
    child: &WatchedChild,
    size: WindowSize,
) -> io::Result<bool> {
    if window_size(master)? == size {
        return Ok(false);
    }
    resize(master, child, size)?;
    Ok(true)
}

pub fn set_cloexec(descriptor: RawFd) -> io::Result<()> {
    // SAFETY: fcntl reads descriptor flags from an open descriptor.
    let flags = unsafe { libc::fcntl(descriptor, libc::F_GETFD) };
    if flags == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fcntl updates only the close-on-exec flag on this open descriptor.
    if unsafe { libc::fcntl(descriptor, libc::F_SETFD, flags | libc::FD_CLOEXEC) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Stops a child (RFD0041): SIGHUP and SIGTERM, then SIGKILL once `grace` is up, each exit heard
/// from the child's watch. Reaps the child. Stopping many at once takes the longest grace among
/// them, not the sum, when each has its own task.
///
/// SIGHUP is what a closing terminal sends: interactive shells ignore SIGTERM but exit on SIGHUP
/// and forward it to their jobs. SIGTERM covers non-shell agents. Survivors get SIGKILL.
pub async fn stop_async(child: &mut WatchedChild, grace: Duration) {
    match child.try_wait() {
        Ok(Some(_)) => return,
        Ok(None) => {}
        Err(error) => {
            log::error!(
                "event=session.shell_stop_unconfirmed pid={} phase=before_signal error_kind={:?}",
                child.id(),
                error.kind()
            );
            return;
        }
    }
    log::info!("event=session.shell_stop_started pid={}", child.id());
    signal(child, libc::SIGHUP);
    signal(child, libc::SIGTERM);
    let exit = std::sync::Arc::clone(child.exit());
    if tokio::time::timeout(grace, exit.exited()).await.is_err() {
        signal(child, libc::SIGKILL);
        if tokio::time::timeout(KILL_WAIT, exit.exited())
            .await
            .is_err()
        {
            log::error!("event=session.shell_stop_timed_out pid={}", child.id());
            return;
        }
    }
    match child.try_wait() {
        Ok(_) => log::info!("event=session.shell_stopped pid={}", child.id()),
        Err(error) => log::error!(
            "event=session.shell_stop_unconfirmed pid={} phase=reap error_kind={:?}",
            child.id(),
            error.kind()
        ),
    }
}

/// Irreversibly retires an owned Linux terminal after its child has exited.
///
/// Slave hangup alone need not end a blocked master write on Linux, and a partial write
/// followed by a retry can block again. N_NULL switches the master to the kernel's error-handling
/// line discipline: the switch wakes existing I/O, then subsequent reads/writes are refused.
/// This does not change shared file-status flags; surviving attachment copies are retired too.
///
/// The owner must stop its output pump before calling this, off the async/UI thread. This is
/// terminal destruction, never an attachment detach, a live-write timeout, or a way to stop a
/// child. Reject an unconfirmed exit rather than changing a running program's terminal.
#[cfg(target_os = "linux")]
pub fn retire_exited_terminal(master: &OwnedFd, child: &mut WatchedChild) -> io::Result<()> {
    if child.try_wait()?.is_none() {
        return Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "cannot retire a terminal before its child has exited",
        ));
    }
    // Linux UAPI linux/tty.h: N_NULL, the built-in fallback/error-handling line discipline.
    let discipline: libc::c_int = 27;
    // SAFETY: master remains owned and open; TIOCSETD reads one initialized c_int.
    if unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSETD, &discipline) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// How long a stopped shell gets to exit after SIGHUP/SIGTERM before SIGKILL.
pub const SHELL_STOP_GRACE: Duration = Duration::from_millis(500);

/// How long to wait for the kernel to reap after SIGKILL before reporting a stuck process.
pub const KILL_WAIT: Duration = Duration::from_secs(2);

/// Signals the child's process group (its foreground jobs) and the child itself (a shell that
/// moved to another group for job control).
pub fn signal(child: &WatchedChild, signal: libc::c_int) {
    let process_id = child.id() as libc::pid_t;
    // SAFETY: the pid comes from a child this manager spawned and has not yet reaped.
    unsafe {
        libc::kill(-process_id, signal);
        libc::kill(process_id, signal);
    }
}

/// Writes input without changing the descriptor's shared flags. `timeout` bounds a readiness
/// wait on an already-nonblocking descriptor, not an active blocking libc write. New Unix
/// masters establish that policy before sharing; exited Linux panes are still retired.
pub fn write_all(fd: RawFd, mut bytes: &[u8], timeout: Duration) -> io::Result<()> {
    while !bytes.is_empty() {
        // SAFETY: bytes points to initialized memory and fd remains open for this call.
        let written = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if written == -1 {
            let error = io::Error::last_os_error();
            match error.kind() {
                io::ErrorKind::Interrupted => continue,
                // Unix masters start nonblocking; never change flags after the owner shares them.
                io::ErrorKind::WouldBlock => {
                    #[cfg(target_os = "linux")]
                    {
                        // A line-discipline switch wakes a blocking write with EAGAIN too.
                        // That is not nonblocking backpressure: do not wait on a terminal
                        // being retired, whose new discipline may never report POLLOUT.
                        // SAFETY: fd stays open; F_GETFL only queries shared status flags.
                        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
                        if flags == -1 {
                            return Err(io::Error::last_os_error());
                        }
                        if flags & libc::O_NONBLOCK == 0 {
                            return Err(error);
                        }
                    }
                    wait_writable(fd, timeout)?;
                    continue;
                }
                _ => return Err(error),
            }
        }
        if written == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "terminal input write returned zero",
            ));
        }
        bytes = &bytes[written as usize..];
    }
    Ok(())
}

fn wait_writable(fd: RawFd, timeout: Duration) -> io::Result<()> {
    let mut descriptor = libc::pollfd {
        fd,
        events: libc::POLLOUT,
        revents: 0,
    };
    let timeout_millis = timeout.as_millis().clamp(1, libc::c_int::MAX as u128) as libc::c_int;
    // SAFETY: descriptor points to one initialized pollfd for a live descriptor.
    match unsafe { libc::poll(&mut descriptor, 1, timeout_millis) } {
        -1 => Err(io::Error::last_os_error()),
        0 => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "terminal is not accepting input",
        )),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn block<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn stop(child: &mut WatchedChild, grace: Duration) {
        block(stop_async(child, grace));
    }

    #[cfg(target_os = "linux")]
    fn descriptor_flags(master: &OwnedFd) -> (libc::c_int, libc::c_int) {
        // SAFETY: both calls only query a descriptor owned by the caller.
        let status = unsafe { libc::fcntl(master.as_raw_fd(), libc::F_GETFL) };
        let descriptor = unsafe { libc::fcntl(master.as_raw_fd(), libc::F_GETFD) };
        assert!(status >= 0 && descriptor >= 0);
        (status, descriptor)
    }

    #[test]
    fn master_is_nonblocking_before_it_is_shared() {
        let pty = open_pty(WindowSize::DEFAULT).unwrap();
        // SAFETY: these calls query descriptors owned by this private PTY fixture.
        let master_flags = unsafe { libc::fcntl(pty.master.as_raw_fd(), libc::F_GETFL) };
        let slave_flags = unsafe { libc::fcntl(pty.slave.as_raw_fd(), libc::F_GETFL) };
        let close_flags = unsafe { libc::fcntl(pty.master.as_raw_fd(), libc::F_GETFD) };
        assert!(master_flags >= 0 && slave_flags >= 0 && close_flags >= 0);
        assert_ne!(
            master_flags & libc::O_NONBLOCK,
            0,
            "kqueue writes must never enter a blocking syscall"
        );
        assert_eq!(
            slave_flags & libc::O_NONBLOCK,
            0,
            "the child still gets blocking standard streams"
        );
        assert_ne!(close_flags & libc::FD_CLOEXEC, 0);
        let attached = pty.master.try_clone().unwrap();
        assert_eq!(
            unsafe { libc::fcntl(attached.as_raw_fd(), libc::F_GETFL) },
            master_flags
        );
    }

    /// Writes into a master no one reads until the terminal takes nothing more, and answers how
    /// much it took. A first `EAGAIN` only says the master's buffer is full: Linux then moves it
    /// into the line discipline asynchronously, which frees room again. Only rounds that take
    /// nothing after letting that settle, three in a row, show the whole input path saturated.
    fn saturate_unread_input(fd: RawFd) -> usize {
        const SETTLE: Duration = Duration::from_millis(50);
        let chunk = [b'x'; 16 * 1024];
        let deadline = Instant::now() + Duration::from_secs(5);
        let (mut written, mut settled_empty_rounds) = (0usize, 0);
        while settled_empty_rounds < 3 {
            assert!(
                written < 4 * 1024 * 1024 && Instant::now() < deadline,
                "the private input queue never filled ({written} bytes)"
            );
            let mut round = 0usize;
            loop {
                // SAFETY: writes from a live buffer to the fixture's own nonblocking master.
                let count = unsafe { libc::write(fd, chunk.as_ptr().cast(), chunk.len()) };
                if count < 0 {
                    let error = io::Error::last_os_error();
                    if error.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
                    break;
                }
                assert!(count > 0);
                round += count as usize;
                if written + round >= 4 * 1024 * 1024 {
                    break;
                }
            }
            written += round;
            settled_empty_rounds = if round == 0 {
                settled_empty_rounds + 1
            } else {
                0
            };
            std::thread::sleep(SETTLE);
        }
        written
    }

    #[test]
    fn full_terminal_input_reports_backpressure_without_blocking() {
        let pty = open_pty(WindowSize::DEFAULT).unwrap();
        let fd = pty.master.as_raw_fd();
        // Fail before any write on an old blocking master: a regression cannot strand libtest.
        let before = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        assert_ne!(before & libc::O_NONBLOCK, 0);
        let mut settings = std::mem::MaybeUninit::<libc::termios>::uninit();
        assert_eq!(
            unsafe { libc::tcgetattr(pty.slave.as_raw_fd(), settings.as_mut_ptr()) },
            0
        );
        let mut settings = unsafe { settings.assume_init() };
        unsafe { libc::cfmakeraw(&mut settings) };
        assert_eq!(
            unsafe { libc::tcsetattr(pty.slave.as_raw_fd(), libc::TCSANOW, &settings) },
            0
        );
        let written = saturate_unread_input(fd);
        assert!(written > 0);
        // XNU may add internal status bits after the first write. Compare the shared flags
        // immediately around write_all, not before the fixture filled its input queue.
        // SAFETY: fd remains owned by this private master throughout both queries.
        let full_flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        assert_ne!(full_flags & libc::O_NONBLOCK, 0);
        let started = Instant::now();
        let error = write_all(fd, b"late", Duration::from_millis(50)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() >= Duration::from_millis(50));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_GETFL) }, full_flags);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn already_nonblocking_input_keeps_its_readiness_timeout() {
        use std::os::fd::FromRawFd;
        let mut fds = [0; 2];
        // SAFETY: pipe2 initializes two fresh descriptors; no shared PTY flags are changed.
        assert_eq!(
            unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) },
            0
        );
        // SAFETY: pipe2 returned two fresh descriptors, each owned exactly once here.
        let (_reader, writer) =
            unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
        let before = descriptor_flags(&writer);
        // SAFETY: F_GETPIPE_SZ queries the capacity of our owned pipe.
        let capacity = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_GETPIPE_SZ) };
        assert!((1..=16 * 1024 * 1024).contains(&capacity));
        let started = Instant::now();
        let refused = write_all(
            writer.as_raw_fd(),
            &vec![b'x'; capacity as usize + 1],
            Duration::from_millis(100),
        )
        .unwrap_err();
        assert_eq!(refused.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() >= Duration::from_millis(100));
        assert_eq!(descriptor_flags(&writer), before);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn retiring_a_live_terminal_is_refused_without_changing_it() {
        let mut command = Command::new("/bin/sleep");
        command.arg("3600");
        let mut process = spawn(command, WindowSize::DEFAULT, &[]).unwrap();
        let before = descriptor_flags(&process.master);
        let refused = retire_exited_terminal(&process.master, &mut process.child).unwrap_err();
        assert_eq!(refused.kind(), io::ErrorKind::WouldBlock);
        write_all(
            process.master.as_raw_fd(),
            b"still live",
            Duration::from_secs(1),
        )
        .unwrap();
        assert_eq!(descriptor_flags(&process.master), before);
        stop(&mut process.child, SHELL_STOP_GRACE);
        process.output.stop();
        retire_exited_terminal(&process.master, &mut process.child).unwrap();
    }

    /// Cover both a stuck first syscall and partial-write retries, with an attachment still
    /// retaining its own master. A plain thread and channel deadline also bound a regression:
    /// unlike Tokio's blocking pool, libtest does not wait forever for that thread on teardown.
    #[cfg(target_os = "linux")]
    #[test]
    fn retiring_an_exited_terminal_ends_blocked_input_and_rejects_late_writes() {
        let mut command = Command::new("/bin/sleep");
        command.arg("3600");
        let mut process = spawn(command, WindowSize::DEFAULT, &[]).unwrap();
        let writer_master = process.master.try_clone().unwrap();
        let attachment = process.master.try_clone().unwrap();
        let before = descriptor_flags(&process.master);
        assert_ne!(before.0 & libc::O_NONBLOCK, 0);
        assert_ne!(before.1 & libc::FD_CLOEXEC, 0);
        assert_eq!(descriptor_flags(&writer_master), before);
        assert_eq!(descriptor_flags(&attachment), before);
        let (done, result) = std::sync::mpsc::channel();
        let writer = thread::spawn(move || {
            let paste = [b"x".repeat(99), b"\n".to_vec()].concat().repeat(480);
            let written = write_all(writer_master.as_raw_fd(), &paste, Duration::from_secs(1));
            done.send((written, descriptor_flags(&writer_master)))
                .unwrap();
        });
        assert!(matches!(
            result.recv_timeout(Duration::from_millis(300)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        stop(&mut process.child, SHELL_STOP_GRACE);
        process.output.stop();
        retire_exited_terminal(&process.master, &mut process.child).unwrap();
        let (written, writer_flags) = result
            .recv_timeout(Duration::from_secs(3))
            .expect("retirement must end the blocked writer");
        assert!(written.is_err());
        assert_eq!(writer_flags, before);
        writer.join().unwrap();
        assert!(write_all(attachment.as_raw_fd(), b"late", Duration::from_secs(1)).is_err());
        assert_eq!(descriptor_flags(&attachment), before);
        assert_eq!(descriptor_flags(&process.master), before);
        // Repeated retirement is harmless, but never restores an input-capable discipline.
        retire_exited_terminal(&process.master, &mut process.child).unwrap();
    }

    /// Stops every child at once, each in its own task, as axod stops a Session's panes.
    fn stop_together(children: Vec<(WatchedChild, Duration)>) -> Vec<WatchedChild> {
        block(async {
            let stopping: Vec<_> = children
                .into_iter()
                .map(|(mut child, grace)| {
                    crate::runtime::shared().unwrap().spawn(async move {
                        stop_async(&mut child, grace).await;
                        child
                    })
                })
                .collect();
            let mut stopped = Vec::new();
            for task in stopping {
                stopped.push(task.await.unwrap());
            }
            stopped
        })
    }

    /// A descriptor that is not close-on-exec, as a socket another thread is still opening is on
    /// macOS, does not reach the shell; one it is asked to inherit does.
    #[test]
    fn a_shell_gets_only_the_descriptors_it_is_meant_to_inherit() {
        let directory = std::env::temp_dir().join(format!("axo-fds-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let report = directory.join("report");
        // Above the descriptors sh uses itself (it keeps a redirected stdout on 10), so the
        // report says what the child inherited, not what sh opened.
        let open_without_cloexec = || {
            // SAFETY: dup of stdin's descriptor; F_DUPFD's duplicate is not close-on-exec.
            let fd = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_DUPFD, 100) };
            assert!(fd >= 100);
            fd
        };
        let stray = open_without_cloexec();
        let meant = open_without_cloexec();
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg(format!(
            "for fd in {stray} {meant}; do if [ -e /dev/fd/$fd ]; then echo \"$fd open\"; else echo \"$fd closed\"; fi; done > {}; exec /bin/sleep 30",
            report.display()
        ));
        let mut shell = spawn(command, WindowSize::DEFAULT, &[meant]).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let seen = loop {
            let text = std::fs::read_to_string(&report).unwrap_or_default();
            if text.lines().count() == 2 {
                break text;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the shell never reported"
            );
            thread::sleep(Duration::from_millis(10));
        };
        stop(&mut shell.child, Duration::from_millis(100));
        // SAFETY: closes the two duplicates this test made.
        unsafe {
            libc::close(stray);
            libc::close(meant);
        }
        let _ = std::fs::remove_dir_all(&directory);
        assert_eq!(seen, format!("{stray} closed\n{meant} open\n"));
    }

    #[test]
    fn a_lost_pty_allocation_race_is_retried_with_growing_pauses() {
        let mut results = vec![
            Err(io::Error::from_raw_os_error(EREDRIVEOPEN)),
            Err(io::Error::from_raw_os_error(EREDRIVEOPEN)),
            Ok("master"),
        ]
        .into_iter();
        let mut pauses = Vec::new();
        let opened =
            retrying_lost_allocation_races(|| results.next().unwrap(), |pause| pauses.push(pause));
        assert_eq!(opened.unwrap(), "master");
        assert_eq!(pauses, [Duration::from_millis(1), Duration::from_millis(2)]);
    }

    #[test]
    fn other_pty_open_errors_and_a_persistent_race_are_reported() {
        let mut attempts = 0;
        let error = retrying_lost_allocation_races::<()>(
            || {
                attempts += 1;
                Err(io::Error::from_raw_os_error(libc::EACCES))
            },
            |_| panic!("only the allocation race is retried"),
        )
        .unwrap_err();
        assert_eq!(
            (attempts, error.kind()),
            (1, io::ErrorKind::PermissionDenied)
        );
        assert!(error.to_string().starts_with("posix_openpt: "), "{error}");

        let mut attempts = 0;
        let mut paused = Duration::ZERO;
        let error = retrying_lost_allocation_races::<()>(
            || {
                attempts += 1;
                assert!(attempts <= MASTER_OPEN_ATTEMPTS, "retried without bound");
                Err(io::Error::from_raw_os_error(EREDRIVEOPEN))
            },
            |pause| paused += pause,
        )
        .unwrap_err();
        assert_eq!(attempts, MASTER_OPEN_ATTEMPTS);
        // 1 + 2 + ... + 19 ms: a stuck allocator fails the launch within a fifth of a second.
        assert_eq!(paused, Duration::from_millis(190));
        assert!(error.to_string().starts_with("posix_openpt: "), "{error}");
    }

    #[test]
    fn concurrent_ptys_always_learn_their_device_path() {
        // Under many concurrent launches libc's openpty failed with EREDRIVEOPEN and ttyname_r
        // with ERANGE, so a shell or Pi failed to start. Reproducing that takes ~64 threads
        // across processes, which can exhaust the system's PTYs (kern.tty.ptmx_max) for every
        // terminal on the machine, so this only exercises the real path concurrently; the
        // retry is pinned by the tests above.
        let workers: Vec<_> = (0..8)
            .map(|_| {
                std::thread::spawn(|| {
                    for _ in 0..10 {
                        let mut process = spawn(
                            Command::new("/usr/bin/true"),
                            WindowSize {
                                rows: 24,
                                columns: 80,
                            },
                            &[],
                        )
                        .unwrap();
                        assert!(
                            process.device.starts_with(if cfg!(target_os = "linux") {
                                "/dev/pts/"
                            } else {
                                "/dev/ttys"
                            }),
                            "{}",
                            process.device
                        );
                        tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build()
                            .unwrap()
                            .block_on(process.child.wait())
                            .unwrap();
                    }
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
    }

    /// A child in its own process group (like a PTY shell) running `script` under `sh`.
    fn spawn_group_leader(script: &str) -> WatchedChild {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]).process_group(0);
        let child = WatchedChild::new(command.spawn().unwrap()).unwrap();
        // Give sh time to install its traps before it is signalled.
        thread::sleep(Duration::from_millis(100));
        child
    }

    #[test]
    fn shells_that_ignore_sigterm_stop_on_sighup_without_waiting_for_sigkill() {
        // Interactive shells ignore SIGTERM; a terminal closing sends SIGHUP.
        let mut child = spawn_group_leader("trap '' TERM; while :; do sleep 1; done");
        let started = Instant::now();
        stop(&mut child, SHELL_STOP_GRACE);
        assert!(child.try_wait().unwrap().is_some());
        assert!(
            started.elapsed() < SHELL_STOP_GRACE,
            "took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn a_child_that_exits_on_its_signal_is_stopped_without_waiting_for_a_tick() {
        // The loop used to look again every 10ms; the waiter now says at once.
        let mut took: Vec<Duration> = (0..10)
            .map(|_| {
                let mut child = spawn_group_leader("while :; do sleep 1; done");
                let started = Instant::now();
                stop(&mut child, SHELL_STOP_GRACE);
                assert!(child.try_wait().unwrap().is_some());
                started.elapsed()
            })
            .collect();
        took.sort();
        // Each look came 10ms after the last, so no stop took less; under load most still may.
        assert!(took[0] < Duration::from_millis(10), "{took:?}");
    }

    #[test]
    fn stopping_many_stubborn_shells_costs_one_grace_period() {
        let children: Vec<(WatchedChild, Duration)> = (0..6)
            .map(|_| {
                let child = spawn_group_leader("trap '' HUP TERM; while :; do sleep 1; done");
                (child, SHELL_STOP_GRACE)
            })
            .collect();
        let started = Instant::now();
        let mut children = stop_together(children);
        let elapsed = started.elapsed();
        for child in &mut children {
            assert!(child.try_wait().unwrap().is_some());
        }
        // Sequential stops would take 6 × 500 ms.
        assert!(
            elapsed >= SHELL_STOP_GRACE && elapsed < SHELL_STOP_GRACE * 2,
            "took {elapsed:?}"
        );
    }

    #[test]
    fn each_child_is_killed_when_its_own_grace_runs_out() {
        let short = Duration::from_millis(200);
        // Well above the slow child's 0.5 s cleanup, so a loaded machine (parallel test
        // shards) cannot push it past the bound below.
        let long = Duration::from_millis(2_000);
        let stubborn = spawn_group_leader("trap '' HUP TERM; while :; do sleep 1; done");
        // Exits on SIGTERM only after cleaning up for a while, like Pi saving its state. It
        // reports when its trap is installed, so the signal cannot beat it under load.
        let ready = std::env::temp_dir().join(format!("axo-stop-ready-{}", std::process::id()));
        let _ = std::fs::remove_file(&ready);
        let slow = spawn_group_leader(&format!(
            "trap 'sleep 0.5; exit 0' HUP TERM; : > '{}'; while :; do sleep 0.05; done",
            ready.display()
        ));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready.exists() {
            assert!(
                Instant::now() < deadline,
                "the slow child never installed its trap"
            );
            thread::sleep(Duration::from_millis(10));
        }
        let _ = std::fs::remove_file(&ready);
        let started = Instant::now();
        let [mut stubborn, mut slow] = stop_together(vec![(stubborn, short), (slow, long)])
            .try_into()
            .unwrap();
        let elapsed = started.elapsed();
        assert!(elapsed < long, "took {elapsed:?}");
        assert!(stubborn.try_wait().unwrap().is_some());
        // Past the stubborn child's grace, yet not killed: it had its own, longer one.
        assert_eq!(
            slow.try_wait().unwrap().unwrap().code(),
            Some(0),
            "the slow child finished cleaning up"
        );
    }

    #[test]
    fn window_sizes_reject_zero_and_overflowing_dimensions() {
        assert_eq!(
            WindowSize::new(24, 80).map(|size| (size.rows(), size.columns())),
            Some((24, 80))
        );
        assert_eq!(WindowSize::new(0, 80), None);
        assert_eq!(WindowSize::new(24, 0), None);
        assert_eq!(WindowSize::new(65_536, 80), None);
        assert!(WindowSize::new(65_535, 65_535).is_some());
    }

    #[test]
    fn spawned_children_run_on_their_pty_as_session_leaders() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "tty; echo leader=$(ps -o sess= -p $$ | tr -d ' ')"]);
        let process = spawn(command, WindowSize::DEFAULT, &[]).unwrap();
        let (replay, subscriber) = process.output.subscribe(None, None);
        let mut seen = replay;
        let deadline = Instant::now() + Duration::from_secs(5);
        while !String::from_utf8_lossy(&seen).contains(&process.device) && Instant::now() < deadline
        {
            if let Some(crate::output::NextOutput::Chunks(chunks)) =
                crate::output::next_output(&subscriber, Duration::from_millis(100))
            {
                chunks
                    .iter()
                    .for_each(|chunk| seen.extend_from_slice(chunk));
            }
        }
        assert!(
            String::from_utf8_lossy(&seen).contains(&process.device),
            "{}",
            String::from_utf8_lossy(&seen)
        );
        let mut child = process.child;
        stop(&mut child, SHELL_STOP_GRACE);
    }
}
