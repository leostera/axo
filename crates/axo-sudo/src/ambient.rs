//! Ambient kernel-verified `SUDO_ASKPASS` for unexpected `sudo` prompts in Axo sessions.
//!
//! Security boundary:
//! - `axo-askpass` only prints a password to stdout when stdout is a pipe or Unix socket (never a
//!   TTY or regular file).
//! - The daemon side verifies via OS kernel APIs (`LOCAL_PEERPID` / `SO_PEERCRED`,
//!   `proc_pidpath` / `/proc/<pid>/exe`, `PROC_PIDLISTFDS` / `/proc/<pid>/fd/1`, and
//!   `sysctl(KERN_PROC_PID)` / `/proc/<ppid>/status`) that:
//!     1. The peer belongs to the current user (`euid == geteuid()`).
//!     2. The peer binary is the exact expected `axo-askpass` executable.
//!     3. The peer's `fd 1` (stdout) is a pipe or Unix socket, never a file or TTY.
//!     4. The peer's direct parent (`ppid`) is the real root setuid `/usr/bin/sudo`
//!        (`euid == 0`, `ruid == geteuid()`).
//! - Any agent or script calling `$SUDO_ASKPASS` directly fails check #4 and receives nothing.
//! - Passwords live only in `Zeroizing` memory during handoff and are never logged or returned to
//!   agents or cloud relays.

use super::{MAX_PASSWORD_BYTES, Password};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsStr,
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        io::AsRawFd,
        net::UnixStream as BlockingUnixStream,
    },
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader as AsyncBufReader},
    net::UnixStream,
    time::timeout,
};
use zeroize::Zeroizing;

pub const SOCKET_ENV: &str = "AXO_ASKPASS_SOCKET";
pub const TOKEN_ENV: &str = "AXO_ASKPASS_TOKEN";
pub const SHIMS_DIR_ENV: &str = "AXO_SHIMS_DIR";
pub const ORIG_ZDOTDIR_ENV: &str = "AXO_ORIG_ZDOTDIR";

const MAX_REQUEST_LINE_BYTES: usize = 1024;
const MAX_PROMPT_BYTES: usize = 200;
const MAX_COMMAND_CHARS: usize = 320;
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(5);
const CLIENT_READ_TIMEOUT: Duration = Duration::from_secs(315);
const CLIENT_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

const REPLY_APPROVED: u8 = 0x01;
const REPLY_REFUSED: u8 = 0x00;

/// What `axo-askpass` sends over `AXO_ASKPASS_SOCKET` before waiting for a human decision.
/// Security never trusts `prompt`; the daemon extracts the command from the OS kernel.
#[derive(Debug, Serialize, Deserialize)]
struct ClientHello {
    token: String,
    #[serde(default)]
    prompt: String,
}

/// Kernel-verified metadata about the `/usr/bin/sudo` invocation awaiting authentication.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedSudo {
    /// Sanitized command line of `sudo` (with shim-injected `-A` omitted for readability).
    pub command: String,
    /// Optional name of the process that invoked `sudo` (e.g. `bash`, `zsh`, `node`).
    pub triggered_by: Option<String>,
    /// Optional working directory of the triggering process.
    pub cwd: Option<String>,
    pub sudo_pid: u32,
    pub helper_pid: u32,
}

impl VerifiedSudo {
    /// Human-readable elicitation message (bounded, control-char sanitized).
    pub fn elicitation_message(&self) -> String {
        let mut message = format!("sudo needs your password to run:\n{}", self.command);
        if let Some(trigger) = &self.triggered_by {
            message.push_str(&format!("\nTriggered by: {trigger}"));
        }
        if let Some(cwd) = &self.cwd {
            message.push_str(&format!("\nDirectory: {cwd}"));
        }
        message
    }
}

/// Non-secret reasons a connection to the ambient askpass socket can be refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RejectReason {
    BadRequest,
    PeerCredUnavailable,
    WrongPeerUid,
    ForeignHelper,
    StdoutNotPipeOrSocket,
    ParentUnavailable,
    NotSudoParent,
    SudoBinaryUnsafe,
}

/// Policy used to verify the connecting askpass process.
#[derive(Clone, Debug)]
pub enum PeerPolicy {
    /// Production policy: peer must be `expected_helper` and its direct parent must be root setuid
    /// `/usr/bin/sudo` started by the current user.
    RealSudo { expected_helper: PathBuf },
    /// Test-only policy: peer must be `expected_helper` and its direct parent must be the given
    /// test fixture PID (so unit tests can exercise the full socket & verification path without
    /// root).
    #[cfg(test)]
    TestFixture {
        expected_helper: PathBuf,
        expected_parent_pid: u32,
    },
}

/// Materialized shim directory (and macOS ZDOTDIR bootstrap) for Axo sessions.
#[derive(Clone, Debug)]
pub struct Shims {
    pub dir: PathBuf,
    pub zdotdir: Option<PathBuf>,
}

