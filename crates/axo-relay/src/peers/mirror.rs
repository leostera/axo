//! The copies on disk: one file per Session in its Mac's folder under `sessions/`, with a state
//! file saying how far it is valid.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::json;

/// Where a copy has got to, within one epoch of the cloud's.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopyState {
    pub epoch: u64,
    pub cursor: u64,
}

#[derive(Serialize, Deserialize)]
struct SavedState {
    #[serde(flatten)]
    copy: CopyState,
    account: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ClientRecord {
    pub cursor: u64,
    pub line: String,
}

/// Which copy: the Mac that owns the Session, and the Session.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Place {
    pub host_id: String,
    pub session_id: String,
}

impl Place {
    /// The place of a listed Session, if both parts are safe folder names.
    pub fn of(host_id: &str, session_id: &str) -> Option<Self> {
        [host_id, session_id]
            .iter()
            .all(|part| is_id(part))
            .then(|| Self {
                host_id: host_id.to_owned(),
                session_id: session_id.to_owned(),
            })
    }
}

/// Letters, digits and hyphens: an id, never `..` or a path.
fn is_id(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 64
        && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// An owned reader of a pinned copy: the header, then each record through the requested cursor.
/// Lines omit the terminating newline. A read error, including a missing or unterminated line,
/// is yielded once and ends the iterator.
#[derive(Debug)]
pub struct SnapshotLines {
    reader: BufReader<io::Take<File>>,
    // Number of lines left minus one; None means EOF or an error already yielded.
    remaining_cursor: Option<u64>,
}

impl SnapshotLines {
    /// Pin an open transcript at its current byte length. Never consume an append that
    /// arrived after validation, or an unterminated line at the snapshot boundary.
    pub fn pinned(file: File, cursor: u64) -> io::Result<Self> {
        let length = file.metadata()?.len();
        Ok(Self {
            reader: BufReader::new(file.take(length)),
            remaining_cursor: Some(cursor),
        })
    }
}

impl Iterator for SnapshotLines {
    type Item = io::Result<String>;

    fn next(&mut self) -> Option<Self::Item> {
        let cursor = self.remaining_cursor.take()?;
        let mut line = String::new();
        Some(match self.reader.read_line(&mut line) {
            Ok(_) if line.ends_with('\n') => {
                line.pop();
                self.remaining_cursor = cursor.checked_sub(1);
                Ok(line)
            }
            Ok(_) => Err(incomplete_copy()),
            Err(error) => Err(error),
        })
    }
}

impl std::iter::FusedIterator for SnapshotLines {}

/// The copies on disk, under `sessions/`.
pub struct Mirror {
    root: PathBuf,
    account: Option<String>,
    /// Copies checked against their state since this process started.
    checked: HashSet<Place>,
}

impl Mirror {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            account: None,
            checked: HashSet::new(),
        }
    }

    pub(super) fn scope(&mut self, account: &str) {
        if self.account.as_deref() != Some(account) {
            self.account = Some(account.to_owned());
            self.checked.clear();
        }
    }

    fn folder(&self, place: &Place) -> PathBuf {
        self.root.join(&place.host_id)
    }

    pub fn file(&self, place: &Place) -> PathBuf {
        self.folder(place)
            .join(format!("{}.jsonl", place.session_id))
    }

    fn state_file(&self, place: &Place) -> PathBuf {
        self.folder(place)
            .join(format!("{}.state.json", place.session_id))
    }

    /// `host.json` says which Mac a folder is, as this Mac's own folder does.
    pub fn describe_host(&self, host_id: &str, label: &str) -> io::Result<()> {
        if !is_id(host_id) {
            return Ok(());
        }
        let folder = self.root.join(host_id);
        fs::create_dir_all(&folder)?;
        let description = json!({ "hostId": host_id, "label": label });
        write_atomically(
            &folder.join("host.json"),
            &serde_json::to_vec_pretty(&description).map_err(io::Error::other)?,
        )
    }

    /// Deletes a copy: an archived Session no pane shows. The cloud holds it, and opening it
    /// fetches it again.
    pub fn forget(&mut self, place: &Place) -> io::Result<bool> {
        self.checked.remove(place);
        let transcript = removed(remove_transcript(&self.file(place)))?;
        let state = removed(fs::remove_file(self.state_file(place)))?;
        Ok(transcript || state)
    }

    /// Where the copy is, or None if there is no usable copy.
    pub fn state(&mut self, place: &Place) -> io::Result<Option<CopyState>> {
        let Ok(text) = fs::read_to_string(self.state_file(place)) else {
            return Ok(None);
        };
        let Ok(saved) = serde_json::from_str::<SavedState>(&text) else {
            return Ok(None);
        };
        if saved.account != self.account {
            return Ok(None);
        }
        let state = saved.copy;
        if !self.checked.contains(place) {
            // A crash between appending and saving the state leaves lines past the cursor.
            let path = self.file(place);
            let Ok(file) = File::open(&path) else {
                return Ok(None);
            };
            let mut reader = BufReader::new(file);
            let Ok(length) = prefix_len(&mut reader, state.cursor) else {
                return Ok(None);
            };
            if reader.get_ref().metadata()?.len() > length {
                replace_prefix(&path, reader, length)?;
            }
            self.checked.insert(place.clone());
        }
        Ok(Some(state))
    }

    /// The first records of a copy from nothing.
    pub fn start(
        &mut self,
        place: &Place,
        epoch: u64,
        header: &str,
        records: &[ClientRecord],
    ) -> io::Result<CopyState> {
        let header = one_line(header)?;
        fs::create_dir_all(self.folder(place))?;
        self.invalidate(place)?;
        replace_atomically(&self.file(place), |out| writeln!(out, "{header}"))?;
        let state = CopyState { epoch, cursor: 0 };
        self.save(place, state)?;
        self.checked.insert(place.clone());
        self.append(place, epoch, records)
    }

    /// Appends the records that follow the copy. Records it holds already are skipped; a gap or
    /// another epoch is refused, and the Session is opened again from the copy.
    pub fn append(
        &mut self,
        place: &Place,
        epoch: u64,
        records: &[ClientRecord],
    ) -> io::Result<CopyState> {
        let Some(mut state) = self.state(place)? else {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "no copy to append to",
            ));
        };
        if state.epoch != epoch {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "records of another epoch",
            ));
        }
        let fresh: Vec<&ClientRecord> = records
            .iter()
            .filter(|record| record.cursor > state.cursor)
            .collect();
        if fresh.is_empty() {
            return Ok(state);
        }
        let mut text = String::new();
        for (index, record) in fresh.iter().enumerate() {
            if record.cursor != state.cursor + 1 + index as u64 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "a gap in the records",
                ));
            }
            text.push_str(one_line(&record.line)?);
            text.push('\n');
        }
        self.checked.remove(place);
        let mut out = OpenOptions::new().append(true).open(self.file(place))?;
        out.write_all(text.as_bytes())?;
        out.sync_data()?;
        state.cursor += fresh.len() as u64;
        self.save(place, state)?;
        self.checked.insert(place.clone());
        Ok(state)
    }

    /// The source Mac rewrote history: keep the header and the first `keep` records.
    pub fn reset(&mut self, place: &Place, epoch: u64, keep: u64) -> io::Result<CopyState> {
        let Some(state) = self.state(place)? else {
            return Err(io::Error::new(io::ErrorKind::NotFound, "no copy to reset"));
        };
        let keep = keep.min(state.cursor);
        self.invalidate(place)?;
        let path = self.file(place);
        let mut reader = BufReader::new(File::open(&path)?);
        let length = prefix_len(&mut reader, keep)?;
        replace_prefix(&path, reader, length)?;
        let state = CopyState {
            epoch,
            cursor: keep,
        };
        self.save(place, state)?;
        self.checked.insert(place.clone());
        Ok(state)
    }

    // A failed rewrite must not leave an old epoch pointing at any of the new bytes.
    fn invalidate(&mut self, place: &Place) -> io::Result<()> {
        self.checked.remove(place);
        match fs::remove_file(self.state_file(place)) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            outcome => outcome,
        }
    }

    /// Pin a committed prefix on the follower, serialized with all mirror mutations.
    /// Confirm the requested epoch and head in the listing and call this inside
    /// [`super::PeerLive::inspect`], then consume the returned iterator outside the inspection.
    /// No transcript lines are read until iteration.
    pub fn snapshot(&self, place: &Place, at: CopyState) -> io::Result<SnapshotLines> {
        let saved: SavedState =
            serde_json::from_slice(&fs::read(self.state_file(place))?).map_err(io::Error::other)?;
        if saved.account != self.account
            || saved.copy.epoch != at.epoch
            || saved.copy.cursor < at.cursor
        {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Copy has not reached the requested snapshot",
            ));
        }
        // An open handle keeps this inode across resets, starts and forgets. Later appends
        // cannot supply missing bytes, and a newer committed head cannot extend the cursor.
        SnapshotLines::pinned(File::open(self.file(place))?, at.cursor)
    }

    fn save(&self, place: &Place, state: CopyState) -> io::Result<()> {
        write_atomically(
            &self.state_file(place),
            &serde_json::to_vec(&SavedState {
                copy: state,
                account: self.account.clone(),
            })
            .map_err(io::Error::other)?,
        )
    }
}

