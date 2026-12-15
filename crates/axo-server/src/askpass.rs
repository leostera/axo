//! Ambient kernel-verified `SUDO_ASKPASS` server for Axo sessions.
//!
//! When an agent or terminal command inside a Session unexpectedly runs `sudo`, our `PATH` shim
//! passes `-A` with `SUDO_ASKPASS=<bundle>/axo-askpass` and `AXO_ASKPASS_SOCKET=<server>/askpass.sock`.
//! `axod` verifies the peer executable + root setuid `/usr/bin/sudo` parent via OS kernel APIs,
//! raises a sealed `InputRequest` elicitation in the Session, and hands the zeroized password once
//! over the private Unix socket directly to `axo-askpass` → `/usr/bin/sudo`'s pipe.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axo_protocol::SessionId;
use axo_protocol::elicitation::{
    Asker, ElicitationAction, InputField, InputFieldKind, InputRequest,
};
use axo_sudo::Password;
use axo_sudo::ambient::{
    ORIG_ZDOTDIR_ENV, PeerPolicy, SHIMS_DIR_ENV, SOCKET_ENV, Shims, TOKEN_ENV, accept_and_verify,
    ensure_shims, generate_token,
};
use tokio::net::UnixListener;
use tokio::sync::Semaphore;

use crate::core::{Core, lock};

const ASKPASS_SOCKET_FILE: &str = "askpass.sock";
const ASKPASS_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_CONCURRENT_PROMPTS: usize = 4;

#[derive(Default)]
struct Tokens {
    by_token: HashMap<String, SessionId>,
    by_session: HashMap<SessionId, String>,
}

/// Shared askpass configuration and per-session token registry owned by `Core`.
pub(crate) struct Askpass {
    socket_path: PathBuf,
    helper_path: PathBuf,
    shims: Shims,
    tokens: Mutex<Tokens>,
    listener: Mutex<Option<std::os::unix::net::UnixListener>>,
}