const SUDO_SHIM_SCRIPT: &str = r#"#!/bin/sh
REAL_SUDO="/usr/bin/sudo"
if [ -n "${AXO_ASKPASS_SOCKET:-}" ] && [ -n "${SUDO_ASKPASS:-}" ]; then
  use_askpass=1
  skip_next=0
  if [ "$#" -eq 1 ] && [ "$1" = "-h" ]; then
    use_askpass=0
  else
    for arg in "$@"; do
      if [ "$skip_next" = "1" ]; then
        skip_next=0
        continue
      fi
      case "$arg" in
        --) break ;;
        -n|--non-interactive|-S|--stdin|--help|-V|--version|-K|--remove-timestamp|-A|--askpass)
          use_askpass=0; break ;;
        -u|--user|-g|--group|-C|--close-from|-D|--chdir|-h|--host|-p|--prompt|-r|--role|-t|--type|-T|--command-timeout|-U|--other-user|-R|--chroot)
          skip_next=1 ;;
        --*) ;;
        -*)
          case "$arg" in
            *n*|*S*|*V*|*K*|*A*)
              use_askpass=0; break ;;
          esac ;;
        *) break ;;
      esac
    done
  fi
  if [ "$use_askpass" = "1" ]; then
    exec "$REAL_SUDO" -A "$@"
  fi
fi
exec "$REAL_SUDO" "$@"
"#;

#[cfg(target_os = "macos")]
const ZSH_ENV_SCRIPT: &str = r#"_axo_zdotdir="${AXO_ORIG_ZDOTDIR:-$HOME}"
if [ -r "$_axo_zdotdir/.zshenv" ]; then
  source "$_axo_zdotdir/.zshenv"
fi
unset _axo_zdotdir
"#;

#[cfg(target_os = "macos")]
const ZSH_PROFILE_SCRIPT: &str = r#"_axo_zdotdir="${AXO_ORIG_ZDOTDIR:-$HOME}"
if [ -r "$_axo_zdotdir/.zprofile" ]; then
  source "$_axo_zdotdir/.zprofile"
fi
unset _axo_zdotdir
"#;

#[cfg(target_os = "macos")]
const ZSH_RC_SCRIPT: &str = r#"_axo_zdotdir="${AXO_ORIG_ZDOTDIR:-$HOME}"
if [ -n "${AXO_ORIG_ZDOTDIR+x}" ]; then
  export ZDOTDIR="$AXO_ORIG_ZDOTDIR"
  unset AXO_ORIG_ZDOTDIR
else
  unset ZDOTDIR
fi
if [ -r "$_axo_zdotdir/.zshrc" ]; then
  source "$_axo_zdotdir/.zshrc"
fi
unset _axo_zdotdir
if [ -n "${AXO_SHIMS_DIR:-}" ] && [ -d "$AXO_SHIMS_DIR" ]; then
  path=("$AXO_SHIMS_DIR" ${path:#$AXO_SHIMS_DIR})
  export PATH
fi
"#;

#[cfg(target_os = "macos")]
const ZSH_LOGIN_SCRIPT: &str = r#"_axo_zdotdir="${AXO_ORIG_ZDOTDIR:-$HOME}"
if [ -n "${AXO_ORIG_ZDOTDIR+x}" ]; then
  export ZDOTDIR="$AXO_ORIG_ZDOTDIR"
  unset AXO_ORIG_ZDOTDIR
elif [ "${ZDOTDIR:-}" = "${AXO_ZDOTDIR:-}" ]; then
  unset ZDOTDIR
fi
if [ -r "$_axo_zdotdir/.zlogin" ]; then
  source "$_axo_zdotdir/.zlogin"
fi
unset _axo_zdotdir
if [ -n "${AXO_SHIMS_DIR:-}" ] && [ -d "$AXO_SHIMS_DIR" ]; then
  path=("$AXO_SHIMS_DIR" ${path:#$AXO_SHIMS_DIR})
  export PATH
fi
"#;

/// Creates `<server_dir>/shims/sudo` (and on macOS, `<server_dir>/zdotdir` so `zsh -l` keeps
/// `<shims>` ahead of `/usr/bin` after `/etc/zprofile`'s `path_helper`).
pub fn ensure_shims(server_dir: &Path) -> io::Result<Shims> {
    let shims_dir = server_dir.join("shims");
    fs::create_dir_all(&shims_dir)?;
    fs::set_permissions(&shims_dir, fs::Permissions::from_mode(0o700))?;
    write_atomic_file(&shims_dir.join("sudo"), SUDO_SHIM_SCRIPT.as_bytes(), 0o700)?;

    #[cfg(target_os = "macos")]
    let zdotdir = {
        let dir = server_dir.join("zdotdir");
        fs::create_dir_all(&dir)?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        write_atomic_file(&dir.join(".zshenv"), ZSH_ENV_SCRIPT.as_bytes(), 0o600)?;
        write_atomic_file(&dir.join(".zprofile"), ZSH_PROFILE_SCRIPT.as_bytes(), 0o600)?;
        write_atomic_file(&dir.join(".zshrc"), ZSH_RC_SCRIPT.as_bytes(), 0o600)?;
        write_atomic_file(&dir.join(".zlogin"), ZSH_LOGIN_SCRIPT.as_bytes(), 0o600)?;
        Some(dir)
    };
    #[cfg(not(target_os = "macos"))]
    let zdotdir = None;

    Ok(Shims {
        dir: shims_dir,
        zdotdir,
    })
}

fn write_atomic_file(path: &Path, contents: &[u8], mode: u32) -> io::Result<()> {
    let tmp = path.with_file_name(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(OsStr::to_str)
            .unwrap_or("axo-shim"),
        std::process::id()
    ));
    let _ = fs::remove_file(&tmp);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&tmp)?;
    file.write_all(contents)?;
    file.sync_all()?;
    drop(file);
    fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))?;
    fs::rename(&tmp, path)?;
    Ok(())
}

