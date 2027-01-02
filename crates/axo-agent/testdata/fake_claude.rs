// fake_claude drives a Unix PTY, so it is only built on Unix.
#[cfg(unix)]
include!("fake_claude_unix.rs");

#[cfg(not(unix))]
fn main() {
    eprintln!("fake_claude is a Unix-only test fixture");
    std::process::exit(2);
}
