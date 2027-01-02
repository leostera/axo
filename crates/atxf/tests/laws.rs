//! The converter laws (SPEC §11.1), integrity and reconciliation, on the repository's fixtures and examples.
//!
//! Generated cases run through both implementations in `scripts/cross-check-generated.ts`, which requires the
//! same bytes from both; these tests hold the laws for the Rust crate on its own.

use std::path::{Path, PathBuf};

use atxf::equivalence::{conversation_view, format_view};
use atxf::integrity::{add_integrity, prove_inclusion, verify_inclusion, verify_integrity};
use atxf::json::Value;
use atxf::patch::json_equal;
use atxf::reconcile::{in_sync, reconcile};
use atxf::transcript::Record;
use atxf::{Severity, Transcript, formats, parse_transcript, serialize_transcript, validate_transcript};

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata")
}

fn read(path: &str) -> String {
    std::fs::read_to_string(repo().join(path)).unwrap_or_else(|e| panic!("{path}: {e}"))
}

const FIXTURES: [(&str, &str); 6] = [
    ("claude-code", "fixtures/claude-code/harbor-hello.jsonl"),
    ("codex", "fixtures/codex/rollout-hand-built.jsonl"),
    ("gemini-cli", "fixtures/gemini-cli/session-hand-built.jsonl"),
    ("opencode", "fixtures/opencode/export-hand-built.json"),
    ("opencode", "fixtures/opencode/export-2.0.20.json"),
    ("pi", "fixtures/pi/session-every-field.jsonl"),
];

fn examples() -> Vec<(String, Transcript)> {
    let mut paths: Vec<PathBuf> = std::fs::read_dir(repo().join("examples"))
        .expect("examples/")
        .map(|e| e.expect("entry").path())
        .filter(|p| p.to_string_lossy().ends_with(".atxf.jsonl"))
        .collect();
    paths.sort();
    paths
        .into_iter()
        .map(|p| {
            let text = std::fs::read_to_string(&p).expect("example");
            (p.file_name().unwrap().to_string_lossy().into_owned(), parse_transcript(&text).expect("example parses"))
        })
        .collect()
}

fn errors(text: &str) -> Vec<String> {
    validate_transcript(text)
        .diagnostics
        .into_iter()
        .filter(|d| d.severity == Severity::Error)
        .map(|d| format!("{}: {}", d.line, d.message))
        .collect()
}

/// A transcript without hashes and seals, for comparing content.
fn unsealed(transcript: &Transcript) -> Transcript {
    let mut header = atxf::integrity::without_hash(&transcript.header);
    header.shift_remove("integrity");
    Transcript { header, records: transcript.records.iter().filter(|r| r.kind() != "seal").map(atxf::integrity::without_hash).collect() }
}

#[test]
fn examples_are_valid() {
    for (name, transcript) in examples() {
        assert_eq!(errors(&serialize_transcript(&transcript)), Vec::<String>::new(), "{name}");
    }
}

#[test]
fn fixtures_round_trip_byte_for_byte_and_decode_to_valid_transcripts() {
    for (agent, path) in FIXTURES {
        let format = formats::by_agent(agent).expect("agent");
        let text = read(path);
        let transcript = format.to_atxf(&text, true).expect("decodes");
        assert_eq!(format.from_atxf(&transcript, true).expect("encodes"), text, "{path}");
        assert_eq!(errors(&serialize_transcript(&transcript)), Vec::<String>::new(), "{path}");
    }
}

/// The transcript without `native` on its header and records, nor the digest of the file it was read from: what
/// remains when native is dropped.
fn stripped(transcript: &Transcript) -> Transcript {
    let strip = |map: &atxf::json::Map| {
        let mut map = map.clone();
        map.shift_remove("native");
        map
    };
    // The digest is of the file's bytes, which a file written without native need not reproduce.
    let mut header = strip(&transcript.header);
    if let Some(Value::Object(fidelity)) = header.get_mut("fidelity") {
        fidelity.shift_remove("nativeDigest");
    }
    Transcript { header, records: transcript.records.iter().map(strip).collect() }
}