/// Generates a 32-byte random hex token suitable for `AXO_ASKPASS_TOKEN`.
pub fn generate_token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Validates that a token is 1..=128 ASCII hex characters.
pub fn is_valid_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 128
        && token.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Entrypoint for the dedicated `axo-askpass` binary in ambient mode.
/// Never prints a secret on error; refuses if stdout is a TTY or regular file.
pub fn askpass_client() -> Result<(), ()> {
    // Refuse if stdout is a terminal or anything other than a pipe or Unix socket.
    // SAFETY: isatty on STDOUT_FILENO is a pure descriptor query.
    if unsafe { libc::isatty(libc::STDOUT_FILENO) } != 0 {
        return Err(());
    }
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: fstat on STDOUT_FILENO writes to stat.
    if unsafe { libc::fstat(libc::STDOUT_FILENO, stat.as_mut_ptr()) } != 0 {
        return Err(());
    }
    // SAFETY: fstat returned 0.
    let mode = unsafe { stat.assume_init() }.st_mode & libc::S_IFMT;
    if mode != libc::S_IFIFO && mode != libc::S_IFSOCK {
        return Err(());
    }

    let socket_path = PathBuf::from(std::env::var_os(SOCKET_ENV).ok_or(())?);
    if !socket_path.is_absolute() {
        return Err(());
    }
    let metadata = fs::symlink_metadata(&socket_path).map_err(|_| ())?;
    // SAFETY: geteuid has no preconditions.
    let current_uid = unsafe { libc::geteuid() };
    if !metadata.file_type().is_socket() || metadata.uid() != current_uid {
        return Err(());
    }

    let token = std::env::var(TOKEN_ENV).map_err(|_| ())?;
    if !is_valid_token(&token) {
        return Err(());
    }

    let prompt = std::env::args()
        .nth(1)
        .map(|s| sanitize_text(&s, MAX_PROMPT_BYTES))
        .unwrap_or_default();

    let mut stream = BlockingUnixStream::connect(&socket_path).map_err(|_| ())?;
    let _ = stream.set_write_timeout(Some(CLIENT_WRITE_TIMEOUT));
    let _ = stream.set_read_timeout(Some(CLIENT_READ_TIMEOUT));

    let hello = serde_json::to_string(&ClientHello { token, prompt }).map_err(|_| ())?;
    if hello.len() + 1 > MAX_REQUEST_LINE_BYTES {
        return Err(());
    }
    stream.write_all(hello.as_bytes()).map_err(|_| ())?;
    stream.write_all(b"\n").map_err(|_| ())?;
    stream.flush().map_err(|_| ())?;

    let mut reader = BufReader::new(stream);
    let mut status = [0u8; 1];
    reader.read_exact(&mut status).map_err(|_| ())?;
    if status[0] != REPLY_APPROVED {
        return Err(());
    }

    let mut raw = Zeroizing::new(Vec::with_capacity(MAX_PASSWORD_BYTES + 1));
    let mut limited = reader.take((MAX_PASSWORD_BYTES + 2) as u64);
    let bytes_read = limited.read_until(b'\n', &mut raw).map_err(|_| ())?;
    if bytes_read == 0 || !raw.ends_with(b"\n") {
        return Err(());
    }
    raw.pop(); // strip trailing '\n'
    let password_str = Zeroizing::new(String::from_utf8(std::mem::take(&mut *raw)).map_err(|_| ())?);
    let password = Password::parse(password_str).map_err(|_| ())?;

    let mut stdout = io::stdout().lock();
    stdout.write_all(password.as_bytes()).map_err(|_| ())?;
    stdout.write_all(b"\n").map_err(|_| ())?;
    stdout.flush().map_err(|_| ())?;
    Ok(())
}

/// Request parsed and kernel-verified from an incoming `axo-askpass` connection.
pub struct IncomingRequest {
    pub token: String,
    pub verified: VerifiedSudo,
    stream: UnixStream,
}