/// A Pi line is one JSON value on one line; anything else would corrupt the copy.
fn one_line(line: &str) -> io::Result<&str> {
    if line.contains('\n') || line.contains('\r') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "a record spans lines",
        ));
    }
    Ok(line)
}

fn removed(result: io::Result<()>) -> io::Result<bool> {
    match result {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(not(windows))]
fn remove_transcript(path: &Path) -> io::Result<()> {
    fs::remove_file(path)
}

#[cfg(windows)]
fn remove_transcript(path: &Path) -> io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};

    // Windows can leave a deleted file's name unavailable until the last handle closes.
    // Rename first so an active snapshot cannot prevent reopening the copy from nothing.
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let retired = path.with_extension(format!(
        "{}.{}.forgotten",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    fs::rename(path, &retired)?;
    fs::remove_file(retired)
}

fn incomplete_copy() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Copy has a missing or incomplete line",
    )
}

/// Length of the complete header and records through `cursor`.
fn prefix_len(reader: &mut BufReader<File>, cursor: u64) -> io::Result<u64> {
    let mut length = 0;
    let mut line = Vec::new();
    for _ in 0..=cursor {
        line.clear();
        length += reader.read_until(b'\n', &mut line)? as u64;
        if !line.ends_with(b"\n") {
            return Err(incomplete_copy());
        }
    }
    Ok(length)
}

