//! Convert an authenticated Pi history into an idle Codex rollout. No turn is started here.
use super::*;
use axo_agent::PiForkHistory;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const CONVERTER_TIMEOUT: Duration = Duration::from_secs(15);
pub(super) const CODEX_VERSION: &str = "0.168.0";

pub(super) fn converter() -> Option<PathBuf> {
    let executable = std::env::current_exe().ok()?;
    let path = executable.with_file_name("atxf-0.2.0.exe");
    path.is_file().then_some(path)
}

pub(super) fn resume_params(params: &mut Value, id: &str, rollout: &Path) {
    params["threadId"] = json!(id);
    params["path"] = json!(rollout);
    params["excludeTurns"] = json!(true);
}

pub(super) fn verify_resume(
    value: &Value,
    id: &str,
    folder: &Path,
    rollout: &Path,
) -> io::Result<()> {
    let thread = &value["thread"];
    let same = |value: &Value, path: &Path| {
        let actual = value
            .as_str()
            .and_then(|value| std::fs::canonicalize(value).ok());
        let expected = std::fs::canonicalize(path).ok();
        actual.is_some() && actual == expected
    };
    if thread["id"] != id
        || thread["status"]["type"] != "idle"
        || !same(&thread["path"], rollout)
        || !same(&value["cwd"], folder)
    {
        return Err(invalid(
            "Codex did not resume the exact imported child in the destination folder",
        ));
    }
    Ok(())
}

pub(super) fn check_cancelled(cancelled: &AtomicBool) -> io::Result<()> {
    if cancelled.load(Ordering::Acquire) {
        // Interrupted would cause Write::write_all to retry.
        return Err(io::Error::other("Windows fork cancelled"));
    }
    Ok(())
}

pub(super) struct Imported {
    pub path: PathBuf,
    pub retained_records: u64,
    private: PrivateDirectory,
}

impl Imported {
    pub fn keep(self) {
        self.private.keep();
    }

    // Reuse the validated rollout instead of retaining a second copy of all the text.
    pub fn for_each_message(
        &self,
        cancelled: &AtomicBool,
        mut save: impl FnMut(usize, &str, &str) -> io::Result<()>,
    ) -> io::Result<()> {
        let mut index = 0;
        let mut lines = BufReader::new(File::open(&self.path)?).lines();
        loop {
            check_cancelled(cancelled)?;
            let Some(line) = lines.next().transpose()? else {
                break;
            };
            let record: Value = serde_json::from_str(&line)?;
            let payload = &record["payload"];
            if record["type"] == "response_item" && payload["type"] == "message" {
                if let Some(role @ ("user" | "assistant")) = payload["role"].as_str() {
                    let text = message_text(payload);
                    if !text.is_empty() {
                        save(index, role, &text)?;
                        index += 1;
                    }
                }
            }
        }
        Ok(())
    }
}

struct PrivateDirectory {
    path: PathBuf,
    keep: bool,
}

impl PrivateDirectory {
    fn create(directory: &Path, child: SessionId) -> io::Result<Self> {
        fs::create_dir_all(directory)?;
        let path = directory.join(child.to_string());
        fs::create_dir(&path)?;
        Ok(Self { path, keep: false })
    }

    fn keep(mut self) {
        self.keep = true;
    }
}

impl Drop for PrivateDirectory {
    fn drop(&mut self) {
        if !self.keep
            && let Err(error) = fs::remove_dir_all(&self.path)
            && error.kind() != io::ErrorKind::NotFound
        {
            log::warn!(
                "event=windows.fork_cleanup_failed error_kind={:?}",
                error.kind()
            );
        }
    }
}

struct CancelWriter<'a, W>(W, &'a AtomicBool);

impl<W: Write> Write for CancelWriter<'_, W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        check_cancelled(self.1)?;
        self.0.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        check_cancelled(self.1)?;
        self.0.flush()
    }
}