impl IncomingRequest {
    /// Waits until the askpass helper disconnects (e.g. user pressed Ctrl-C or `bash` timed out).
    pub async fn wait_disconnected(&mut self) {
        let mut buf = [0u8; 16];
        loop {
            match self.stream.read(&mut buf).await {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
        }
    }

    /// Sends an approved password once over the verified socket and closes it.
    pub async fn approve(mut self, password: Password) -> io::Result<()> {
        let mut frame = Zeroizing::new(Vec::with_capacity(password.as_bytes().len() + 2));
        frame.push(REPLY_APPROVED);
        frame.extend_from_slice(password.as_bytes());
        frame.push(b'\n');
        let result = self.stream.write_all(&frame).await;
        let _ = self.stream.flush().await;
        let _ = self.stream.shutdown().await;
        result
    }

    /// Sends a refusal byte and closes the socket.
    pub async fn refuse(mut self) {
        let _ = self.stream.write_all(&[REPLY_REFUSED]).await;
        let _ = self.stream.flush().await;
        let _ = self.stream.shutdown().await;
    }
}

/// Reads the hello line and performs full kernel verification of an incoming askpass connection.
/// On error, writes a refusal byte and drops the connection.
pub async fn accept_and_verify(
    mut stream: UnixStream,
    policy: &PeerPolicy,
) -> Result<IncomingRequest, RejectReason> {
    let verified = match verify_peer(&stream, policy) {
        Ok(verified) => verified,
        Err(reason) => {
            let _ = stream.write_all(&[REPLY_REFUSED]).await;
            let _ = stream.shutdown().await;
            return Err(reason);
        }
    };

    let mut line = Vec::new();
    let read_result = timeout(REQUEST_READ_TIMEOUT, async {
        let mut reader = AsyncBufReader::new(&mut stream);
        let mut limited = (&mut reader).take((MAX_REQUEST_LINE_BYTES + 1) as u64);
        limited.read_until(b'\n', &mut line).await
    })
    .await;

    let hello: ClientHello = match read_result {
        Ok(Ok(n)) if n > 0 && n <= MAX_REQUEST_LINE_BYTES && line.ends_with(b"\n") => {
            serde_json::from_slice(&line).map_err(|_| RejectReason::BadRequest)
        }
        _ => Err(RejectReason::BadRequest),
    }?;

    if !is_valid_token(&hello.token) {
        let _ = stream.write_all(&[REPLY_REFUSED]).await;
        let _ = stream.shutdown().await;
        return Err(RejectReason::BadRequest);
    }

    Ok(IncomingRequest {
        token: hello.token,
        verified,
        stream,
    })
}

/// Verifies the connecting peer process and its direct parent via OS kernel APIs.
pub fn verify_peer(stream: &UnixStream, policy: &PeerPolicy) -> Result<VerifiedSudo, RejectReason> {
    let (peer_pid, peer_uid) = peer_credentials(stream)?;
    // SAFETY: geteuid has no preconditions.
    let current_uid = unsafe { libc::geteuid() };
    if peer_uid != current_uid || peer_pid <= 1 {
        return Err(RejectReason::WrongPeerUid);
    }

    let expected_helper = match policy {
        PeerPolicy::RealSudo { expected_helper } => expected_helper,
        #[cfg(test)]
        PeerPolicy::TestFixture {
            expected_helper, ..
        } => expected_helper,
    };
    let expected_canonical =
        fs::canonicalize(expected_helper).map_err(|_| RejectReason::ForeignHelper)?;
    let peer_exe = process_executable(peer_pid).ok_or(RejectReason::ForeignHelper)?;
    let peer_canonical = fs::canonicalize(&peer_exe).map_err(|_| RejectReason::ForeignHelper)?;
    if peer_canonical != expected_canonical {
        return Err(RejectReason::ForeignHelper);
    }

    if !stdout_is_pipe_or_socket(peer_pid) {
        return Err(RejectReason::StdoutNotPipeOrSocket);
    }

    let ppid = parent_pid(peer_pid).ok_or(RejectReason::ParentUnavailable)?;
    if ppid <= 1 {
        return Err(RejectReason::NotSudoParent);
    }

    match policy {
        PeerPolicy::RealSudo { .. } => verify_real_sudo_parent(peer_pid, ppid, current_uid),
        #[cfg(test)]
        PeerPolicy::TestFixture {
            expected_parent_pid,
            ..
        } => {
            if ppid != *expected_parent_pid {
                return Err(RejectReason::NotSudoParent);
            }
            Ok(VerifiedSudo {
                command: "sudo /usr/bin/true (test fixture)".to_owned(),
                triggered_by: Some("test".to_owned()),
                cwd: None,
                sudo_pid: ppid,
                helper_pid: peer_pid,
            })
        }
    }
}

fn verify_real_sudo_parent(
    helper_pid: u32,
    sudo_pid: u32,
    current_uid: libc::uid_t,
) -> Result<VerifiedSudo, RejectReason> {
    let sudo_path = Path::new("/usr/bin/sudo");
    let meta = fs::metadata(sudo_path).map_err(|_| RejectReason::SudoBinaryUnsafe)?;
    if !meta.is_file()
        || meta.uid() != 0
        || meta.mode() & 0o4000 == 0
        || meta.mode() & 0o022 != 0
    {
        return Err(RejectReason::SudoBinaryUnsafe);
    }

    verify_real_sudo_parent_os(helper_pid, sudo_pid, current_uid, sudo_path)
}

#[cfg(target_os = "macos")]
fn peer_credentials(stream: &UnixStream) -> Result<(u32, libc::uid_t), RejectReason> {
    let fd = stream.as_raw_fd();
    let mut euid: libc::uid_t = u32::MAX;
    let mut egid: libc::gid_t = u32::MAX;
    // SAFETY: getpeereid writes to euid and egid for a valid Unix socket descriptor.
    if unsafe { libc::getpeereid(fd, &mut euid, &mut egid) } != 0 {
        return Err(RejectReason::PeerCredUnavailable);
    }
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    // SAFETY: getsockopt with SOL_LOCAL (0) and LOCAL_PEERPID writes a pid_t.
    if unsafe {
        libc::getsockopt(
            fd,
            0,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    } != 0
        || pid <= 0
    {
        return Err(RejectReason::PeerCredUnavailable);
    }
    Ok((pid as u32, euid))
}

#[cfg(target_os = "linux")]
fn peer_credentials(stream: &UnixStream) -> Result<(u32, libc::uid_t), RejectReason> {
    let fd = stream.as_raw_fd();
    let mut cred = libc::ucred {
        pid: 0,
        uid: u32::MAX,
        gid: u32::MAX,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: getsockopt with SO_PEERCRED writes a libc::ucred.
    if unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    } != 0
        || cred.pid <= 0
    {
        return Err(RejectReason::PeerCredUnavailable);
    }
    Ok((cred.pid as u32, cred.uid))
}

#[cfg(target_os = "macos")]
fn process_executable(pid: u32) -> Option<PathBuf> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: proc_pidpath writes a NUL-terminated path up to buf.len() bytes.
    let len = unsafe {
        libc::proc_pidpath(
            pid as libc::c_int,
            buf.as_mut_ptr().cast(),
            buf.len() as u32,
        )
    };
    if len <= 0 {
        return None;
    }
    buf.truncate(len as usize);
    Some(PathBuf::from(OsStr::from_bytes(&buf)))
}

#[cfg(target_os = "linux")]
fn process_executable(pid: u32) -> Option<PathBuf> {
    fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
fn stdout_is_pipe_or_socket(pid: u32) -> bool {
    const PROX_FDTYPE_SOCKET: u32 = 2;
    const PROX_FDTYPE_PIPE: u32 = 6;
    let mut fds = vec![
        libc::proc_fdinfo {
            proc_fd: 0,
            proc_fdtype: 0,
        };
        256
    ];
    let buf_bytes = (fds.len() * std::mem::size_of::<libc::proc_fdinfo>()) as libc::c_int;
    // SAFETY: proc_pidinfo with PROC_PIDLISTFDS writes proc_fdinfo structs into fds.
    let bytes = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDLISTFDS,
            0,
            fds.as_mut_ptr().cast(),
            buf_bytes,
        )
    };
    if bytes <= 0 {
        return false;
    }
    let count = (bytes as usize) / std::mem::size_of::<libc::proc_fdinfo>();
    fds[..count].iter().any(|info| {
        info.proc_fd == libc::STDOUT_FILENO
            && matches!(info.proc_fdtype, PROX_FDTYPE_PIPE | PROX_FDTYPE_SOCKET)
    })
}