fn entries(text: &str) -> Vec<Value> {
    text.lines().filter(|l| !l.trim().is_empty()).map(|l| atxf::json::parse(l).unwrap_or_else(|_| Value::String(l.to_string()))).collect()
}

#[test]
fn without_native_a_fixture_writes_back_every_entry_and_reads_back_the_same() {
    for (agent, path) in FIXTURES {
        let format = formats::by_agent(agent).expect("agent");
        let text = read(path);
        let transcript = stripped(&format.to_atxf(&text, false).expect("decodes"));
        let Some(written) = format.from_atxf_tree(&transcript) else { continue };
        let (back, original) = (entries(&written), entries(&text));
        assert_eq!(back.len(), original.len(), "{path}");
        for (index, (a, b)) in back.iter().zip(&original).enumerate() {
            assert!(json_equal(a, b), "{path}: entry {} differs:\n{a}\n{b}", index + 1);
        }
        let again = stripped(&format.to_atxf(&written, false).expect("decodes again"));
        assert_eq!(serialize_transcript(&again), serialize_transcript(&transcript), "{path}");
    }
}

/// `stripped`, without what the reader says of native records, a `fidelity` left empty, or hashes and seals.
fn comparable(transcript: &Transcript) -> Transcript {
    let mut transcript = stripped(transcript);
    if let Some(Value::Object(fidelity)) = transcript.header.get_mut("fidelity") {
        fidelity.shift_remove("native");
        if fidelity.is_empty() {
            transcript.header.shift_remove("fidelity");
        }
    }
    transcript.header.shift_remove("integrity");
    transcript.header.shift_remove("hash");
    for record in &mut transcript.records {
        record.shift_remove("hash");
    }
    transcript
}

#[test]
fn without_native_any_transcript_written_as_a_whole_tree_reads_back_as_itself() {
    for (name, transcript) in examples() {
        for format in formats::all() {
            let Some(written) = format.from_atxf_tree(&transcript) else { continue };
            let back = format.to_atxf(&written, false).expect("decodes");
            // Equal as JSON: a patch restores values, and the order of keys is what only native keeps.
            let (back, expected) = (comparable(&back).to_value(), comparable(&transcript).to_value());
            assert!(json_equal(&back, &expected), "{name} through {}:\n{back}\n{expected}", format.agent());
        }
    }
}

#[test]
fn carry_restores_any_transcript_through_any_format() {
    for (name, transcript) in examples() {
        for format in formats::all() {
            let native = format.from_atxf(&transcript, true).expect("encodes");
            let back = format.to_atxf(&native, true).expect("decodes");
            assert_eq!(unsealed(&back), unsealed(&transcript), "{name} through {}", format.agent());
        }
    }
}

#[test]
fn without_carry_the_file_still_holds_the_same_conversation() {
    let mut transcripts = examples();
    for (agent, path) in FIXTURES {
        transcripts.push((path.to_string(), formats::by_agent(agent).unwrap().to_atxf(&read(path), false).unwrap()));
    }
    for (name, transcript) in transcripts {
        for format in formats::all() {
            let written = format.to_atxf(&format.from_atxf(&transcript, false).expect("encodes"), false).expect("decodes");
            let view = |t: &Transcript| format_view(format.agent(), conversation_view(t, false));
            assert_eq!(view(&written), view(&transcript), "{name} through {}", format.agent());
        }
    }
}

#[test]
fn hashes_verify_and_tampering_is_found() {
    for (name, transcript) in examples() {
        let sealed = add_integrity(&transcript, None).expect("hashes");
        assert_eq!(verify_integrity(&sealed), vec![], "{name}");
        let Some(index) = sealed.records.iter().position(|r| r.kind() == "message") else { continue };
        let mut tampered = sealed.clone();
        tampered.records[index].insert("time".into(), Value::String("2000-01-01T00:00:00Z".into()));
        assert!(!verify_integrity(&tampered).is_empty(), "{name}: a changed record must not verify");
    }
}

