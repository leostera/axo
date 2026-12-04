//! Prepare a native Pi transcript for another host without interpreting its history as commands.
use axo_protocol::SessionId;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::io::{self, Write};
use std::path::Path;

type Lines = Box<dyn Iterator<Item = io::Result<String>> + Send>;

/// A native Pi v3 transcript with a validated header and unread entries.
/// The caller must independently authenticate its origin and verify the snapshot epoch/head.
pub struct PiForkHistory {
    header: Value,
    lines: Lines,
}

impl PiForkHistory {
    /// Reads only the header, taking ownership of the remaining lines.
    pub fn open(
        mut lines: impl Iterator<Item = io::Result<String>> + Send + 'static,
    ) -> io::Result<Self> {
        let header = parse_line(&lines.next().ok_or_else(invalid_history)??)?;
        if header["type"] != "session"
            || header["version"] != 3
            || !header["id"].as_str().is_some_and(|id| !id.is_empty())
            || !header["cwd"].as_str().is_some_and(is_absolute_on_source)
        {
            return Err(invalid_history());
        }
        Ok(Self {
            header,
            lines: Box::new(lines),
        })
    }

    pub fn source_folder(&self) -> &str {
        self.header["cwd"].as_str().expect("parsed header")
    }

    /// Consumes the transcript to check all entries without writing a child.
    pub fn validate(self) -> io::Result<()> {
        scan_entries(self.lines, |_, _| Ok(())).map(|_| ())
    }

    /// Validates and writes the child in one pass, retaining only IDs between entries.
    /// On error, output may be partial. Write to a staging file and only publish on success.
    pub fn write_child(
        mut self,
        mut output: impl Write,
        child: SessionId,
        folder: &Path,
        source: &str,
        destination: &str,
        timestamp: &str,
    ) -> io::Result<()> {
        let folder = folder
            .to_str()
            .filter(|_| folder.is_absolute())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "A fork needs a canonical destination folder",
                )
            })?;
        let content = format!(
            "This conversation was forked from host {source}, working directory {:?}, to host {destination}, working directory {folder:?}. Earlier tool outputs are historical observations of the source host, not observations of the destination. Project files were not copied. Verify destination state before acting.",
            self.source_folder(),
        );
        self.header["id"] = json!(child);
        self.header["cwd"] = json!(folder);
        writeln!(output, "{}", self.header)?;
        let entries = scan_entries(self.lines, |line, mut entry| {
            if entry["type"] == "custom" && entry["customType"] == "axo.command.queued" {
                // Keep the ID so later entries still have a parent, but remove runnable input.
                entry["customType"] = json!("axo.fork.discarded_queue");
                entry.as_object_mut().expect("parsed entry").remove("data");
                writeln!(output, "{entry}")
            } else {
                writeln!(output, "{line}")
            }
        })?;
        writeln!(
            output,
            "{}",
            json!({
                "type": "custom_message", "customType": "axo_host_fork", "id": entries.fresh_id()?,
                "parentId": entries.head, "timestamp": timestamp, "content": content, "display": false,
            })
        )
    }
}

fn scan_entries(
    lines: Lines,
    mut visit: impl FnMut(String, Value) -> io::Result<()>,
) -> io::Result<EntryIds> {
    let mut entries = EntryIds::default();
    for line in lines {
        let line = line?;
        let entry = parse_line(&line)?;
        entries.record(&entry)?;
        visit(line, entry)?;
    }
    Ok(entries)
}

#[derive(Default)]
struct EntryIds {
    seen: HashSet<String>,
    head: Option<String>,
}

impl EntryIds {
    fn record(&mut self, entry: &Value) -> io::Result<()> {
        let id = entry["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(invalid_history)?;
        let valid_parent = match entry.get("parentId") {
            Some(Value::Null) => self.seen.is_empty(),
            Some(Value::String(parent)) => self.seen.contains(parent),
            _ => false,
        };
        if !valid_parent || entry["type"].as_str().is_none() || !self.seen.insert(id.to_owned()) {
            return Err(invalid_history());
        }
        self.head = Some(id.to_owned());
        Ok(())
    }

    fn fresh_id(&self) -> io::Result<String> {
        loop {
            let id = axo_protocol::new_uuid_v4()?;
            if !self.seen.contains(&id) {
                return Ok(id);
            }
        }
    }
}

fn parse_line(line: &str) -> io::Result<Value> {
    serde_json::from_str(line).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

fn invalid_history() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Not a complete Pi v3 transcript",
    )
}