#[cfg(target_os = "linux")]
fn stdout_is_pipe_or_socket(pid: u32) -> bool {
    let Ok(meta) = fs::metadata(format!("/proc/{pid}/fd/1")) else {
        return false;
    };
    let kind = meta.mode() & libc::S_IFMT;
    kind == libc::S_IFIFO || kind == libc::S_IFSOCK
}

#[cfg(target_os = "macos")]
fn parent_pid(pid: u32) -> Option<u32> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: proc_pidinfo with PROC_PIDTBSDINFO writes a proc_bsdinfo struct.
    let written = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if written < size {
        return None;
    }
    // SAFETY: written >= sizeof(proc_bsdinfo).
    let info = unsafe { info.assume_init() };
    Some(info.pbi_ppid)
}

#[cfg(target_os = "linux")]
fn parent_pid(pid: u32) -> Option<u32> {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    parse_proc_status_u32(&status, "PPid:")
}

#[cfg(target_os = "macos")]
fn verify_real_sudo_parent_os(
    helper_pid: u32,
    sudo_pid: u32,
    current_uid: libc::uid_t,
    sudo_path: &Path,
) -> Result<VerifiedSudo, RejectReason> {
    let sudo_canonical = fs::canonicalize(sudo_path).map_err(|_| RejectReason::SudoBinaryUnsafe)?;
    let parent_exe = process_executable(sudo_pid).ok_or(RejectReason::NotSudoParent)?;
    let parent_canonical =
        fs::canonicalize(&parent_exe).map_err(|_| RejectReason::NotSudoParent)?;
    if parent_canonical != sudo_canonical {
        return Err(RejectReason::NotSudoParent);
    }

    // Read root sudo's euid, ruid, and grandparent pid via world-readable KERN_PROC_PID sysctl.
    let (ruid, euid, gppid) =
        macos_proc_uids_and_ppid(sudo_pid).ok_or(RejectReason::ParentUnavailable)?;
    if euid != 0 || ruid != current_uid {
        return Err(RejectReason::NotSudoParent);
    }

    // Apple's SIP-protected /bin/ps can read the setuid root sudo command line for display.
    let raw_command = read_macos_ps_args(sudo_pid).unwrap_or_else(|| "sudo".to_owned());
    let command = format_sudo_command(&raw_command);

    let (triggered_by, cwd) = if gppid > 1 {
        let gp = gppid as u32;
        let trigger = process_executable(gp)
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .map(|n| sanitize_text(&n, 80));
        let cwd = macos_process_cwd(gp).map(|c| sanitize_text(&c, 200));
        (trigger, cwd)
    } else {
        (None, None)
    };

    Ok(VerifiedSudo {
        command,
        triggered_by,
        cwd,
        sudo_pid,
        helper_pid,
    })
}