// Runs on the relay's blocking worker. All intermediate files are owned by the
// import until the SQLite transaction commits.
pub(super) fn convert(
    converter: &Path,
    directory: &Path,
    child: SessionId,
    folder: &Path,
    source_host: &str,
    destination_host: &str,
    history: PiForkHistory,
    cancelled: &AtomicBool,
) -> io::Result<Imported> {
    check_cancelled(cancelled)?;
    let stamp = axo_relay::current_timestamp();
    let private = PrivateDirectory::create(directory, child)?;
    let source = private.path.join("history.pi.jsonl");
    let mut input = CancelWriter(BufWriter::new(create_file(&source)?), cancelled);
    let retained_records = history.write_child(
        &mut input,
        child,
        folder,
        source_host,
        destination_host,
        &stamp,
    )?;
    input.flush()?;
    drop(input);
    let provenance = read_provenance(&source)?;
    let converted = private.path.join("converted.codex.jsonl");
    convert_with(converter, &source, &converted, cancelled)?;
    fs::remove_file(source)?;
    let rollout = private.path.join(format!(
        "rollout-{}-{child}.jsonl",
        stamp[..19].replace(':', "-")
    ));
    write_rollout(
        BufReader::new(File::open(&converted)?),
        &rollout,
        child,
        folder,
        &stamp,
        &provenance,
        cancelled,
    )?;
    fs::remove_file(converted)?;
    Ok(Imported {
        path: rollout,
        retained_records,
        private,
    })
}

fn create_file(path: &Path) -> io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(path)
}

fn read_provenance(path: &Path) -> io::Result<String> {
    let mut input = File::open(path)?;
    // write_child ends with a newline-terminated provenance record. Find its
    // start without scanning or retaining the earlier transcript.
    let end = input
        .metadata()?
        .len()
        .checked_sub(1)
        .ok_or_else(|| invalid("Fork provenance is missing"))?;
    let mut offset = end;
    let mut chunk = [0; 4096];
    while offset > 0 {
        let start = offset.saturating_sub(chunk.len() as u64);
        let bytes = &mut chunk[..(offset - start) as usize];
        input.seek(SeekFrom::Start(start))?;
        input.read_exact(bytes)?;
        if let Some(pos) = bytes.iter().rposition(|&byte| byte == b'\n') {
            offset = start + pos as u64 + 1;
            break;
        }
        offset = start;
    }
    input.seek(SeekFrom::Start(offset))?;
    let mut line = String::new();
    BufReader::new(input).read_line(&mut line)?;
    let provenance: Value = serde_json::from_str(&line)?;
    if provenance["customType"] != "axo_host_fork" {
        return Err(invalid("Fork provenance is missing"));
    }
    provenance["content"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| invalid("Fork provenance is invalid"))
}

struct RunningConverter(Child);

impl Drop for RunningConverter {
    fn drop(&mut self) {
        // Close the inherited stdout handle before the directory guard runs.
        // These calls are also safe after try_wait has already reaped the child.
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn convert_with(
    executable: &Path,
    source: &Path,
    converted: &Path,
    cancelled: &AtomicBool,
) -> io::Result<()> {
    check_cancelled(cancelled)?;
    let child = Command::new(executable)
        .args(["convert", "--from", "pi", "--to", "codex", "--no-carry"])
        .arg(source)
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .stdin(Stdio::null())
        .stdout(Stdio::from(create_file(converted)?))
        .stderr(Stdio::null())
        .spawn()?;
    wait_for_converter(child, cancelled, CONVERTER_TIMEOUT)
}

fn wait_for_converter(child: Child, cancelled: &AtomicBool, timeout: Duration) -> io::Result<()> {
    let mut child = RunningConverter(child);
    let deadline = Instant::now() + timeout;
    loop {
        check_cancelled(cancelled)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "ATXF conversion timed out",
            ));
        }
        if let Some(status) = child.0.try_wait()? {
            return if status.success() {
                Ok(())
            } else {
                Err(invalid("ATXF did not produce a Codex rollout"))
            };
        }
        std::thread::sleep(remaining.min(Duration::from_millis(20)));
    }
}