impl Askpass {
    /// Prepares `<server_dir>/shims`, locates sibling `axo-askpass`, and binds `askpass.sock`.
    /// Returns `None` if `axo-askpass` is not installed beside `axod` (e.g. unit-test binaries).
    pub(crate) fn prepare(server_directory: &Path) -> Option<Self> {
        let helper_path = find_askpass_helper()?;
        let socket_path = server_directory.join(ASKPASS_SOCKET_FILE);
        if socket_path.as_os_str().as_bytes().len() > crate::MAX_SOCKET_PATH_BYTES {
            log::warn!("event=askpass.unavailable reason=socket_path_too_long");
            return None;
        }
        let shims = match ensure_shims(server_directory) {
            Ok(shims) => shims,
            Err(error) => {
                log::warn!("event=askpass.unavailable reason=shims_failed error={error}");
                return None;
            }
        };
        if let Err(error) = remove_stale_askpass_socket(&socket_path) {
            log::warn!("event=askpass.unavailable reason=stale_socket error={error}");
            return None;
        }
        let listener = match std::os::unix::net::UnixListener::bind(&socket_path) {
            Ok(listener) => listener,
            Err(error) => {
                log::warn!("event=askpass.unavailable reason=bind_failed error={error}");
                return None;
            }
        };
        if let Err(error) = fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600)) {
            log::warn!("event=askpass.unavailable reason=chmod_failed error={error}");
            let _ = fs::remove_file(&socket_path);
            return None;
        }
        if let Err(error) = listener.set_nonblocking(true) {
            log::warn!("event=askpass.unavailable reason=nonblocking_failed error={error}");
            let _ = fs::remove_file(&socket_path);
            return None;
        }

        log::info!(
            "event=askpass.prepared helper={} shims={}",
            helper_path.display(),
            shims.dir.display()
        );
        Some(Self {
            socket_path,
            helper_path,
            shims,
            tokens: Mutex::default(),
            listener: Mutex::new(Some(listener)),
        })
    }

    /// Environment variables to inject into a Session's agent or shell process.
    pub(crate) fn env_for(
        &self,
        session_id: SessionId,
        shell: Option<&Path>,
    ) -> Vec<(&'static str, PathBuf)> {
        let Some(token) = self.token_for(session_id) else {
            return Vec::new();
        };
        let mut env = vec![
            ("SUDO_ASKPASS", self.helper_path.clone()),
            (SOCKET_ENV, self.socket_path.clone()),
            (TOKEN_ENV, PathBuf::from(token)),
            (SHIMS_DIR_ENV, self.shims.dir.clone()),
            ("PATH", prepend_path(&self.shims.dir)),
        ];
        if let (Some(shell_path), Some(zdotdir)) = (shell, &self.shims.zdotdir)
            && is_zsh(shell_path)
        {
            if let Some(orig) = std::env::var_os("ZDOTDIR") {
                env.push((ORIG_ZDOTDIR_ENV, PathBuf::from(orig)));
            }
            env.push(("ZDOTDIR", zdotdir.clone()));
        }
        env
    }

    /// Revokes a Session's askpass token when the Session closes or is archived.
    pub(crate) fn revoke(&self, session_id: SessionId) {
        let mut tokens = lock(&self.tokens);
        if let Some(token) = tokens.by_session.remove(&session_id) {
            tokens.by_token.remove(&token);
        }
    }

    fn token_for(&self, session_id: SessionId) -> Option<String> {
        let mut tokens = lock(&self.tokens);
        if let Some(existing) = tokens.by_session.get(&session_id) {
            return Some(existing.clone());
        }
        let token = generate_token().ok()?;
        tokens.by_session.insert(session_id, token.clone());
        tokens.by_token.insert(token.clone(), session_id);
        Some(token)
    }

    fn session_for(&self, token: &str) -> Option<SessionId> {
        lock(&self.tokens).by_token.get(token).copied()
    }

    fn take_listener(&self) -> Option<std::os::unix::net::UnixListener> {
        lock(&self.listener).take()
    }

    pub(crate) fn remove_socket(&self) {
        let _ = fs::remove_file(&self.socket_path);
    }
}

/// Starts the background accept loop on `askpass.sock` if askpass was prepared.
pub(crate) fn listen(core: &Arc<Core>, stop: axo_ipc::Stop) {
    let Some(askpass) = &core.askpass else {
        return;
    };
    let Some(std_listener) = askpass.take_listener() else {
        return;
    };
    let listener = match UnixListener::from_std(std_listener) {
        Ok(listener) => listener,
        Err(error) => {
            log::warn!("event=askpass.listen_failed error={error}");
            return;
        }
    };
    let policy = PeerPolicy::RealSudo {
        expected_helper: askpass.helper_path.clone(),
    };
    let core = Arc::clone(core);
    let permits = Arc::new(Semaphore::new(MAX_CONCURRENT_PROMPTS));
    tokio::spawn(async move {
        let mut stopped = std::pin::pin!(stop.stopped());
        loop {
            tokio::select! {
                _ = &mut stopped => break,
                accepted = listener.accept() => {
                    let (stream, _) = match accepted {
                        Ok(pair) => pair,
                        Err(error) => {
                            log::warn!("event=askpass.accept_failed error={error}");
                            continue;
                        }
                    };
                    let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                        log::warn!("event=askpass.rejected reason=busy");
                        continue;
                    };
                    let core = Arc::clone(&core);
                    let policy = policy.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        handle_connection(core, stream, policy).await;
                    });
                }
            }
        }
        if let Some(askpass) = &core.askpass {
            askpass.remove_socket();
        }
    });
}

