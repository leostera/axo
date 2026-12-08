//! The transcript writer lock: Pi's proof of life.
//!
//! Every Pi holds an exclusive `flock` on its Session's `<transcript>.jsonl.lock`, inherited at
//! launch, for as long as it lives (and it dies with axod, RFD0041). Holding the lock proves no
//! Pi for the Session is alive; only `acquire` can produce a `WriterLock`.

use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Debug)]
pub struct WriterLock(OwnedFd);

/// How long a just-released lock may still be held by a child forked before the release, until
/// that child execs. Generous: exec waits on the loader, which is slow on a loaded machine.
pub const FORK_EXEC_WINDOW: Duration = Duration::from_millis(250);
/// How often a held lock is tried again while waiting for it. Nothing says when a lock is
/// released, and a wait only happens at a launch, on the blocking pool, bounded by its deadline.
const RETRY: Duration = Duration::from_millis(5);

fn lock_path(session_file: &Path) -> PathBuf {
    session_file.with_extension("jsonl.lock")
}

impl WriterLock {
    /// Takes the lock without waiting, creating the lock file if needed. Fails with
    /// `WouldBlock` while a Pi (or another holder) has it.
    pub fn acquire(session_file: &Path) -> io::Result<Self> {
        let lock_path = lock_path(session_file);
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(lock_path)?;
        if !lock.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Pi writer lock is not a regular file",
            ));
        }
        flock_exclusive(&lock)?;
        Ok(Self(OwnedFd::from(lock)))
    }

    /// Like `acquire`, but tries again until `timeout`: for a holder that is only a process
    /// forked mid-launch (a child holds a copy of every descriptor until it execs, and `flock`
    /// belongs to the shared open file description), or a Pi just killed. `WouldBlock` after it.
    pub fn acquire_within(session_file: &Path, timeout: Duration) -> io::Result<Self> {
        let deadline = Instant::now() + timeout;
        loop {
            match Self::acquire(session_file) {
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    std::thread::sleep(RETRY);
                }
                acquired => return acquired,
            }
        }
    }

    /// Takes an existing lock file's lock without creating one: `None` when there is no lock
    /// file (no Pi can hold it), `WouldBlock` while it is held.
    pub(crate) fn acquire_existing(session_file: &Path) -> io::Result<Option<Self>> {
        let lock = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(lock_path(session_file))
        {
            Ok(lock) => lock,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        flock_exclusive(&lock)?;
        Ok(Some(Self(OwnedFd::from(lock))))
    }

    /// Whether some process holds the lock. Never creates the lock file.
    pub fn is_held(session_file: &Path) -> io::Result<bool> {
        match Self::acquire_existing(session_file) {
            Ok(_) => Ok(false),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(true),
            Err(error) => Err(error),
        }
    }
}

/// Takes `lock`'s exclusive `flock` without waiting: `WouldBlock` while another holds it.
fn flock_exclusive(lock: &File) -> io::Result<()> {
    // SAFETY: lock is a valid file descriptor and flock only changes its advisory lock.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    Err(if error.raw_os_error() == Some(libc::EWOULDBLOCK) {
        io::Error::new(
            io::ErrorKind::WouldBlock,
            "Pi transcript is already owned by a writer",
        )
    } else {
        error
    })
}

impl WriterLock {
    /// The lock's open file, for a child that must hold the lock as its stdout, such as the
    /// lifeline's guard shell. Shares the lock: it is held until every copy is closed.
    pub fn shared_file(&self) -> io::Result<File> {
        Ok(File::from(self.0.try_clone()?))
    }
}

impl AsRawFd for WriterLock {
    fn as_raw_fd(&self) -> RawFd {
        self.0.as_raw_fd()
    }
}

/// Waits, boundedly, until the lock `is_running` probes is free: a killed holder lets go once
/// it is reaped, and a process another test forks meanwhile holds a copy until it execs
/// (`liveness_follows_the_writer_lock_without_creating_it`). Fails naming `what` otherwise.
#[cfg(test)]
pub(crate) fn wait_for_release(what: &str, is_running: impl Fn() -> io::Result<bool>) {
    wait_for_release_within(what, Duration::from_secs(10), is_running);
}

