//! Test-only shell/session leader. It never adjusts termios, so it cannot hide CLI cleanup bugs.
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, Stdio};
fn main() {
    let mut arguments = std::env::args_os().skip(1);
    let cli = arguments.next().expect("CLI binary");
    let receipt = std::path::PathBuf::from(arguments.next().expect("receipt prefix"));
    // Prime the terminal's kernel classification before capturing the shared stdio flags.
    unsafe {
        libc::isatty(0);
        libc::isatty(1);
        libc::isatty(2);
    }
    std::fs::write(
        receipt.with_extension("flags"),
        unsafe { libc::fcntl(0, libc::F_GETFL) }.to_string(),
    )
    .unwrap();
    let mut command = Command::new(cli);
    command
        .args(arguments)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    // SAFETY: only async-signal-safe job-control syscalls run between fork and exec.
    unsafe {
        command.pre_exec(|| {
            if libc::setpgid(0, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            let original = libc::signal(libc::SIGTTOU, libc::SIG_IGN);
            let result = libc::tcsetpgrp(0, libc::getpgrp());
            libc::signal(libc::SIGTTOU, original);
            if result < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn().expect("CLI spawn");
    std::fs::write(receipt.with_extension("pid"), child.id().to_string()).unwrap();
    let status = child.wait().expect("CLI exit");
    std::fs::write(
        receipt.with_extension("status"),
        status.into_raw().to_string(),
    )
    .unwrap();
    // Keep the controlling terminal alive while the parent inspects the untouched termios.
    loop {
        std::thread::park_timeout(std::time::Duration::from_secs(1));
    }
}