#[test]
fn inclusion_proofs_verify_for_every_record_of_a_sealed_example() {
    let text = read("examples/sealed.atxf.jsonl");
    let sealed = parse_transcript(&text).unwrap();
    assert_eq!(verify_integrity(&sealed), vec![]);
    for record in sealed.records.iter().filter(|r| r.kind() != "seal") {
        let proof = prove_inclusion(&sealed, record.id()).expect("proof");
        assert!(verify_inclusion(&proof), "{}", record.id());
    }
}

/// The copies of a transcript a session would leave on two machines: a shared prefix, then each one's own records.
fn diverged(transcript: &Transcript) -> (Transcript, Transcript) {
    let cut = transcript.records.len() / 2;
    let a = Transcript { header: transcript.header.clone(), records: transcript.records.clone() };
    let mut b = Transcript { header: transcript.header.clone(), records: transcript.records[..cut].to_vec() };
    let parent = b.records.iter().rev().find(|r| r.is_tree()).map(|r| Value::String(r.id().to_string())).unwrap_or(Value::Null);
    let other = serde_json::json!({ "type": "message", "id": "other-1", "parentId": parent, "time": "2030-01-01T00:00:00Z", "role": "user", "content": "elsewhere" });
    b.records.push(other.as_object().unwrap().clone());
    (unsealed(&a), unsealed(&b))
}

#[test]
fn reconciling_keeps_every_record_once_whatever_the_order() {
    for (name, transcript) in examples() {
        let (a, b) = diverged(&transcript);
        let ab = reconcile(&[a.clone(), b.clone()], None).expect("reconciles");
        let ba = reconcile(&[b.clone(), a.clone()], None).expect("reconciles");
        assert_eq!(serialize_transcript(&ab.transcript), serialize_transcript(&ba.transcript), "{name}: commutative");
        let again = reconcile(&[ab.transcript.clone(), a.clone()], None).expect("reconciles");
        assert!(in_sync(&again.transcript, &ab.transcript).unwrap(), "{name}: idempotent");
        let keys = atxf::reconcile::reconciliation_keys(&ab.transcript).unwrap();
        for copy in [&a, &b] {
            assert!(atxf::reconcile::reconciliation_keys(copy).unwrap().is_subset(&keys), "{name}: no record is lost");
        }
        assert_eq!(errors(&serialize_transcript(&ab.transcript)), Vec::<String>::new(), "{name}: valid");
    }
}

#[test]
fn reconciling_sealed_copies_seals_the_result() {
    let sealed = parse_transcript(&read("examples/sealed.atxf.jsonl")).unwrap();
    let result = reconcile(&[sealed.clone(), sealed], None).unwrap();
    assert!(result.problems.is_empty());
    assert_eq!(verify_integrity(&result.transcript), vec![]);
    assert!(result.transcript.records.iter().any(|r| r.kind() == "seal" && r.id().starts_with("seal~")));
}

