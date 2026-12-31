//! Launching Pi for a Session.

use std::fs;
use std::io;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use axo_pty::process::{self, PtyProcess, WindowSize};

use crate::pi::{BridgeSocketPath, SocketCleanup};
use crate::process::ProcessIdentity;
use crate::{AgentCommand, WriterLock};
use axo_pty::lifeline::{LIFELINE_FD, Lifeline};

/// How long a stopped Pi gets before SIGKILL. On SIGTERM/SIGHUP Pi disposes its runtime (the
/// pi-axo extension closes and unlinks its bridge socket), then drains terminal input for up to
/// a second before exiting; a shell's half second would kill it partway and strand the socket.
pub const STOP_GRACE: Duration = Duration::from_secs(3);

/// Everything a Pi launch needs, borrowed from the caller's request.
pub struct PiLaunch<'a> {
    pub agent_command: &'a AgentCommand,
    pub initial_pwd: &'a Path,
    pub session_file: &'a Path,
    pub bridge_socket: &'a BridgeSocketPath,
    pub session_uuid: &'a str,
    pub pane_id: &'a str,
    pub home: &'a Path,
    /// Optional default `(provider, model)` passed on brand-new sessions when `agent_command`
    /// does not already specify `--provider` or `--model`.
    pub default_model: Option<(&'a str, &'a str)>,
    /// Extra environment, such as the app's bundled terminal resources.
    pub environment: &'a [(&'static str, PathBuf)],
    /// Pi exits when it ends (RFD0041).
    pub lifeline: &'a Lifeline,
}

fn has_model_or_provider_flag(arguments: &[String]) -> bool {
    arguments.iter().any(|arg| {
        matches!(arg.as_str(), "--provider" | "--model")
            || arg.starts_with("--provider=")
            || arg.starts_with("--model=")
    })
}

/// Model/provider flags to append for a brand-new Session when Axo Cloud is the host default.
/// Never overrides flags the configured agent command already carries.
fn pi_model_arguments(
    arguments: &[String],
    default_model: Option<(&str, &str)>,
) -> Vec<String> {
    match default_model {
        Some((provider, model)) if !has_model_or_provider_flag(arguments) => vec![
            "--provider".to_owned(),
            provider.to_owned(),
            "--model".to_owned(),
            model.to_owned(),
        ],
        _ => Vec::new(),
    }
}

/// A launched Pi and the writer lock it inherited.
pub struct PiProcess {
    pub pty: PtyProcess,
    pub writer_lock: WriterLock,
    /// Who this Pi is, to be killed by a later axod if it ever outlives this one.
    pub identity: Option<ProcessIdentity>,
    /// What was found at the bridge socket path before launching.
    pub socket_cleanup: SocketCleanup,
}

/// Starts Pi on a PTY. Pi inherits `writer_lock` and the lifeline (and only them), so the lock
/// is held for as long as this Pi lives, and Pi lives no longer than axod.
pub fn spawn(
    launch: &PiLaunch<'_>,
    writer_lock: WriterLock,
    bridge_token: &str,
    size: WindowSize,
) -> io::Result<PiProcess> {
    let socket_cleanup = launch.bridge_socket.remove_abandoned(&writer_lock)?;
    let extension = resolve_extension_path()?;
    let command_line = launch.agent_command.command();
    let executable = resolve_executable(&command_line.executable)?;
    let mut command = Command::new(executable);
    command.args(&command_line.arguments);
    command.args(pi_model_arguments(&command_line.arguments, launch.default_model));
    command
        .arg("--session")
        .arg(launch.session_file)
        .arg("--extension")
        .arg(extension);
    command
        .current_dir(launch.initial_pwd)
        .env("HOME", launch.home)
        .env("PWD", launch.initial_pwd)
        .env("TERM", "xterm-ghostty")
        .env("AXO_SESSION_ID", launch.session_uuid)
        .env("AXO_PANE_ID", launch.pane_id)
        .env("AXO_PI_SESSION_FILE", launch.session_file)
        .env("AXO_PI_BRIDGE_SOCKET", launch.bridge_socket.as_path())
        .env("AXO_PI_BRIDGE_TOKEN", bridge_token)
        .env(LIFELINE_FD, launch.lifeline.reader().to_string());
    for (name, value) in launch.environment {
        command.env(name, value);
    }
    // The parent's copies stay close-on-exec so concurrent launches never leak them.
    let pty = process::spawn(
        command,
        size,
        &[writer_lock.as_raw_fd(), launch.lifeline.reader()],
    )?;
    let identity = ProcessIdentity::of(pty.child.id());
    Ok(PiProcess {
        pty,
        writer_lock,
        identity,
        socket_cleanup,
    })
}