/// Rewrites must replace the inode, never truncate it: a snapshot may still be reading it.
fn replace_prefix(path: &Path, mut reader: BufReader<File>, length: u64) -> io::Result<()> {
    reader.rewind()?;
    replace_atomically(path, |out| {
        if io::copy(&mut reader.take(length), out)? != length {
            return Err(incomplete_copy());
        }
        Ok(())
    })
}

pub(super) fn write_atomically(path: &Path, bytes: &[u8]) -> io::Result<()> {
    replace_atomically(path, |file| file.write_all(bytes))
}

fn replace_atomically(
    path: &Path,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<()> {
    let temporary = path.with_extension("tmp");
    let mut file = File::create(&temporary)?;
    write(&mut file)?;
    file.sync_data()?;
    drop(file);
    fs::rename(temporary, path)
}

/// Records of a copy, read while the peers worker may be writing it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CopyRead {
    pub state: CopyState,
    /// Records after the cursor asked for, as `(cursor, line)`, oldest first.
    pub records: Vec<(u64, String)>,
}

/// Reads the records of a copy after `after`, at most the last `limit` of them; None if there
/// is no copy. Only records the state file counts are read, so lines being appended are not.
/// `after` beyond the copy (another epoch, or a cut) reads nothing; the caller compares epochs.
pub fn read_copy(
    sessions_directory: &Path,
    place: &Place,
    after: u64,
    limit: usize,
) -> io::Result<Option<CopyRead>> {
    let mirror = Mirror::new(sessions_directory.to_path_buf());
    let Ok(text) = fs::read_to_string(mirror.state_file(place)) else {
        return Ok(None);
    };
    let Ok(state) = serde_json::from_str::<CopyState>(&text) else {
        return Ok(None);
    };
    let file = match File::open(mirror.file(place)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let first = after.max(state.cursor.saturating_sub(limit as u64)) + 1;
    let mut records = Vec::new();
    // Line 0 is Pi's header; line n is record n.
    for (index, line) in BufReader::new(file).lines().enumerate() {
        let cursor = index as u64;
        if cursor > state.cursor {
            break;
        }
        let line = line?;
        if cursor >= first {
            records.push((cursor, line));
        }
    }
    Ok(Some(CopyRead { state, records }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peers::test_support::{
        HEADER, HOST, SESSION, Scratch, copy, expected, place, record, records,
    };

    #[test]
    fn a_copy_is_in_its_macs_folder_under_sessions() {
        let scratch = Scratch::new();
        let mirror = Mirror::new(scratch.0.clone());
        assert_eq!(
            mirror.file(&place()),
            scratch.0.join(HOST).join(format!("{SESSION}.jsonl"))
        );
    }

    #[test]
    fn a_place_the_cloud_names_must_be_ids() {
        assert!(Place::of("..", SESSION).is_none());
        assert!(Place::of("../../server", SESSION).is_none());
        assert!(Place::of(HOST, "a/b").is_none());
        assert!(Place::of("", SESSION).is_none());
    }

    #[test]
    fn a_copy_is_the_header_and_the_records_in_order() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        assert_eq!(mirror.state(&place()).unwrap(), None);
        mirror.start(&place(), 1, HEADER, &records(1..=3)).unwrap();
        // A batch that repeats what the copy holds adds only what follows.
        let state = mirror.append(&place(), 1, &records(2..=5)).unwrap();
        assert_eq!(
            state,
            CopyState {
                epoch: 1,
                cursor: 5
            }
        );
        assert_eq!(copy(&mirror), expected(1..=5));
    }

    #[test]
    fn a_gap_or_another_epoch_is_refused_and_changes_nothing() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        mirror.start(&place(), 1, HEADER, &records(1..=2)).unwrap();
        assert_eq!(
            mirror
                .append(&place(), 1, &records(4..=5))
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(
            mirror
                .append(&place(), 2, &records(3..=3))
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(copy(&mirror), expected(1..=2));
    }

    #[test]
    fn a_reset_cuts_the_copy_back_and_it_goes_on_in_the_new_epoch() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        mirror.start(&place(), 1, HEADER, &records(1..=5)).unwrap();
        assert_eq!(
            mirror.reset(&place(), 2, 3).unwrap(),
            CopyState {
                epoch: 2,
                cursor: 3
            }
        );
        mirror.append(&place(), 2, &records(4..=4)).unwrap();
        assert_eq!(copy(&mirror), expected(1..=4));
    }

    #[test]
    fn lines_written_but_not_saved_before_a_crash_are_dropped() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        mirror.start(&place(), 1, HEADER, &records(1..=2)).unwrap();
        let mut out = OpenOptions::new()
            .append(true)
            .open(mirror.file(&place()))
            .unwrap();
        write!(out, "{}", record(3).line).unwrap();
        drop(out);
        let original = File::open(mirror.file(&place())).unwrap();
        let original_length = original.metadata().unwrap().len();
        // A new process checks the copy against its state once.
        let mut restarted = Mirror::new(scratch.0.clone());
        assert_eq!(
            restarted.state(&place()).unwrap(),
            Some(CopyState {
                epoch: 1,
                cursor: 2
            })
        );
        assert_eq!(copy(&restarted), expected(1..=2));
        assert!(fs::metadata(restarted.file(&place())).unwrap().len() < original_length);
        assert_eq!(original.metadata().unwrap().len(), original_length);
        // A copy shorter than its state is no copy: it is made again from nothing.
        fs::write(restarted.file(&place()), format!("{HEADER}\n")).unwrap();
        assert_eq!(
            Mirror::new(scratch.0.clone()).state(&place()).unwrap(),
            None
        );
    }

    #[test]
    fn a_pane_reads_only_the_records_the_state_counts_after_its_cursor() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        mirror.start(&place(), 3, HEADER, &records(1..=4)).unwrap();
        // A line appended but not yet counted is not read.
        let mut out = OpenOptions::new()
            .append(true)
            .open(mirror.file(&place()))
            .unwrap();
        writeln!(out, "{}", record(5).line).unwrap();
        let read = read_copy(&scratch.0, &place(), 2, usize::MAX)
            .unwrap()
            .unwrap();
        assert_eq!(
            read.state,
            CopyState {
                epoch: 3,
                cursor: 4
            }
        );
        assert_eq!(
            read.records
                .iter()
                .map(|(cursor, _)| *cursor)
                .collect::<Vec<_>>(),
            vec![3, 4]
        );
        assert_eq!(read.records[0].1, record(3).line);
        let window = read_copy(&scratch.0, &place(), 0, 2).unwrap().unwrap();
        assert_eq!(
            window
                .records
                .iter()
                .map(|(cursor, _)| *cursor)
                .collect::<Vec<_>>(),
            vec![3, 4],
            "starting over reads the newest `limit`"
        );
        let elsewhere = Place::of(HOST, "8f8f8f8f-0000-4000-8000-000000000002").unwrap();
        assert!(read_copy(&scratch.0, &elsewhere, 0, 10).unwrap().is_none());
    }

    #[test]
    fn a_snapshot_never_crosses_its_cursor_epoch_or_account() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        mirror.scope("account-a");
        mirror.start(&place(), 1, HEADER, &records(1..=3)).unwrap();
        let at = |epoch, cursor| CopyState { epoch, cursor };
        let snapshot = |mirror: &Mirror, epoch, cursor| {
            mirror
                .snapshot(&place(), at(epoch, cursor))
                .unwrap()
                .collect::<io::Result<Vec<_>>>()
                .unwrap()
        };
        let lines = snapshot(&mirror, 1, 2);
        assert_eq!(
            lines,
            vec![HEADER.to_owned(), record(1).line, record(2).line]
        );
        assert!(mirror.snapshot(&place(), at(1, 4)).is_err());
        assert!(mirror.snapshot(&place(), at(2, 2)).is_err());
        mirror.reset(&place(), 2, 2).unwrap();
        assert!(mirror.snapshot(&place(), at(1, 2)).is_err());
        assert_eq!(snapshot(&mirror, 2, 2), lines);
        mirror.scope("account-b");
        assert!(mirror.state(&place()).unwrap().is_none());
        assert!(mirror.snapshot(&place(), at(2, 2)).is_err());
        mirror.start(&place(), 2, HEADER, &records(1..=2)).unwrap();
        assert_eq!(snapshot(&mirror, 2, 2), lines);
    }

    #[test]
    fn a_pinned_snapshot_survives_append_reset_start_and_forget() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        let place = place();
        let pin = |mirror: &Mirror, epoch, cursor| {
            mirror
                .snapshot(&place, CopyState { epoch, cursor })
                .unwrap()
        };
        let read = |snapshot: SnapshotLines| snapshot.collect::<io::Result<Vec<_>>>().unwrap();

        mirror.start(&place, 1, HEADER, &records(1..=2)).unwrap();
        let before_append = pin(&mirror, 1, 2);
        mirror.append(&place, 1, &records(3..=3)).unwrap();
        // Moving the reader across threads also checks that it is owned and Send.
        assert_eq!(
            std::thread::spawn(move || read(before_append))
                .join()
                .unwrap(),
            vec![HEADER.to_owned(), record(1).line, record(2).line]
        );

        let before_reset = pin(&mirror, 1, 3);
        mirror.reset(&place, 2, 1).unwrap();
        assert_eq!(
            read(before_reset),
            vec![
                HEADER.to_owned(),
                record(1).line,
                record(2).line,
                record(3).line
            ]
        );

        let before_start = pin(&mirror, 2, 1);
        let replacement_header = json!({ "type": "session", "version": 3 }).to_string();
        mirror.start(&place, 3, &replacement_header, &[]).unwrap();
        assert_eq!(read(before_start), vec![HEADER.to_owned(), record(1).line]);

        let before_forget = pin(&mirror, 3, 0);
        assert!(mirror.forget(&place).unwrap());
        mirror.start(&place, 3, HEADER, &[]).unwrap();
        assert_eq!(read(before_forget), vec![replacement_header]);
    }

    #[test]
    fn a_snapshot_rejects_missing_and_unterminated_lines() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        let place = place();
        let state = mirror.start(&place, 1, HEADER, &records(1..=1)).unwrap();
        let line = record(1).line;
        for (tail, completion) in [("", line.as_str()), (line.as_str(), "")] {
            fs::write(mirror.file(&place), format!("{HEADER}\n{tail}")).unwrap();
            let mut snapshot = mirror.snapshot(&place, state).unwrap();
            // Later bytes must not complete a line missing when the snapshot was pinned.
            let mut out = OpenOptions::new()
                .append(true)
                .open(mirror.file(&place))
                .unwrap();
            writeln!(out, "{completion}").unwrap();
            assert_eq!(snapshot.next().unwrap().unwrap(), HEADER);
            assert_eq!(
                snapshot.next().unwrap().unwrap_err().kind(),
                io::ErrorKind::InvalidData
            );
            assert!(snapshot.next().is_none());
        }
    }

    #[test]
    fn a_snapshot_streams_more_than_sixty_four_mib() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        let place = place();
        let mut state = mirror.start(&place, 1, HEADER, &[]).unwrap();
        let mut record = ClientRecord {
            cursor: 0,
            line: json!({ "text": "x".repeat(1024 * 1024) }).to_string(),
        };
        for cursor in 1..=65 {
            record.cursor = cursor;
            state = mirror
                .append(&place, 1, std::slice::from_ref(&record))
                .unwrap();
        }
        let mut snapshot = mirror.snapshot(&place, state).unwrap();
        assert_eq!(snapshot.next().unwrap().unwrap(), HEADER);
        for _ in 0..65 {
            assert_eq!(snapshot.next().unwrap().unwrap(), record.line);
        }
        assert!(snapshot.next().is_none());
    }

    #[test]
    fn an_archived_copy_can_be_forgotten_and_copied_again_from_nothing() {
        let scratch = Scratch::new();
        let mut mirror = Mirror::new(scratch.0.clone());
        mirror.start(&place(), 1, HEADER, &records(1..=2)).unwrap();
        assert!(mirror.forget(&place()).unwrap());
        assert!(!mirror.file(&place()).exists());
        assert_eq!(
            mirror.state(&place()).unwrap(),
            None,
            "the next open starts from nothing"
        );
        assert!(
            !mirror.forget(&place()).unwrap(),
            "forgetting twice is harmless"
        );
        mirror.start(&place(), 1, HEADER, &records(1..=2)).unwrap();
        assert_eq!(
            mirror.state(&place()).unwrap(),
            Some(CopyState {
                epoch: 1,
                cursor: 2
            })
        );
    }
}
