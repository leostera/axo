//! A bounded, local-only Session selector. Selecting never creates, wakes or authorizes one.
use super::{ENTER, Failure, Terminal, read, write};
use axo_protocol::{SessionId, SessionRecord};
use std::{collections::VecDeque, os::fd::AsRawFd, time::Duration};
use tokio::{
    io::unix::AsyncFd,
    signal::unix::{SignalKind, signal},
};

const QUERY_BYTES: usize = 512;

fn score(haystack: &str, needle: &str) -> Option<usize> {
    let mut at = 0;
    let mut cost = 0;
    let haystack: Vec<_> = haystack.chars().collect();
    for wanted in needle.chars() {
        let gap = haystack[at..].iter().position(|c| *c == wanted)?;
        cost += gap;
        at += gap + 1;
    }
    Some(cost)
}

fn ranked(sessions: &[SessionRecord], query: &str) -> Vec<usize> {
    let query = query.to_lowercase();
    let mut found: Vec<_> = sessions
        .iter()
        .enumerate()
        .filter_map(|(index, s)| {
            let text = format!(
                "{} {} {} {}",
                s.manual_name.as_deref().unwrap_or(""),
                s.name,
                s.id,
                s.folder.display()
            )
            .to_lowercase();
            let rank = query
                .split_whitespace()
                .try_fold(0, |sum, word| score(&text, word).map(|s| sum + s))?;
            Some((index, rank))
        })
        .collect();
    found.sort_by(|(a, x), (b, y)| {
        x.cmp(y)
            .then_with(|| sessions[*b].created_at.cmp(&sessions[*a].created_at))
            .then_with(|| {
                sessions[*a]
                    .id
                    .to_string()
                    .cmp(&sessions[*b].id.to_string())
            })
    });
    found.into_iter().map(|(i, _)| i).collect()
}

#[derive(Default)]
struct Picker {
    query: String,
    selected: usize,
    utf8: Vec<u8>,
    escape: Vec<u8>,
    pasting: bool,
}
enum Action {
    Changed,
    Accept,
    Cancel,
}
impl Picker {
    fn feed(&mut self, bytes: &[u8], count: usize) -> Action {
        for &byte in bytes {
            if !self.escape.is_empty() {
                self.escape.push(byte);
                match self.escape.as_slice() {
                    b"\x1b[A" => {
                        self.selected = self.selected.saturating_sub(1);
                        self.escape.clear();
                    }
                    b"\x1b[B" => {
                        self.selected = (self.selected + 1).min(count.saturating_sub(1));
                        self.escape.clear();
                    }
                    b"\x1b[200~" => {
                        self.pasting = true;
                        self.escape.clear();
                    }
                    b"\x1b[201~" => {
                        self.pasting = false;
                        self.escape.clear();
                    }
                    pending
                        if [b"\x1b[A".as_slice(), b"\x1b[B", b"\x1b[200~", b"\x1b[201~"]
                            .iter()
                            .any(|s| s.starts_with(pending)) => {}
                    _ => self.escape.clear(),
                }
                continue;
            }
            match byte {
                0x1b => self.escape.push(byte),
                3 | 4 => return Action::Cancel,
                b'\r' | b'\n' if !self.pasting => return Action::Accept,
                0x7f | 8 if !self.pasting => {
                    self.utf8.clear();
                    self.query.pop();
                    self.selected = 0;
                }
                0..=31 | 0x7f => {}
                _ => {
                    self.utf8.push(byte);
                    match std::str::from_utf8(&self.utf8) {
                        Ok(text) => {
                            if self.query.len() + text.len() <= QUERY_BYTES {
                                self.query.push_str(text);
                            }
                            self.utf8.clear();
                            self.selected = 0;
                        }
                        Err(error) if error.error_len().is_none() && self.utf8.len() < 4 => {}
                        Err(_) => self.utf8.clear(),
                    }
                }
            }
        }
        Action::Changed
    }
}

// Untrusted names/folders may never insert terminal control sequences or extra screen rows.
fn line(text: &str, width: usize) -> String {
    let mut result = String::new();
    let mut used = 0;
    for c in text.chars() {
        let c = if c.is_control() { ' ' } else { c };
        let cells = if c.is_ascii() { 1 } else { 2 };
        if used + cells > width {
            break;
        }
        result.push(c);
        used += cells;
    }
    result
}

fn frame(
    picker: &Picker,
    sessions: &[SessionRecord],
    found: &[usize],
    size: axo_pty::process::WindowSize,
) -> Vec<u8> {
    let rows = usize::from(size.rows());
    let width = usize::from(size.columns()).saturating_sub(1);
    let visible = rows.saturating_sub(4).min(12).max(1);
    let first = picker.selected.saturating_sub(visible - 1);
    let mut lines = vec![
        "Attach to an open Session".to_owned(),
        format!("Search: {}", picker.query),
    ];
    for (position, &i) in found.iter().enumerate().skip(first).take(visible) {
        let s = &sessions[i];
        let name = s
            .manual_name
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&s.name);
        lines.push(format!(
            "{} {:.8}  {}  {}",
            if position == picker.selected {
                ">"
            } else {
                " "
            },
            s.id.to_string(),
            name,
            s.folder.display()
        ));
    }
    if found.is_empty() {
        lines.push("No matching Sessions".into());
    }
    lines.push("Enter attach | arrows choose | Esc/Ctrl-C cancel".into());
    if let Some(&i) = found.get(picker.selected) {
        lines.push(format!("Session {}", sessions[i].id));
    }
    let mut bytes = b"\x1b[H\x1b[2J".to_vec();
    for text in lines.iter().take(rows) {
        bytes.extend_from_slice(line(text, width).as_bytes());
        bytes.extend_from_slice(b"\r\n");
    }
    bytes
}