#[cfg(target_os = "macos")]
fn macos_proc_uids_and_ppid(pid: u32) -> Option<(libc::uid_t, libc::uid_t, libc::pid_t)> {
    // Frozen 64-bit Darwin `struct kinfo_proc` ABI (<sys/sysctl.h>):
    //   sizeof(struct kinfo_proc) == 648
    //   offsetof(kp_eproc.e_pcred.p_ruid) == 392 (u32)
    //   offsetof(kp_eproc.e_ucred.cr_uid) == 420 (u32)
    //   offsetof(kp_eproc.e_ppid)         == 560 (i32)
    const KINFO_PROC_SIZE: usize = 648;
    const OFF_RUID: usize = 392;
    const OFF_EUID: usize = 420;
    const OFF_PPID: usize = 560;

    let mut buf = [0u8; KINFO_PROC_SIZE];
    let mut size = buf.len();
    let mut mib = [
        libc::CTL_KERN,
        libc::KERN_PROC,
        libc::KERN_PROC_PID,
        pid as libc::c_int,
    ];
    // SAFETY: sysctl with KERN_PROC_PID writes one kinfo_proc (648 bytes) into buf.
    let rc = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            buf.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || size < KINFO_PROC_SIZE {
        return None;
    }
    let ruid = u32::from_ne_bytes(buf[OFF_RUID..OFF_RUID + 4].try_into().ok()?);
    let euid = u32::from_ne_bytes(buf[OFF_EUID..OFF_EUID + 4].try_into().ok()?);
    let ppid = i32::from_ne_bytes(buf[OFF_PPID..OFF_PPID + 4].try_into().ok()?);
    Some((ruid, euid, ppid))
}

#[cfg(target_os = "macos")]
fn read_macos_ps_args(pid: u32) -> Option<String> {
    let output = std::process::Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "args="])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() { None } else { Some(text) }
}

#[cfg(target_os = "macos")]
fn macos_process_cwd(pid: u32) -> Option<String> {
    let mut info = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    // SAFETY: proc_pidinfo with PROC_PIDVNODEPATHINFO writes a proc_vnodepathinfo struct.
    let written = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if written < size {
        return None;
    }
    // SAFETY: written >= sizeof(proc_vnodepathinfo) and vip_path is NUL-terminated.
    let info = unsafe { info.assume_init() };
    let cstr = unsafe { std::ffi::CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr().cast()) };
    let path = cstr.to_string_lossy().into_owned();
    if path.is_empty() { None } else { Some(path) }
}

#[cfg(target_os = "linux")]
fn verify_real_sudo_parent_os(
    helper_pid: u32,
    sudo_pid: u32,
    current_uid: libc::uid_t,
    sudo_path: &Path,
) -> Result<VerifiedSudo, RejectReason> {
    let status = fs::read_to_string(format!("/proc/{sudo_pid}/status"))
        .map_err(|_| RejectReason::ParentUnavailable)?;
    let name = parse_proc_status_str(&status, "Name:").ok_or(RejectReason::NotSudoParent)?;
    if name != "sudo" {
        return Err(RejectReason::NotSudoParent);
    }
    let (ruid, euid) =
        parse_proc_status_ruid_euid(&status).ok_or(RejectReason::ParentUnavailable)?;
    if euid != 0 || ruid != current_uid {
        return Err(RejectReason::NotSudoParent);
    }
    // If /proc/<sudo_pid>/exe is readable (depends on dumpable), verify it matches /usr/bin/sudo.
    if let Ok(exe) = fs::read_link(format!("/proc/{sudo_pid}/exe")) {
        let sudo_canonical =
            fs::canonicalize(sudo_path).map_err(|_| RejectReason::SudoBinaryUnsafe)?;
        let exe_canonical = fs::canonicalize(&exe).map_err(|_| RejectReason::NotSudoParent)?;
        if exe_canonical != sudo_canonical {
            return Err(RejectReason::NotSudoParent);
        }
    }

    let raw_command = fs::read(format!("/proc/{sudo_pid}/cmdline"))
        .ok()
        .and_then(|bytes| {
            let parts: Vec<String> = bytes
                .split(|&b| b == 0)
                .filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join(" "))
            }
        })
        .unwrap_or_else(|| "sudo".to_owned());
    let command = format_sudo_command(&raw_command);

    let gppid = parse_proc_status_u32(&status, "PPid:").unwrap_or(0);
    let (triggered_by, cwd) = if gppid > 1 {
        let trigger = process_executable(gppid)
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .map(|n| sanitize_text(&n, 80));
        let cwd = fs::read_link(format!("/proc/{gppid}/cwd"))
            .ok()
            .map(|p| sanitize_text(&p.to_string_lossy(), 200));
        (trigger, cwd)
    } else {
        (None, None)
    };

    Ok(VerifiedSudo {
        command,
        triggered_by,
        cwd,
        sudo_pid,
        helper_pid,
    })
}

