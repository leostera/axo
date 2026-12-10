//! Lossy `messages` history reader over Pi JSONL transcripts (`dev.leostera.mcp/managed-agents` §5.6 & §9).

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

use axo_managed_agents::{
    HistoryCursor, HistoryDirection, HistoryItem, HistoryItemKind, HistoryTool, ManagedId,
};
use serde_json::Value;

/// Maximum bytes kept verbatim in a single history text or tool output field before truncation.
const MAX_FIELD_BYTES: usize = 32 * 1024;

/// Reads a Pi JSONL transcript and converts user, assistant, tool_call, and tool_result entries
/// into chronological [`HistoryItem`] values, tagging user messages with `submissionId` whenever
/// a preceding `axo.command` receipt matches a submission in `sub_by_cmd`.
pub(crate) fn read_messages(
    path: &Path,
    sub_by_cmd: &HashMap<String, ManagedId>,
) -> Vec<HistoryItem> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let mut reader = BufReader::new(file);
    let mut items = Vec::new();
    let mut pending_command_id: Option<String> = None;
    let mut seq: usize = 0;

    let mut raw_line = Vec::new();
    loop {
        raw_line.clear();
        match reader.read_until(b'\n', &mut raw_line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let Ok(line) = std::str::from_utf8(&raw_line) else {
            // Torn non-UTF-8 line from a crash mid-write: skip only this line.
            continue;
        };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let entry_type = entry["type"].as_str().unwrap_or_default();
        if entry_type == "custom" && entry["customType"].as_str() == Some("axo.command") {
            if let Some(cmd_id) = entry["data"]["commandId"].as_str() {
                pending_command_id = Some(cmd_id.to_ascii_lowercase());
            }
            continue;
        }
        if entry_type != "message" {
            continue;
        }
        seq += 1;
        let base_id = sanitize_id(
            entry["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("m"),
            seq,
        );
        let at = normalize_timestamp(entry["timestamp"].as_str());
        let msg = &entry["message"];
        let role = msg["role"].as_str().unwrap_or_default();

        match role {
            "user" => {
                let submission_id = pending_command_id
                    .take()
                    .and_then(|cid| sub_by_cmd.get(&cid).cloned());
                let raw_text = extract_text(&msg["content"]);
                let (text, truncated) = clamp_text(raw_text);
                items.push(HistoryItem {
                    id: managed_id(&base_id, seq),
                    at,
                    kind: HistoryItemKind::User,
                    submission_id,
                    text: Some(text),
                    truncated: truncated.then_some(true),
                    tool: None,
                    meta: None,
                });
            }
            "assistant" => {
                pending_command_id = None;
                match &msg["content"] {
                    Value::String(s) => {
                        if !s.is_empty() {
                            let (text, truncated) = clamp_text(s.clone());
                            items.push(HistoryItem {
                                id: managed_id(&base_id, seq),
                                at,
                                kind: HistoryItemKind::Assistant,
                                submission_id: None,
                                text: Some(text),
                                truncated: truncated.then_some(true),
                                tool: None,
                                meta: None,
                            });
                        }
                    }
                    Value::Array(blocks) => {
                        let mut text_parts: Vec<&str> = Vec::new();
                        let mut tool_calls: Vec<(usize, &Value)> = Vec::new();
                        for (idx, block) in blocks.iter().enumerate() {
                            match block["type"].as_str() {
                                Some("text") => {
                                    if let Some(t) = block["text"].as_str() {
                                        text_parts.push(t);
                                    }
                                }
                                Some("toolCall") => {
                                    tool_calls.push((idx, block));
                                }
                                _ => {}
                            }
                        }
                        let joined = text_parts.join("\n");
                        if !joined.is_empty() {
                            let (text, truncated) = clamp_text(joined);
                            let item_id = if tool_calls.is_empty() {
                                managed_id(&base_id, seq)
                            } else {
                                managed_id(&format!("{base_id}_text"), seq)
                            };
                            items.push(HistoryItem {
                                id: item_id,
                                at: at.clone(),
                                kind: HistoryItemKind::Assistant,
                                submission_id: None,
                                text: Some(text),
                                truncated: truncated.then_some(true),
                                tool: None,
                                meta: None,
                            });
                        }
                        for (idx, block) in tool_calls {
                            let call_id = managed_id(
                                block["id"]
                                    .as_str()
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or("call"),
                                seq,
                            );
                            let name = block["name"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .unwrap_or("tool")
                                .to_owned();
                            let input = block.get("arguments").cloned();
                            items.push(HistoryItem {
                                id: managed_id(&format!("{base_id}_c{idx}"), seq),
                                at: at.clone(),
                                kind: HistoryItemKind::ToolCall,
                                submission_id: None,
                                text: None,
                                truncated: None,
                                tool: Some(HistoryTool {
                                    call_id,
                                    name,
                                    input,
                                    output: None,
                                    is_error: None,
                                }),
                                meta: None,
                            });
                        }
                    }
                    _ => {}
                }
            }
            "toolResult" => {
                pending_command_id = None;
                let call_id = managed_id(
                    msg["toolCallId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("call"),
                    seq,
                );
                let name = msg["toolName"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("tool")
                    .to_owned();
                let is_error = msg["isError"].as_bool();
                let (output, truncated) = clamp_text(extract_text(&msg["content"]));
                items.push(HistoryItem {
                    id: managed_id(&base_id, seq),
                    at,
                    kind: HistoryItemKind::ToolResult,
                    submission_id: None,
                    text: None,
                    truncated: truncated.then_some(true),
                    tool: Some(HistoryTool {
                        call_id,
                        name,
                        input: None,
                        output: Some(output),
                        is_error,
                    }),
                    meta: None,
                });
            }
            _ => {}
        }
    }

    items
}

/// Paginates chronological `items` according to `from`, `cursor`, and `limit`, always returning
/// items in chronological order within the page (§5.6).
pub(crate) fn paginate(
    items: Vec<HistoryItem>,
    from: HistoryDirection,
    cursor: Option<HistoryCursor>,
    limit: usize,
) -> (Vec<HistoryItem>, Option<String>) {
    let total = items.len();
    let direction = cursor.as_ref().map_or(from, |c| c.direction);

    match direction {
        HistoryDirection::Start => {
            let start = cursor.map_or(0, |c| c.index).min(total);
            let end = start.saturating_add(limit).min(total);
            let page = items[start..end].to_vec();
            let next_cursor = (end < total).then(|| {
                HistoryCursor {
                    direction: HistoryDirection::Start,
                    index: end,
                }
                .encode()
            });
            (page, next_cursor)
        }
        HistoryDirection::End => {
            let end = cursor.map_or(total, |c| c.index).min(total);
            let start = end.saturating_sub(limit);
            let page = items[start..end].to_vec();
            let next_cursor = (start > 0).then(|| {
                HistoryCursor {
                    direction: HistoryDirection::End,
                    index: start,
                }
                .encode()
            });
            (page, next_cursor)
        }
    }
}

fn managed_id(raw: &str, seq: usize) -> ManagedId {
    ManagedId::parse(sanitize_id(raw, seq))
        .unwrap_or_else(|_| ManagedId::parse(format!("m_{seq}")).expect("valid fallback id"))
}

fn sanitize_id(raw: &str, seq: usize) -> String {
    let clean: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(64)
        .collect();
    if clean.is_empty() {
        format!("m_{seq}")
    } else {
        clean
    }
}

fn normalize_timestamp(ts: Option<&str>) -> String {
    match ts {
        Some(s) if !s.is_empty() => s.to_owned(),
        _ => "1970-01-01T00:00:00Z".to_owned(),
    }
}

fn extract_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                if block["type"].as_str() == Some("text") {
                    block["text"].as_str()
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn clamp_text(text: String) -> (String, bool) {
    if text.len() <= MAX_FIELD_BYTES {
        return (text, false);
    }
    let mut end = MAX_FIELD_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_owned(), true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_user_receipt_tool_calls_and_paginates_both_directions() {
        let dir = std::env::temp_dir().join(format!(
            "axo-managed-history-{}",
            axo_protocol::new_uuid_v4().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("session.jsonl");
        let cmd_id = "11111111-1111-4111-8111-111111111111";
        let sub_id = ManagedId::parse("sub_1").unwrap();
        let lines = [
            json!({"type":"session","id":"s1"}),
            json!({"type":"custom","customType":"axo.command","data":{"commandId":cmd_id}}),
            json!({"type":"message","id":"e1","timestamp":"2026-12-10T10:00:00Z","message":{"role":"user","content":[{"type":"text","text":"run echo"}]}}),
            json!({"type":"message","id":"e2","timestamp":"2026-12-10T10:00:01Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"echo","arguments":{"x":1}}]}}),
            json!({"type":"message","id":"e3","timestamp":"2026-12-10T10:00:02Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"echo","isError":false,"content":[{"type":"text","text":"ok"}]}}),
            json!({"type":"message","id":"e4","timestamp":"2026-12-10T10:00:03Z","message":{"role":"assistant","content":[{"type":"text","text":"all done"}]}}),
        ];
        std::fs::write(
            &file,
            lines
                .iter()
                .map(|v| v.to_string())
                .collect::<Vec<_>>()
                .join("\n")
                + "\n",
        )
        .unwrap();

        let mut map = HashMap::new();
        map.insert(cmd_id.to_owned(), sub_id.clone());
        let items = read_messages(&file, &map);
        assert_eq!(items.len(), 4);
        assert_eq!(items[0].kind, HistoryItemKind::User);
        assert_eq!(items[0].submission_id.as_ref(), Some(&sub_id));
        assert_eq!(items[1].kind, HistoryItemKind::ToolCall);
        assert_eq!(items[1].tool.as_ref().unwrap().call_id.as_str(), "c1");
        assert_eq!(items[2].kind, HistoryItemKind::ToolResult);
        assert_eq!(items[2].tool.as_ref().unwrap().call_id.as_str(), "c1");
        assert_eq!(items[3].kind, HistoryItemKind::Assistant);
        assert_eq!(items[3].text.as_deref(), Some("all done"));

        // Forward pagination matches backward pagination when reassembled
        let mut forward = Vec::new();
        let mut cur = None;
        loop {
            let decoded = cur.as_deref().and_then(|c| HistoryCursor::decode(c).ok());
            let (page, next) = paginate(items.clone(), HistoryDirection::Start, decoded, 2);
            forward.extend(page.into_iter().map(|i| i.id.as_str().to_owned()));
            cur = next;
            if cur.is_none() {
                break;
            }
        }
        let mut backward_pages = Vec::new();
        let mut cur = None;
        loop {
            let decoded = cur.as_deref().and_then(|c| HistoryCursor::decode(c).ok());
            let (page, next) = paginate(items.clone(), HistoryDirection::End, decoded, 2);
            backward_pages.insert(
                0,
                page.into_iter()
                    .map(|i| i.id.as_str().to_owned())
                    .collect::<Vec<_>>(),
            );
            cur = next;
            if cur.is_none() {
                break;
            }
        }
        let backward: Vec<String> = backward_pages.into_iter().flatten().collect();
        assert_eq!(forward, backward);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