fn write_rollout(
    converted: impl BufRead,
    rollout: &Path,
    child: SessionId,
    folder: &Path,
    stamp: &str,
    expected_provenance: &str,
    cancelled: &AtomicBool,
) -> io::Result<()> {
    check_cancelled(cancelled)?;
    let mut lines = converted.lines();
    let header: Value = serde_json::from_str(
        &lines
            .next()
            .transpose()?
            .ok_or_else(|| invalid("ATXF returned no Codex history"))?,
    )?;
    if header["type"] != "session_meta" {
        return Err(invalid("ATXF did not return Codex session metadata first"));
    }
    let mut output = BufWriter::new(create_file(rollout)?);
    // Never carry over the source model, cwd, permissions, or base instructions.
    writeln!(
        output,
        "{}",
        json!({"timestamp":stamp,"type":"session_meta","payload":{
            "id":child,"timestamp":stamp,"cwd":folder,"originator":"atxf","cli_version":CODEX_VERSION,"source":"cli"
        }})
    )?;
    let mut provenance = 0;
    loop {
        check_cancelled(cancelled)?;
        let Some(line) = lines.next().transpose()? else {
            break;
        };
        let record: Value = serde_json::from_str(&line)?;
        let payload = &record["payload"];
        // Historical provider tool calls may have no matching result at the captured head.
        // Materialize them as historical developer text, not runnable Codex protocol items.
        let record = match (
            record["type"].as_str(),
            payload["type"].as_str(),
            payload["role"].as_str(),
        ) {
            (Some("response_item"), Some("message"), Some("user" | "assistant")) => record,
            (Some("response_item"), Some("message"), Some("developer")) => {
                if message_text(payload) == expected_provenance {
                    provenance += 1;
                }
                record
            }
            (
                Some("response_item"),
                Some(
                    "function_call"
                    | "function_call_output"
                    | "custom_tool_call"
                    | "custom_tool_call_output",
                ),
                _,
            ) => developer(
                stamp,
                &format!("Historical source tool record (not runnable): {payload}"),
            ),
            (Some("compacted"), _, _) => developer(
                stamp,
                &format!(
                    "Historical conversation summary: {}",
                    payload["message"].as_str().unwrap_or_default()
                ),
            ),
            (Some("response_item"), Some("reasoning"), _) => {
                // Provider reasoning blobs are not reusable by the destination model.
                developer(
                    stamp,
                    &format!(
                        "Historical source reasoning summary: {}",
                        payload["summary"]
                    ),
                )
            }
            (Some("turn_context"), _, _) => continue,
            _ => return Err(invalid("ATXF returned an unsupported Codex record")),
        };
        writeln!(output, "{record}")?;
    }
    if provenance != 1 {
        return Err(invalid("ATXF did not retain hidden fork provenance"));
    }
    output.flush()?;
    output.get_ref().sync_all()
}

fn developer(stamp: &str, text: &str) -> Value {
    json!({"timestamp":stamp,"type":"response_item","payload":{
        "type":"message","role":"developer","content":[{"type":"input_text","text":text}]
    }})
}