#[cfg(target_os = "linux")]
fn parse_proc_status_str<'a>(status: &'a str, key: &str) -> Option<&'a str> {
    status
        .lines()
        .find_map(|line| line.strip_prefix(key).map(str::trim))
}

#[cfg(target_os = "linux")]
fn parse_proc_status_u32(status: &str, key: &str) -> Option<u32> {
    parse_proc_status_str(status, key)?.parse().ok()
}

#[cfg(target_os = "linux")]
fn parse_proc_status_ruid_euid(status: &str) -> Option<(u32, u32)> {
    let mut parts = parse_proc_status_str(status, "Uid:")?.split_whitespace();
    let ruid = parts.next()?.parse().ok()?;
    let euid = parts.next()?.parse().ok()?;
    Some((ruid, euid))
}

/// Formats a raw `sudo` command line for human display: normalizes `/usr/bin/sudo` to `sudo`,
/// hides shim-injected `-A` / `--askpass`, strips control chars, and bounds length.
pub fn format_sudo_command(raw: &str) -> String {
    let cleaned = sanitize_text(raw, MAX_COMMAND_CHARS * 2);
    let mut tokens: Vec<&str> = cleaned.split_whitespace().collect();
    if tokens.is_empty() {
        return "sudo".to_owned();
    }
    if tokens[0] == "/usr/bin/sudo" || tokens[0].ends_with("/sudo") {
        tokens[0] = "sudo";
    }
    let mut out = Vec::with_capacity(tokens.len());
    out.push(tokens[0]);
    let mut in_flags = true;
    for &tok in &tokens[1..] {
        if in_flags {
            if tok == "--" {
                in_flags = false;
                out.push(tok);
                continue;
            }
            if tok == "-A" || tok == "--askpass" {
                continue;
            }
            if !tok.starts_with('-') {
                in_flags = false;
            }
        }
        out.push(tok);
    }
    let joined = out.join(" ");
    sanitize_text(&joined, MAX_COMMAND_CHARS)
}