fn is_absolute_on_source(path: &str) -> bool {
    if path.is_empty() || path.contains('\0') {
        return false;
    }
    let bytes = path.as_bytes();
    path.starts_with('/')
        || path.starts_with("\\\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: &str = r#"{"type":"session","version":3,"id":"source","cwd":"C:\\project"}"#;
    const ROOT: &str = r#"{ "type":"message", "id":"root", "parentId":null }"#;
    const TIMESTAMP: &str = "2026-11-21T00:00:00.000Z";

    fn open(entries: impl Iterator<Item = io::Result<String>> + Send + 'static) -> PiForkHistory {
        PiForkHistory::open(std::iter::once(Ok(HEADER.to_owned())).chain(entries)).unwrap()
    }

    fn write_child(history: PiForkHistory, output: impl Write, child: SessionId) -> io::Result<()> {
        history.write_child(
            output,
            child,
            &std::env::current_dir()?,
            "source-host",
            "destination-host",
            TIMESTAMP,
        )
    }

    #[test]
    fn open_does_not_read_entries() {
        let history = open(std::iter::from_fn(|| panic!("read past header")));
        assert_eq!(history.source_folder(), r"C:\project");
    }

    #[test]
    fn open_rejects_missing_or_invalid_header() {
        for header in [
            None,
            Some("{"),
            Some(r#"{"type":"session","version":2,"id":"source","cwd":"/project"}"#),
            Some(r#"{"type":"session","version":3,"id":"source","cwd":"relative"}"#),
        ] {
            let lines = header.into_iter().map(|line| Ok(line.to_owned()));
            assert_eq!(
                PiForkHistory::open(lines).err().unwrap().kind(),
                io::ErrorKind::InvalidData
            );
        }
    }

    #[test]
    fn write_child_preserves_branches_and_neutralizes_queued_input() {
        let entries = [
            ROOT,
            r#"{"type":"custom","id":"queue","parentId":"root","customType":"axo.command.queued","data":{"text":"never replay me"}}"#,
            r#"{"type":"message","id":"reply","parentId":"queue"}"#,
            r#"{"type":"message","id":"branch","parentId":"root"}"#,
        ];
        let history = open(entries.into_iter().map(|line| Ok(line.to_owned())));
        let child = SessionId::new_v4().unwrap();
        let mut output = Vec::new();
        write_child(history, &mut output, child).unwrap();

        let output = String::from_utf8(output).unwrap();
        let lines: Vec<_> = output.lines().collect();
        assert_eq!(lines.len(), 6);
        let header = parse_line(lines[0]).unwrap();
        assert_eq!(header["id"], json!(child));
        assert_eq!(header["cwd"], json!(std::env::current_dir().unwrap()));
        assert_eq!(lines[1], ROOT);
        assert_eq!(
            parse_line(lines[2]).unwrap(),
            json!({"type":"custom", "id":"queue", "parentId":"root", "customType":"axo.fork.discarded_queue"})
        );
        assert_eq!(&lines[3..5], &entries[2..]);

        let provenance = parse_line(lines[5]).unwrap();
        assert_eq!(provenance["type"], "custom_message");
        assert_eq!(provenance["customType"], "axo_host_fork");
        assert_eq!(provenance["parentId"], "branch");
        assert_eq!(provenance["display"], false);
        assert_eq!(provenance["timestamp"], TIMESTAMP);
        let content = provenance["content"].as_str().unwrap();
        assert!(content.contains("source-host") && content.contains("destination-host"));
        PiForkHistory::open(
            output
                .lines()
                .map(str::to_owned)
                .collect::<Vec<_>>()
                .into_iter()
                .map(Ok),
        )
        .unwrap()
        .validate()
        .unwrap();
    }

    #[test]
    fn header_only_child_starts_with_provenance() {
        let mut output = Vec::new();
        write_child(
            open(std::iter::empty()),
            &mut output,
            SessionId::new_v4().unwrap(),
        )
        .unwrap();
        let output = String::from_utf8(output).unwrap();
        let provenance = parse_line(output.lines().nth(1).unwrap()).unwrap();
        assert_eq!(provenance.get("parentId"), Some(&Value::Null));
    }

    #[test]
    fn rejects_duplicate_ids_and_invalid_parents_without_writing_them() {
        for entry in [
            r#"{"type":"message","id":"root","parentId":"root"}"#,
            r#"{"type":"message","id":"other","parentId":"missing"}"#,
            r#"{"type":"message","id":"other","parentId":null}"#,
            r#"{"type":"message","id":"other"}"#,
            r#"{"type":"message","id":"","parentId":"root"}"#,
            r#"{"id":"other","parentId":"root"}"#,
            "{",
        ] {
            let history = || open([ROOT, entry].into_iter().map(|line| Ok(line.to_owned())));
            let mut output = Vec::new();
            let error =
                write_child(history(), &mut output, SessionId::new_v4().unwrap()).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            let mut lines = std::str::from_utf8(&output).unwrap().lines();
            assert_eq!(lines.nth(1), Some(ROOT));
            assert_eq!(lines.next(), None);
            assert_eq!(
                history().validate().unwrap_err().kind(),
                io::ErrorKind::InvalidData
            );
        }
    }

    #[test]
    fn write_child_propagates_late_read_errors() {
        let history = open(std::iter::once(Err(io::Error::other(
            "snapshot read failed",
        ))));
        let error = write_child(history, io::sink(), SessionId::new_v4().unwrap()).unwrap_err();
        assert_eq!(error.to_string(), "snapshot read failed");
    }
}