/// Another Mac's Session, drawn by a Pi on this Mac that only shows it and sends what is typed
/// (RFD0024, RFD0026): Pi with pi-axo in remote mode. pi-axo draws views of this Mac's copy and
/// plays the other Mac's turns through its own provider; no tool runs and no model is called.
pub struct RemoteViewLaunch<'a> {
    pub agent_command: &'a AgentCommand,
    pub initial_pwd: &'a Path,
    pub home: &'a Path,
    pub host_id: &'a str,
    pub host_label: &'a str,
    pub session_id: &'a str,
    /// Extra environment: the terminal resources and `AXO_SOCKET`, which pi-axo calls.
    pub environment: &'a [(&'static str, PathBuf)],
    pub lifeline: &'a Lifeline,
}

/// Starts a remote view on a PTY. Pi's exit ends the pane.
pub fn spawn_remote_view(
    launch: &RemoteViewLaunch<'_>,
    size: WindowSize,
) -> io::Result<PtyProcess> {
    let extension = resolve_extension_path()?;
    let command_line = launch.agent_command.command();
    let executable = resolve_executable(&command_line.executable)?;
    let mut command = Command::new(executable);
    command
        .args(&command_line.arguments)
        // None of this Mac's extensions, MCP servers, skills or prompt templates: only pi-axo,
        // whose proxies replace Pi's tools by name and run nothing here. `--no-tools` would hide
        // those proxies too. Pi starts on no file; pi-axo opens views of the copy.
        .args([
            "--no-session",
            "--no-extensions",
            "--no-mcp",
            "--no-skills",
            "--no-prompt-templates",
        ])
        .arg("--extension")
        .arg(extension)
        .current_dir(launch.initial_pwd)
        .env("HOME", launch.home)
        .env("PWD", launch.initial_pwd)
        .env("TERM", "xterm-ghostty")
        // A pane that only shows another Mac's Session has no business checking for updates.
        .env("PI_OFFLINE", "1")
        .env("PI_SKIP_VERSION_CHECK", "1")
        .env("AXO_REMOTE_HOST_ID", launch.host_id)
        .env("AXO_REMOTE_HOST_LABEL", launch.host_label)
        .env("AXO_REMOTE_SESSION_ID", launch.session_id)
        .env_remove("AXO_SESSION_ID")
        .env_remove("AXO_PI_BRIDGE_SOCKET")
        .env(LIFELINE_FD, launch.lifeline.reader().to_string());
    for (name, value) in launch.environment {
        command.env(name, value);
    }
    process::spawn(command, size, &[launch.lifeline.reader()])
}

/// Read-only check of the same local command and extension resolved again at launch.
pub fn check_launch_paths(agent_command: &AgentCommand) -> io::Result<()> {
    resolve_executable(&agent_command.command().executable)?;
    resolve_extension_path()?;
    Ok(())
}

fn resolve_executable(program: &str) -> io::Result<PathBuf> {
    axo_pty::command::resolve_executable(program, Some("AXO_PI_EXECUTABLE"), "agent")
}

fn resolve_extension_path() -> io::Result<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("AXO_PI_EXTENSION_PATH") {
        candidates.push(PathBuf::from(path));
    }
    if let Some(resources) = std::env::var_os("AXO_RESOURCES_DIR") {
        candidates.push(PathBuf::from(resources).join("AxoPi/index.js"));
    }
    #[cfg(target_os = "linux")]
    if let Ok(executable) = std::env::current_exe()
        && let Some(directory) = executable.parent()
    {
        candidates.push(directory.join("AxoPi/index.js"));
    }
    #[cfg(target_os = "macos")]
    if let Ok(executable) = std::env::current_exe()
        && let Some(contents_directory) = executable.parent().and_then(Path::parent)
    {
        candidates.push(contents_directory.join("Resources/AxoPi/index.js"));
    }
    let path = candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "bundled Pi Axo extension was not found",
            )
        })?;
    // Pi runs in its Session's folder, not Axod's cwd. Resolve relative resource
    // overrides before handing them across that process boundary.
    fs::canonicalize(path)
}

#[cfg(test)]
mod tests {
    use super::pi_model_arguments;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn axo_cloud_default_flags_apply_only_without_existing_model_or_provider_flags() {
        assert_eq!(
            pi_model_arguments(&args(&[]), Some(("axo-cloud", "axo-auto/automodel"))),
            args(&["--provider", "axo-cloud", "--model", "axo-auto/automodel"])
        );
        assert!(pi_model_arguments(&args(&[]), None).is_empty());
        for existing in [
            vec!["--model", "gpt-5"],
            vec!["--model=gpt-5"],
            vec!["--provider", "openai"],
            vec!["--provider=openai"],
        ] {
            assert!(
                pi_model_arguments(&args(&existing), Some(("axo-cloud", "axo-auto/automodel")))
                    .is_empty(),
                "{existing:?}"
            );
        }
    }
}