pub(super) async fn choose(
    terminal: &mut Terminal,
    sessions: &[SessionRecord],
) -> Result<SessionId, Failure> {
    if sessions.is_empty() {
        return Err(Failure {
            code: 4,
            message: "no open Sessions; run axo to create one in this folder".into(),
        });
    }
    terminal.enter()?;
    let result = choose_raw(terminal, sessions).await;
    terminal.restore();
    result
}

async fn choose_raw(
    terminal: &mut Terminal,
    sessions: &[SessionRecord],
) -> Result<SessionId, Failure> {
    // SAFETY: this independent nonblocking TTY file remains owned through registration.
    let tty =
        unsafe { AsyncFd::register(terminal.file.try_clone()?) }.map_err(std::io::Error::from)?;
    let mut hup = signal(SignalKind::hangup())?;
    let mut term = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut suspend = signal(SignalKind::from_raw(libc::SIGTSTP))?;
    let mut winch = signal(SignalKind::window_change())?;
    let mut picker = Picker::default();
    let mut found = ranked(sessions, "");
    let mut output: VecDeque<u8> = ENTER
        .iter()
        .copied()
        .chain(b"\x1b[?2004h".iter().copied())
        .collect();
    let mut pending = Some(frame(&picker, sessions, &found, terminal.size()?));
    let mut escape_deadline = tokio::time::Instant::now();
    let mut scratch = [0; 1024];
    loop {
        if output.is_empty() {
            if let Some(next) = pending.take() {
                output.extend(next);
            }
        }
        tokio::select! {
            _ = hup.recv() => return Err(cancelled()),
            _ = term.recv() => return Err(cancelled()),
            _ = interrupt.recv() => return Err(cancelled()),
            _ = suspend.recv() => {
                terminal.restore();
                // Stop only this CLI; preserve the selected ID and query across fg.
                unsafe { libc::raise(libc::SIGSTOP); }
                terminal.enter()?;
                output.clear(); output.extend(ENTER); output.extend(b"\x1b[?2004h");
                pending = Some(frame(&picker, sessions, &found, terminal.size()?));
            },
            _ = winch.recv() => pending = Some(frame(&picker, sessions, &found, terminal.size()?)),
            _ = tokio::time::sleep_until(escape_deadline), if picker.escape == b"\x1b" => return Err(cancelled()),
            ready = tty.readable() => {
                let mut ready = ready?;
                match ready.try_io(|fd| read(fd.get_ref().as_raw_fd(), &mut scratch)) {
                    Ok(Ok(0)) => return Err(cancelled()),
                    Ok(Ok(n)) => {
                        match picker.feed(&scratch[..n], found.len()) {
                            Action::Cancel => return Err(cancelled()),
                            Action::Accept => {
                                found = ranked(sessions, &picker.query);
                                picker.selected = picker.selected.min(found.len().saturating_sub(1));
                                if let Some(&i) = found.get(picker.selected) { return Ok(sessions[i].id); }
                            },
                            Action::Changed => {},
                        }
                        found = ranked(sessions, &picker.query);
                        picker.selected = picker.selected.min(found.len().saturating_sub(1));
                        escape_deadline = tokio::time::Instant::now() + Duration::from_millis(100);
                        pending = Some(frame(&picker, sessions, &found, terminal.size()?));
                    },
                    Ok(Err(error)) => return Err(error.into()), Err(_) => {},
                }
            },
            ready = tty.writable(), if !output.is_empty() => {
                let mut ready = ready?;
                match ready.try_io(|fd| write(fd.get_ref().as_raw_fd(), output.as_slices().0)) {
                    Ok(Ok(n)) => { output.drain(..n); },
                    Ok(Err(error)) => return Err(error.into()), Err(_) => {},
                }
            },
        }
    }
}
fn cancelled() -> Failure {
    Failure {
        code: 130,
        message: "Session selection cancelled; no Session was created or attached".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn record(n: u128, name: &str, folder: &str, created: i64) -> SessionRecord {
        serde_json::from_value(serde_json::json!({"id":SessionId::from_u128(n),"name":name,"folder":folder,"createdAt":created,"status":"ready","shells":[],"layout":null})).unwrap()
    }
    #[test]
    fn empty_query_shows_recently_created_first_without_consuming_global_focus() {
        let a = record(1, "old", "/project", 10);
        let b = record(2, "new", "/project", 20);
        assert_eq!(ranked(&[a, b], ""), [1, 0]);
    }
    #[test]
    fn fuzzy_search_matches_names_ids_and_folder_and_keeps_identity() {
        let a = record(1, "database migration", "/work/db", 10);
        let b = record(2, "Frontend", "/work/web", 20);
        assert_eq!(ranked(&[a, b], "dBmIg"), [0]);
        assert!(score("abc", "abcd").is_none());
        assert_eq!(line("hello\x1b[31m\nworld", 100), "hello [31m world");
    }
    #[test]
    fn fragmented_arrows_unicode_backspace_and_paste_do_not_accept_accidentally() {
        let mut p = Picker::default();
        p.feed(b"\x1b[", 4);
        p.feed(b"B", 4);
        assert_eq!(p.selected, 1);
        p.feed(&[0xc3], 4);
        p.feed(&[0xa9], 4);
        assert_eq!(p.query, "é");
        p.feed(b"\x7f", 4);
        assert!(p.query.is_empty());
        assert!(matches!(
            p.feed(b"\x1b[200~hello\rworld\x1b[201~", 4),
            Action::Changed
        ));
        assert_eq!(p.query, "helloworld");
    }
}