#[cfg(test)]
fn wait_for_release_within(
    what: &str,
    timeout: Duration,
    is_running: impl Fn() -> io::Result<bool>,
) {
    let deadline = Instant::now() + timeout;
    while is_running().unwrap() {
        assert!(Instant::now() < deadline, "{what}: the lock stayed held");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::thread;

    #[test]
    fn liveness_follows_the_writer_lock_without_creating_it() {
        let directory = crate::test_directory();
        let session_file = directory.join("session.jsonl");
        assert!(!WriterLock::is_held(&session_file).unwrap());
        assert!(
            !lock_path(&session_file).exists(),
            "probing must not create the lock file"
        );

        let writer = WriterLock::acquire(&session_file).unwrap();
        assert!(WriterLock::is_held(&session_file).unwrap());
        assert_eq!(
            WriterLock::acquire(&session_file).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        drop(writer);
        // A process forked concurrently (by another test) holds a copy of every descriptor
        // until it execs, and flock belongs to the shared open file description; allow for it.
        let deadline = Instant::now() + Duration::from_secs(2);
        while WriterLock::is_held(&session_file).unwrap() {
            assert!(
                Instant::now() < deadline,
                "the lock stayed held after its holder dropped it"
            );
            thread::sleep(Duration::from_millis(10));
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_lock_copied_into_a_child_that_has_not_exec_ed_yet_is_ridden_out() {
        let directory = crate::test_directory();
        let session_file = directory.join("session.jsonl");
        let lock = WriterLock::acquire(&session_file).unwrap();
        let child = crate::PausedBeforeExec::fork();
        drop(lock);
        assert_eq!(
            WriterLock::acquire(&session_file).unwrap_err().kind(),
            io::ErrorKind::WouldBlock,
            "the forked child holds the lock until it execs"
        );
        let spawning = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            child.exec()
        });
        WriterLock::acquire_within(&session_file, FORK_EXEC_WINDOW * 8).unwrap();
        assert!(spawning.join().unwrap().success());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_lock_held_past_the_fork_window_is_owned_by_a_writer() {
        let directory = crate::test_directory();
        let session_file = directory.join("session.jsonl");
        let _writer = WriterLock::acquire(&session_file).unwrap();
        let started = Instant::now();
        assert_eq!(
            WriterLock::acquire_within(&session_file, FORK_EXEC_WINDOW)
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(started.elapsed() >= FORK_EXEC_WINDOW);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn waiting_for_release_rides_out_a_late_release_and_fails_on_a_held_lock() {
        let directory = crate::test_directory();
        let session_file = directory.join("session.jsonl");
        let writer = WriterLock::acquire(&session_file).unwrap();
        let releasing = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            drop(writer);
        });
        wait_for_release("released late", || WriterLock::is_held(&session_file));
        releasing.join().unwrap();
        let _held = WriterLock::acquire_within(&session_file, Duration::from_secs(2)).unwrap();
        let failed = std::panic::catch_unwind(|| {
            wait_for_release_within("held", Duration::from_millis(100), || {
                WriterLock::is_held(&session_file)
            })
        });
        assert!(failed.is_err(), "a lock still held must fail the wait");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn writer_lock_rejects_a_symlink_without_touching_its_target() {
        let directory = crate::test_directory();
        let session_file = directory.join("session.jsonl");
        let target = directory.join("not-a-lock");
        fs::write(&target, b"untouched lock target\n").unwrap();
        std::os::unix::fs::symlink(&target, lock_path(&session_file)).unwrap();
        assert!(WriterLock::acquire(&session_file).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"untouched lock target\n");
        fs::remove_dir_all(directory).unwrap();
    }
}

/// How long a killed earlier server (the guard, the server and the helpers it started) gets
/// to let go of the lock.
const KILLED_RELEASE: Duration = Duration::from_secs(5);

/// Takes a Session's agent lock for a server under the lifeline guard (Codex, OpenCode). A
/// server an earlier axod started (`previous`) that still holds it is killed, it and its
/// process group, and the lock taken once it lets go; any other holder is not signalled and
/// this fails with `WouldBlock` and `held`.
pub(crate) fn take_server_lock(
    lock_base: &Path,
    previous: Option<crate::process::ProcessIdentity>,
    killed_log: &str,
    held: &'static str,
) -> io::Result<WriterLock> {
    match WriterLock::acquire_within(lock_base, FORK_EXEC_WINDOW) {
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            let Some(previous) = previous.filter(|previous| previous.is_running()) else {
                return Err(io::Error::new(io::ErrorKind::WouldBlock, held));
            };
            log::warn!("{killed_log} pid={}", previous.pid);
            previous.kill();
            WriterLock::acquire_within(lock_base, KILLED_RELEASE)
        }
        acquired => acquired,
    }
}
