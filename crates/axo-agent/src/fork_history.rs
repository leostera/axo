//! Prepare a native Pi transcript for another host without interpreting its history as commands.
use crate::pi::pi3;
use axo_protocol::SessionId;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::io::{self, Write};
use std::path::Path;

type Lines = Box<dyn Iterator<Item = io::Result<String>> + Send>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BranchError {
    Changed,
    Message,
    ToolPair,
}

impl std::fmt::Display for BranchError {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(match self {
            Self::Changed => "The selected message changed. Refresh the session and try again.",
            Self::Message => {
                "Choose a user or assistant message. Only user messages can be edited."
            }
            Self::ToolPair => {
                "This point splits a tool call from its result. Choose a completed reply."
            }
        })
    }
}

impl std::error::Error for BranchError {}

impl From<BranchError> for io::Error {
    fn from(error: BranchError) -> Self {
        io::Error::new(io::ErrorKind::InvalidData, error)
    }
}

/// A native Pi v3 transcript with a validated header and unread entries.
/// The caller must independently authenticate its origin and verify the snapshot epoch/head.
pub struct PiForkHistory {
    header: Value,
    lines: Lines,
    selection: Option<Selection>,
}

impl PiForkHistory {
    /// Read through the selected raw record (one-based, excluding the header). Hash the
    /// original bytes *before* dropping an edited turn or sanitizing the child's queue.
    /// Validation is streaming and completes only when the caller consumes this history.
    pub fn branch(
        mut lines: impl Iterator<Item = io::Result<String>> + Send + 'static,
        cursor: u64,
        hash: String,
        before: bool,
        whole: bool,
    ) -> io::Result<Self> {
        if cursor == 0 || (before && whole) {
            return Err(BranchError::Message.into());
        }
        let header = lines.next().ok_or_else(invalid_history)??;
        let transcript = pi3::Transcript::start(&header);
        let mut history = Self::open(std::iter::once(Ok(header)).chain(lines))?;
        history.selection = Some(Selection {
            cursor,
            hash,
            before,
            whole,
            transcript,
            tools: HashSet::new(),
            incomplete: HashSet::new(),
        });
        Ok(history)
    }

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
            selection: None,
        })
    }

    pub fn source_folder(&self) -> &str {
        self.header["cwd"].as_str().expect("parsed header")
    }

    /// Consumes the transcript to check all entries without writing a child.
    pub fn validate(self) -> io::Result<()> {
        scan_entries(self.lines, self.selection, |_, _| Ok(())).map(|_| ())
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
    ) -> io::Result<u64> {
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
        let entries = scan_entries(self.lines, self.selection, |line, mut entry| {
            if entry["type"] == "custom" && entry["customType"] == "axo.command.queued" {
                // Keep the ID so later entries still have a parent, but remove runnable input.
                entry["customType"] = json!("axo.fork.discarded_queue");
                entry.as_object_mut().expect("parsed entry").remove("data");
                writeln!(output, "{entry}")
            } else if strip_dataless_image_blocks(&mut entry) {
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
        )?;
        // The resumption boundary excludes the child's header and provenance marker.
        Ok(entries.seen.len() as u64)
    }
}

struct Selection {
    cursor: u64,
    hash: String,
    before: bool,
    whole: bool,
    transcript: pi3::Transcript,
    tools: HashSet<String>,
    /// A child of an unfinished tool exchange must be its continuation, never a sibling.
    incomplete: HashSet<String>,
}

impl Selection {
    fn include(&mut self, line: &str, entry: &Value) -> io::Result<bool> {
        let position = self.transcript.count() + 1;
        let parent = entry["parentId"].as_str();
        let previous = self
            .transcript
            .records()
            .last()
            .and_then(|r| r.id.as_deref());
        let follows = parent == previous;
        if !follows
            && (!self.tools.is_empty() || parent.is_some_and(|id| self.incomplete.contains(id)))
        {
            return Err(BranchError::ToolPair.into());
        }
        let record = self.transcript.push(line).ok_or_else(invalid_history)?;
        let selected = position == self.cursor;
        if selected && record.hash != self.hash {
            return Err(BranchError::Changed.into());
        }
        let message = &entry["message"];
        if entry["type"] == "message" {
            update_tools(message, &mut self.tools)?;
        }
        if !self.tools.is_empty() {
            if selected {
                return Err(BranchError::ToolPair.into());
            }
            self.incomplete
                .insert(record.id.clone().ok_or_else(invalid_history)?);
        }
        if selected && !self.whole {
            let user = message["role"] == "user";
            if entry["type"] != "message"
                || (!user && (self.before || message["role"] != "assistant"))
            {
                return Err(BranchError::Message.into());
            }
            if self.before && !follows {
                return Err(BranchError::Changed.into());
            }
            return Ok(!self.before);
        }
        // Pi writes a receipt directly before the user entry. Leaving it behind
        // would associate the replacement message with the original command.
        let receipt = self.before
            && position == self.cursor - 1
            && entry["type"] == "custom"
            && entry["customType"] == "axo.command";
        if receipt && !follows {
            return Err(BranchError::Changed.into());
        }
        Ok(!receipt)
    }
}

fn update_tools(message: &Value, pending: &mut HashSet<String>) -> io::Result<()> {
    if message["role"] == "toolResult" {
        if !message["toolCallId"]
            .as_str()
            .is_some_and(|id| pending.remove(id))
        {
            return Err(BranchError::ToolPair.into());
        }
        return Ok(());
    }
    if !pending.is_empty() {
        return Err(BranchError::ToolPair.into());
    }
    if message["role"] == "assistant"
        && let Some(content) = message["content"].as_array()
    {
        for call in content.iter().filter(|part| part["type"] == "toolCall") {
            let id = call["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or(BranchError::ToolPair)?;
            if !pending.insert(id.to_owned()) {
                return Err(BranchError::ToolPair.into());
            }
        }
    }
    Ok(())
}

fn scan_entries(
    lines: Lines,
    mut selection: Option<Selection>,
    mut visit: impl FnMut(String, Value) -> io::Result<()>,
) -> io::Result<EntryIds> {
    let mut entries = EntryIds::default();
    for line in lines {
        let line = line?;
        let entry = parse_line(&line)?;
        let include = match &mut selection {
            Some(point) => point.include(&line, &entry)?,
            None => true,
        };
        if include {
            entries.record(&entry)?;
            visit(line, entry)?;
        }
        if selection
            .as_ref()
            .is_some_and(|point| point.transcript.count() == point.cursor)
        {
            return Ok(entries);
        }
    }
    if selection.is_some() {
        return Err(invalid_history());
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

fn strip_dataless_image_blocks(entry: &mut Value) -> bool {
    if entry["type"] != "message" {
        return false;
    }
    let Some(content) = entry
        .get_mut("message")
        .and_then(|message| message.get_mut("content"))
        .and_then(Value::as_array_mut)
    else {
        return false;
    };
    let is_dataless_image = |block: &Value| {
        block["type"] == "image" && !block["data"].as_str().is_some_and(|data| !data.is_empty())
    };
    if !content.iter().any(is_dataless_image) {
        return false;
    }
    content.retain(|block| !is_dataless_image(block));
    if content.is_empty() {
        content.push(json!({ "type": "text", "text": "[Attached image omitted on fork]" }));
    }
    true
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

    fn write_child(
        history: PiForkHistory,
        output: impl Write,
        child: SessionId,
    ) -> io::Result<u64> {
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
    fn edit_excludes_the_original_receipt_and_first_user_message() {
        let receipt = r#"{"id":"r","parentId":null,"type":"custom","customType":"axo.command","data":{"commandId":"previous"}}"#;
        let user = r#"{"id":"u","parentId":"r","type":"message","message":{"role":"user","content":"old text"}}"#;
        let mut transcript = pi3::Transcript::start(HEADER);
        transcript.push(receipt).unwrap();
        let hash = transcript.push(user).unwrap().hash.clone();
        let lines = [HEADER, receipt, user]
            .into_iter()
            .map(|s| Ok(s.to_owned()))
            .chain(std::iter::once_with(|| {
                panic!("read beyond the selected turn")
            }));
        let history = PiForkHistory::branch(lines, 2, hash, true, false).unwrap();
        let mut output = Vec::new();
        assert_eq!(
            write_child(history, &mut output, SessionId::new_v4().unwrap()).unwrap(),
            0
        );
        let text = String::from_utf8(output).unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(!text.contains("previous"));
        assert!(!text.contains("old text"));
        let marker = parse_line(text.lines().nth(1).unwrap()).unwrap();
        assert!(marker["parentId"].is_null());
    }

    #[test]
    fn a_branch_cannot_retain_half_of_a_parallel_tool_exchange() {
        let lines = [
            r#"{"id":"a","parentId":null,"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"A"},{"type":"toolCall","id":"B"}]}}"#,
            r#"{"id":"b","parentId":"a","type":"message","message":{"role":"toolResult","toolCallId":"B"}}"#,
            r#"{"id":"c","parentId":"b","type":"message","message":{"role":"toolResult","toolCallId":"A"}}"#,
            r#"{"id":"d","parentId":"c","type":"message","message":{"role":"assistant","content":"done"}}"#,
            r#"{"id":"e","parentId":"b","type":"message","message":{"role":"assistant","content":"sibling"}}"#,
        ];
        let mut transcript = pi3::Transcript::start(HEADER);
        for (index, line) in lines.iter().enumerate() {
            let hash = transcript.push(line).unwrap().hash.clone();
            let input = std::iter::once(HEADER)
                .chain(lines)
                .map(|s| Ok(s.to_owned()));
            let result = PiForkHistory::branch(input, index as u64 + 1, hash, false, true)
                .unwrap()
                .validate();
            assert_eq!(
                result.is_ok(),
                matches!(index, 2 | 3),
                "record {index}: {result:?}"
            );
        }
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

    #[test]
    fn write_child_strips_dataless_cloud_image_blocks_while_keeping_inline_images_and_text() {
        let hex = "a".repeat(64);
        let cloud_image_msg = json!({
            "type": "message",
            "id": "m1",
            "parentId": null,
            "message": {
                "role": "user",
                "content": [
                    { "type": "text", "text": format!("see shot\n\n[Attached image: shot.png at axo://assets/{hex} axo-asset:sha256:{hex}]") },
                    { "type": "image", "asset": format!("sha256:{hex}"), "mimeType": "image/png", "name": "shot.png", "size": 123 }
                ]
            }
        }).to_string();
        let inline_image_msg = json!({
            "type": "message",
            "id": "m2",
            "parentId": "m1",
            "message": {
                "role": "user",
                "content": [
                    { "type": "text", "text": "inline shot" },
                    { "type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png" }
                ]
            }
        }).to_string();
        let dataless_only_msg = json!({
            "type": "message",
            "id": "m3",
            "parentId": "m2",
            "message": {
                "role": "user",
                "content": [
                    { "type": "image", "asset": format!("sha256:{hex}"), "mimeType": "image/png" }
                ]
            }
        }).to_string();
        let history = open(
            [cloud_image_msg, inline_image_msg, dataless_only_msg]
                .into_iter()
                .map(Ok),
        );
        let mut output = Vec::new();
        write_child(history, &mut output, SessionId::new_v4().unwrap()).unwrap();
        let output = String::from_utf8(output).unwrap();
        let lines: Vec<Value> = output.lines().map(|l| parse_line(l).unwrap()).collect();

        // Every persisted image block across the entire forked child MUST have non-empty string `data`.
        for entry in &lines {
            if let Some(content) = entry.pointer("/message/content").and_then(Value::as_array) {
                for block in content {
                    if block["type"] == "image" {
                        assert!(
                            block["data"].as_str().is_some_and(|d| !d.is_empty()),
                            "forked image block missing base64 data: {block}"
                        );
                    }
                }
            }
        }
        // Cloud message keeps its canonical text marker and drops the data-less image block.
        let m1_content = lines[1].pointer("/message/content").unwrap().as_array().unwrap();
        assert_eq!(m1_content.len(), 1);
        assert!(m1_content[0]["text"].as_str().unwrap().contains(&format!("axo-asset:sha256:{hex}")));
        // Inline Mac image survives untouched.
        let m2_content = lines[2].pointer("/message/content").unwrap().as_array().unwrap();
        assert_eq!(m2_content.len(), 2);
        assert_eq!(m2_content[1]["data"], "iVBORw0KGgo=");
        // Data-less image-only message gets a non-empty text fallback.
        let m3_content = lines[3].pointer("/message/content").unwrap().as_array().unwrap();
        assert_eq!(m3_content.len(), 1);
        assert_eq!(m3_content[0]["type"], "text");
    }
}