async fn handle_connection(core: Arc<Core>, stream: tokio::net::UnixStream, policy: PeerPolicy) {
    let mut request = match accept_and_verify(stream, &policy).await {
        Ok(req) => req,
        Err(reason) => {
            log::warn!("event=askpass.rejected reason={reason:?}");
            return;
        }
    };

    let Some(askpass) = &core.askpass else {
        request.refuse().await;
        return;
    };
    let Some(session_id) = askpass.session_for(&request.token) else {
        log::warn!("event=askpass.rejected reason=unknown_token");
        request.refuse().await;
        return;
    };
    if !core.catalog.contains(session_id) {
        log::warn!("event=askpass.rejected session_id={session_id} reason=session_closed");
        request.refuse().await;
        return;
    }

    let Some(key) = core.input_keys.get().await else {
        log::warn!("event=askpass.rejected session_id={session_id} reason=no_input_key");
        request.refuse().await;
        return;
    };

    let message = request.verified.elicitation_message();
    let input = InputRequest {
        app: "sudo".into(),
        window: request.verified.command.clone(),
        origin: None,
        fields: vec![InputField {
            id: "f0".into(),
            label: "Password".into(),
            kind: InputFieldKind::Password,
        }],
        submit: Some("Authenticate sudo".into()),
        key: key.public_key(),
    };

    log::info!(
        "event=askpass.requested session_id={session_id} sudo_pid={}",
        request.verified.sudo_pid
    );

    let ask = core.ask_with(
        session_id,
        &message,
        Asker::ComputerUse,
        Some(input),
        ASKPASS_TIMEOUT,
    );
    tokio::pin!(ask);

    let answer = tokio::select! {
        biased;
        _ = request.wait_disconnected() => {
            log::info!("event=askpass.cancelled session_id={session_id} reason=helper_disconnected");
            return;
        }
        result = &mut ask => result,
    };

    match answer {
        Ok(answer) => match answer.outcome.action {
            ElicitationAction::Accept => {
                let password = answer
                    .values
                    .and_then(|mut values| {
                        if values.len() == 1 {
                            values.remove("f0")
                        } else {
                            None
                        }
                    })
                    .and_then(|raw| Password::parse(raw).ok());
                if let Some(password) = password {
                    let delivered = request.approve(password).await.is_ok();
                    log::info!(
                        "event=askpass.resolved session_id={session_id} outcome=accept delivered={delivered}"
                    );
                } else {
                    log::warn!(
                        "event=askpass.resolved session_id={session_id} outcome=invalid_password"
                    );
                    request.refuse().await;
                }
            }
            ElicitationAction::Decline => {
                log::info!("event=askpass.resolved session_id={session_id} outcome=decline");
                request.refuse().await;
            }
            ElicitationAction::Cancel => {
                log::info!("event=askpass.resolved session_id={session_id} outcome=cancel");
                request.refuse().await;
            }
        },
        Err(_) => {
            log::warn!("event=askpass.resolved session_id={session_id} outcome=question_error");
            request.refuse().await;
        }
    }
}

fn find_askpass_helper() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let candidate = exe.parent()?.join("axo-askpass");
    let meta = fs::metadata(&candidate).ok()?;
    if meta.is_file() && meta.mode() & 0o111 != 0 {
        Some(candidate)
    } else {
        log::info!(
            "event=askpass.unavailable reason=helper_not_found path={}",
            candidate.display()
        );
        None
    }
}

fn remove_stale_askpass_socket(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_socket() => fs::remove_file(path),
        Ok(_) => Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "refusing to replace non-socket askpass path",
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn prepend_path(shims_dir: &Path) -> PathBuf {
    let mut joined = OsString::from(shims_dir.as_os_str());
    if let Some(current) = std::env::var_os("PATH")
        && !current.is_empty()
    {
        for entry in std::env::split_paths(&current) {
            if entry != shims_dir {
                joined.push(":");
                joined.push(entry.as_os_str());
            }
        }
    }
    PathBuf::from(joined)
}

fn is_zsh(shell: &Path) -> bool {
    shell.file_name() == Some(OsStr::new("zsh"))
}