#[test]
fn canonical_json_orders_integer_like_keys_as_strings() {
    let value: Value = serde_json::from_str(r#"{"b":1,"4":null,"":"","a":[{"z":1,"10":2}],"n":1e21}"#).unwrap();
    assert_eq!(atxf::canonical::canonical_json(&value), r#"{"":"","4":null,"a":[{"10":2,"z":1}],"b":1,"n":1e+21}"#);
}

/// A transcript from another agent with a model switch, under session `id`, with the same record ids every time.
fn with_model_switch(id: &str) -> Transcript {
    parse_transcript(&format!(
        concat!(
            r#"{{"type":"transcript","atxf":"0.1","id":"{id}","time":"2026-01-01T00:00:00.000Z","source":{{"agent":"pi","format":"pi/session-jsonl","sessionId":"{id}"}}}}"#, "\n",
            r#"{{"type":"settings","id":"r1","parentId":null,"time":"2026-01-01T00:00:01.000Z","model":{{"provider":"anthropic","id":"claude"}}}}"#, "\n",
            r#"{{"type":"message","id":"r2","parentId":"r1","time":"2026-01-01T00:00:02.000Z","role":"user","content":"hello"}}"#, "\n",
        ),
        id = id
    ))
    .expect("transcript parses")
}

fn opencode_session(text: &str) -> (String, Vec<String>) {
    let export: serde_json::Value = serde_json::from_str(text).expect("export parses");
    let ids = export["messages"].as_array().expect("messages").iter().map(|m| m["id"].as_str().expect("id").to_string()).collect();
    (export["info"]["id"].as_str().expect("session id").to_string(), ids)
}

// OpenCode message ids are unique across all of its sessions, so ids written for one session must never be written
// for another, while writing the same transcript for the same session again must give the same ids.
#[test]
fn opencode_message_ids_are_scoped_to_the_session_they_are_written_for() {
    let opencode = formats::by_agent("opencode").unwrap();
    let (_, a) = opencode_session(&opencode.from_atxf(&with_model_switch("ses_a"), true).unwrap());
    let (_, b) = opencode_session(&opencode.from_atxf(&with_model_switch("ses_b"), true).unwrap());
    assert!(a.iter().all(|id| !b.contains(id)), "{a:?} and {b:?} share ids");

    let shared = with_model_switch("shared");
    let for_a = opencode.from_atxf_for(&shared, true, Some("ses_a")).unwrap();
    let (session, a) = opencode_session(&for_a);
    let (_, b) = opencode_session(&opencode.from_atxf_for(&shared, true, Some("ses_b")).unwrap());
    assert_eq!(session, "ses_a");
    assert!(a.iter().all(|id| !b.contains(id)), "{a:?} and {b:?} share ids");
    assert_eq!(for_a, opencode.from_atxf_for(&shared, true, Some("ses_a")).unwrap());
    let back = opencode.to_atxf(&for_a, true).unwrap();
    assert_eq!(back, shared);

    let text = read("fixtures/opencode/export-2.0.20.json");
    let (own_session, own) = opencode_session(&text);
    let native = opencode.to_atxf(&text, true).unwrap();
    let (_, other) = opencode_session(&opencode.from_atxf_for(&native, true, Some("ses_other")).unwrap());
    assert!(other.iter().all(|id| !own.contains(id)), "{other:?} reuses {own:?}");
    assert_eq!(opencode.from_atxf_for(&native, true, Some(&own_session)).unwrap(), text);
}

/// Pushes `lines` through `stream` and returns the records.
fn pushed(stream: &mut formats::PiStream, lines: &[&str]) -> Vec<atxf::json::Map> {
    lines.iter().flat_map(|line| stream.push(line)).collect()
}

#[test]
fn a_pi_stream_reads_what_to_atxf_reads_and_resumes_from_its_state_after_any_line() {
    let text = read("fixtures/pi/session-every-field.jsonl");
    let lines: Vec<&str> = text.lines().collect();
    let whole = formats::by_agent("pi").expect("pi").to_atxf(&text, true).expect("decodes");
    let mut stream = formats::PiStream::new(true);
    let records = pushed(&mut stream, &lines);
    let mut header = whole.header.clone();
    if let Some(Value::Object(fidelity)) = header.get_mut("fidelity") {
        fidelity.shift_remove("nativeDigest");
    }
    let streamed = stream.header().cloned().expect("a header");
    // The stream's header has no digest of the file, so its records hash against a header of their own.
    assert_eq!(atxf::integrity::without_hash(&streamed), atxf::integrity::without_hash(&header));
    assert_eq!(records.len(), whole.records.len());
    for cut in 0..=lines.len() {
        let mut first = formats::PiStream::new(true);
        let mut got = pushed(&mut first, &lines[..cut]);
        let saved = atxf::json::parse(&atxf::json::stringify(&first.state())).expect("JSON");
        let mut resumed = formats::PiStream::resume(&saved).expect("resumes");
        got.extend(pushed(&mut resumed, &lines[cut..]));
        assert_eq!(got, records, "cut after line {cut}");
        assert_eq!(resumed.header(), Some(&streamed), "cut after line {cut}");
    }
    let mut other = stream.state();
    other["stream"] = Value::String("pi/session-jsonl stream 0".into());
    assert!(formats::PiStream::resume(&other).is_err());
}