fn sanitize_text(input: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0;
    for ch in input.chars() {
        if count >= max_chars {
            out.push('…');
            break;
        }
        if ch.is_control() {
            if matches!(ch, '\n' | '\r' | '\t') {
                out.push(' ');
                count += 1;
            }
        } else {
            out.push(ch);
            count += 1;
        }
    }
    out.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use tokio::net::UnixListener;

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_kinfo_proc_matches_current_process() {
        let (ruid, euid, ppid) = macos_proc_uids_and_ppid(std::process::id()).unwrap();
        // SAFETY: getuid/geteuid/getppid have no preconditions.
        unsafe {
            assert_eq!(ruid, libc::getuid());
            assert_eq!(euid, libc::geteuid());
            assert_eq!(ppid, libc::getppid());
        }
    }

    #[test]
    fn format_sudo_command_strips_shim_askpass_flag_and_controls() {
        assert_eq!(
            format_sudo_command("/usr/bin/sudo -A -k echo hello world"),
            "sudo -k echo hello world"
        );
        assert_eq!(
            format_sudo_command("/usr/bin/sudo --askpass /usr/sbin/softwareupdate -A"),
            "sudo /usr/sbin/softwareupdate -A"
        );
        assert_eq!(
            format_sudo_command("/usr/bin/sudo -A \x1b[31mecho hi\nnext"),
            "sudo [31mecho hi next"
        );
    }

    #[test]
    fn ensure_shims_writes_sudo_wrapper_respecting_explicit_flags() {
        let dir = std::env::temp_dir().join(format!("axo-sudo-shim-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let shims = ensure_shims(&dir).unwrap();
        let shim = shims.dir.join("sudo");
        assert!(shim.is_file());
        assert_eq!(fs::metadata(&shim).unwrap().mode() & 0o777, 0o700);

        // Replace REAL_SUDO with a tiny argv-printer to test flag-injection decisions safely.
        let printer = dir.join("print-argv");
        write_atomic_file(&printer, b"#!/bin/sh\nprintf '%s\\n' \"$*\"\n", 0o700).unwrap();
        let fake_shim = dir.join("sudo-echo");
        let patched = fs::read_to_string(&shim).unwrap().replace(
            "REAL_SUDO=\"/usr/bin/sudo\"",
            &format!("REAL_SUDO=\"{}\"", printer.display()),
        );
        write_atomic_file(&fake_shim, patched.as_bytes(), 0o700).unwrap();

        let run = |args: &[&str]| -> String {
            let out = Command::new(&fake_shim)
                .args(args)
                .env(SOCKET_ENV, "/tmp/fake.sock")
                .env("SUDO_ASKPASS", "/tmp/fake-askpass")
                .output()
                .unwrap();
            assert!(out.status.success());
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };

        assert_eq!(run(&["whoami"]), "-A whoami");
        assert_eq!(run(&["-u", "root", "whoami"]), "-A -u root whoami");
        assert_eq!(run(&["-k", "whoami"]), "-A -k whoami");
        assert_eq!(run(&["-n", "whoami"]), "-n whoami");
        assert_eq!(run(&["-kn", "whoami"]), "-kn whoami");
        assert_eq!(run(&["-S", "whoami"]), "-S whoami");
        assert_eq!(run(&["-A", "whoami"]), "-A whoami");
        assert_eq!(run(&["-h"]), "-h");
        assert_eq!(run(&["-V"]), "-V");
        assert_eq!(run(&["-K"]), "-K");
        // Flags after the command belong to the target command, not sudo.
        assert_eq!(run(&["ls", "-n"]), "-A ls -n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn direct_caller_without_sudo_parent_is_rejected() {
        let dir = std::env::temp_dir().join(format!(
            "axo-ambient-reject-{}-{}",
            std::process::id(),
            generate_token().unwrap()[..8].to_owned()
        ));
        fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("askpass.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        let token = generate_token().unwrap();

        let current_exe = std::env::current_exe().unwrap();
        let policy = PeerPolicy::RealSudo {
            expected_helper: current_exe,
        };

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            accept_and_verify(stream, &policy).await
        });

        let mut client = UnixStream::connect(&sock).await.unwrap();
        let hello = serde_json::to_string(&ClientHello {
            token,
            prompt: "Password:".into(),
        })
        .unwrap();
        client.write_all(hello.as_bytes()).await.unwrap();
        client.write_all(b"\n").await.unwrap();

        let mut reply = [0u8; 1];
        let n = client.read(&mut reply).await.unwrap();
        assert!(n == 0 || reply[0] == REPLY_REFUSED);

        let err = server.await.unwrap().err().expect("must reject non-sudo");
        // Either stdout is not a pipe/socket (test runner stdout) or parent is not /usr/bin/sudo.
        assert!(matches!(
            err,
            RejectReason::StdoutNotPipeOrSocket | RejectReason::NotSudoParent
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn fixture_parent_round_trips_approve_and_refuse() {
        let dir = std::env::temp_dir().join(format!(
            "axo-ambient-ok-{}-{}",
            std::process::id(),
            &generate_token().unwrap()[..8]
        ));
        fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("askpass.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        let token = generate_token().unwrap();

        // Resolve python3's actual runtime binary (on macOS, python3 stubs re-exec Python.app).
        let probe = Command::new("python3")
            .args([
                "-c",
                "import ctypes, os, sys; \
                 (lambda p: print(p))(os.readlink('/proc/self/exe') if sys.platform.startswith('linux') \
                 else (lambda b, l: (l.proc_pidpath(os.getpid(), b, 4096), b.value.decode())[1])(ctypes.create_string_buffer(4096), ctypes.CDLL('/usr/lib/libSystem.B.dylib')))",
            ])
            .output();
        let Ok(probe) = probe else {
            let _ = fs::remove_dir_all(&dir);
            return;
        };
        if !probe.status.success() {
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        let python = PathBuf::from(String::from_utf8(probe.stdout).unwrap().trim());
        let policy = PeerPolicy::TestFixture {
            expected_helper: python.clone(),
            expected_parent_pid: std::process::id(),
        };

        let expected_token = token.clone();
        let server = tokio::spawn(async move {
            // Connection 1: approve.
            let (stream, _) = listener.accept().await.unwrap();
            let req = accept_and_verify(stream, &policy).await.unwrap();
            assert_eq!(req.token, expected_token);
            let pw = Password::parse(Zeroizing::new("synthetic-test-secret".into())).unwrap();
            req.approve(pw).await.unwrap();

            // Connection 2: refuse.
            let (stream, _) = listener.accept().await.unwrap();
            let req = accept_and_verify(stream, &policy).await.unwrap();
            req.refuse().await;
        });

        let script = r#"
import json, os, socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(os.environ["AXO_ASKPASS_SOCKET"])
s.sendall((json.dumps({"token": os.environ["AXO_ASKPASS_TOKEN"], "prompt": "Password:"}) + "\n").encode())
data = s.recv(512)
if data and data[0] == 1:
    sys.stdout.buffer.write(data[1:])
    sys.stdout.buffer.flush()
    sys.exit(0)
sys.exit(1)
"#;
        let run_client = |python: PathBuf, sock: PathBuf, token: String| {
            tokio::task::spawn_blocking(move || {
                Command::new(&python)
                    .args(["-c", script])
                    .env(SOCKET_ENV, &sock)
                    .env(TOKEN_ENV, &token)
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .output()
                    .unwrap()
            })
        };

        let out_ok = run_client(python.clone(), sock.clone(), token.clone())
            .await
            .unwrap();
        assert!(
            out_ok.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&out_ok.stderr)
        );
        assert_eq!(out_ok.stdout, b"synthetic-test-secret\n");

        let out_refused = run_client(python, sock, token).await.unwrap();
        assert!(!out_refused.status.success());
        assert!(out_refused.stdout.is_empty());

        server.await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }
}