fn message_text(payload: &Value) -> String {
    payload["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    const STAMP: &str = "2026-11-21T00:00:00.000Z";

    #[test]
    fn normalizes_and_reads_messages_from_a_rollout_larger_than_64_mib() -> io::Result<()> {
        let child = SessionId::new_v4()?;
        let folder = std::env::temp_dir();
        let private = PrivateDirectory::create(&folder, child)?;
        let converted = private.path.join("converted.jsonl");
        let path = private.path.join("rollout.jsonl");
        let body = "x".repeat(1024 * 1024);
        let message = json!({"type":"response_item","payload":{
            "type":"message","role":"user","content":[{"type":"input_text","text":body}]
        }})
        .to_string();
        let mut file = BufWriter::new(create_file(&converted)?);
        writeln!(file, "{}", json!({"type":"session_meta"}))?;
        for _ in 0..65 {
            writeln!(file, "{message}")?;
        }
        writeln!(file, "{}", developer(STAMP, "provenance"))?;
        file.flush()?;
        drop(file);
        let cancelled = AtomicBool::new(false);
        write_rollout(
            BufReader::new(File::open(converted)?),
            &path,
            child,
            &folder,
            STAMP,
            "provenance",
            &cancelled,
        )?;
        assert!(fs::metadata(&path)?.len() > 64 * 1024 * 1024);
        let imported = Imported {
            path: path.clone(),
            retained_records: 65,
            private,
        };
        let mut count = 0;
        imported.for_each_message(&cancelled, |index, role, text| {
            assert_eq!(index, count);
            assert_eq!(role, "user");
            assert_eq!(text, body);
            count += 1;
            Ok(())
        })?;
        assert_eq!(count, 65);
        drop(imported);
        assert!(!path.exists());
        Ok(())
    }

    #[test]
    fn finds_provenance_across_tail_chunks() -> io::Result<()> {
        let private = PrivateDirectory::create(&std::env::temp_dir(), SessionId::new_v4()?)?;
        let path = private.path.join("history.jsonl");
        let content = "🌱".repeat(4500);
        let mut file = create_file(&path)?;
        writeln!(file, "{}", json!({"content":"not provenance"}))?;
        writeln!(
            file,
            "{}",
            json!({"customType":"axo_host_fork","content":content})
        )?;
        drop(file);
        assert_eq!(read_provenance(&path)?, content);
        Ok(())
    }

    #[test]
    fn late_invalid_pi_entry_cleans_up_before_spawning_converter() -> io::Result<()> {
        let folder = std::env::temp_dir();
        let workspace = PrivateDirectory::create(&folder, SessionId::new_v4()?)?;
        let child = SessionId::new_v4()?;
        let lines = [
            r#"{"type":"session","version":3,"id":"source","cwd":"/source"}"#,
            r#"{"type":"message","id":"first","parentId":null}"#,
            r#"{"type":"message","id":"last","parentId":"missing"}"#,
        ];
        let history = PiForkHistory::open(lines.into_iter().map(|line| Ok(line.to_owned())))?;
        let error = convert(
            &workspace.path.join("not-an-executable"),
            &workspace.path,
            child,
            &folder,
            "source",
            "destination",
            history,
            &AtomicBool::new(false),
        )
        .err()
        .expect("invalid history must fail");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(!workspace.path.join(child.to_string()).exists());
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn converter_timeout_and_cancellation_release_stdout() -> io::Result<()> {
        let private = PrivateDirectory::create(&std::env::temp_dir(), SessionId::new_v4()?)?;
        for cancelled in [false, true] {
            let spool = private.path.join("stdout");
            let worker = std::env::current_exe()?;
            let child = Command::new(worker)
                .args([
                    "--ignored",
                    "--exact",
                    "windows::fork_import::tests::sleeping_converter",
                ])
                .env("AXO_TEST_SLEEPING_CONVERTER", "1")
                .stdout(Stdio::from(create_file(&spool)?))
                .spawn()?;
            let error =
                wait_for_converter(child, &AtomicBool::new(cancelled), Duration::ZERO).unwrap_err();
            assert_eq!(
                error.kind(),
                if cancelled {
                    io::ErrorKind::Other
                } else {
                    io::ErrorKind::TimedOut
                }
            );
            fs::remove_file(&spool)?;
        }
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "subprocess fixture"]
    fn sleeping_converter() {
        if std::env::var_os("AXO_TEST_SLEEPING_CONVERTER").is_some() {
            std::thread::sleep(Duration::from_secs(10));
        }
    }
}
