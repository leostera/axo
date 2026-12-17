//! Wire declarations and task-result envelopes for Axo's remote `/mcp` relay surface
//! (`axo.remote.mcp` in `crates/axo-server/src/remote.rs`).

use serde_json::{Value, json};

pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
pub const MCP_PROTOCOL_VERSION_2026: &str = "2026-07-28";

const TASK_TTL_MS: u64 = 3_600_000;
const TASK_POLL_INTERVAL_MS: u64 = 2_000;

pub fn server_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn managed_agents_capabilities() -> Value {
    let harnesses: Vec<Value> = axo_protocol::agent::AgentKind::ALL
        .iter()
        .map(|kind| {
            let caps = kind.capabilities().deliveries;
            let mut deliveries = Vec::new();
            if caps.follow_up {
                deliveries.push("followUp");
            }
            if caps.steer {
                deliveries.push("steer");
            }
            deliveries.push("turn");
            if caps.interrupt {
                deliveries.push("interrupt");
            }
            json!({
                "id": kind.as_str(),
                "deliveries": deliveries,
            })
        })
        .collect();
    json!({
        "harnesses": harnesses,
        "isolation": "none",
        "workspaces": "path",
        "delete": ["archive"],
        "history": ["messages"]
    })
}

fn sessions_capabilities() -> Value {
    json!({
        "schemaVersion": "draft",
        "entryKinds": ["user", "assistant", "thinking", "toolCall", "toolResult", "note", "custom"],
        "formats": ["atxf", "pi", "claude", "codex", "opencode"],
        "operations": {
            "fork": true,
            "rebase": true,
            "merge": true,
            "redact": true,
            "translate": true,
            "search": true,
            "share": false
        },
        "maxAppendBatch": axo_managed_agents::sessions::session_limits::APPEND_BATCH_MAX
    })
}

pub fn managed_extensions_block() -> Value {
    json!({
        axo_managed_agents::EXTENSION_ID: managed_agents_capabilities(),
        axo_managed_agents::sessions::SESSIONS_EXTENSION_ID: sessions_capabilities(),
        axo_managed_agents::TASKS_EXTENSION_ID: {},
        "dev.leostera.mcp/timers": {
            "durable": false,
            "minDelayMs": 1,
            "maxDelayMs": 2_592_000_000u64,
            "minIntervalMs": 1000,
            "maxTimersPerOwner": 32,
            "deliveries": ["followUp", "steer", "prompt"]
        },
        "dev.leostera.mcp/terminals": {
            "supportsAnsiReads": false,
            "supportsResize": true,
            "supportsSignals": true,
            "supportsResourceSubscriptions": false,
            "maxScrollbackLines": 10000,
            "maxWriteBytes": 65536
        },
        "dev.leostera.mcp/computer-use": {
            "platform": if cfg!(target_os = "macos") { "macos" } else if cfg!(target_os = "linux") { "linux" } else { "windows" },
            "backgroundExecution": cfg!(target_os = "macos"),
            "accessibility": true,
            "screenCapture": true,
            "inputSideChannel": true,
            "sudoSideChannel": cfg!(target_os = "linux"),
            "maxSteps": 32,
            "supportedActions": [
                "click", "double_click", "right_click", "type_text", "set_value",
                "press_key", "hotkey", "scroll", "drag", "invoke_menu",
                "launch_app", "bring_to_front", "set_window_frame"
            ]
        }
    })
}

fn is_terminal_submission_state(state: &str) -> bool {
    matches!(state, "completed" | "cancelled" | "failed" | "dropped")
}

pub fn create_task_result(submission: &Value) -> Value {
    let state = submission["state"].as_str().unwrap_or("queued");
    json!({
        "resultType": "task",
        "taskId": submission["id"],
        "status": if is_terminal_submission_state(state) { "completed" } else { "working" },
        "createdAt": submission["createdAt"],
        "lastUpdatedAt": submission["updatedAt"],
        "ttlMs": TASK_TTL_MS,
        "pollIntervalMs": TASK_POLL_INTERVAL_MS,
    })
}

pub fn task_get_result(submission: &Value) -> Value {
    let state = submission["state"].as_str().unwrap_or("queued");
    if is_terminal_submission_state(state) {
        let structured = json!({ "submission": submission });
        json!({
            "resultType": "complete",
            "taskId": submission["id"],
            "status": "completed",
            "result": {
                "structuredContent": structured,
                "content": [{ "type": "text", "text": structured.to_string() }],
            }
        })
    } else {
        create_task_result(submission)
    }
}

pub fn task_summary_item(submission: &Value) -> Value {
    let state = submission["state"].as_str().unwrap_or("queued");
    json!({
        "taskId": submission["id"],
        "status": if is_terminal_submission_state(state) { "completed" } else { "working" },
        "createdAt": submission["createdAt"],
        "lastUpdatedAt": submission["updatedAt"],
        "ttlMs": TASK_TTL_MS,
        "pollIntervalMs": TASK_POLL_INTERVAL_MS,
    })
}

fn tool_decl(
    name: &str,
    description: &str,
    properties: Value,
    required: &[&str],
    read_only: bool,
    destructive: bool,
) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false
        },
        "annotations": {
            "readOnlyHint": read_only,
            "destructiveHint": destructive,
            "openWorldHint": false
        }
    })
}

/// Tool declarations served by a single axod host over `axo.remote.mcp`.
pub fn managed_agent_tool_declarations() -> Vec<Value> {
    vec![
        tool_decl("agents_create", "Create a managed agent or attach compute to an existing session.", json!({
            "idempotencyKey": { "type": "string", "minLength": 8, "maxLength": 128 },
            "harness": { "type": "string" },
            "name": { "type": "string", "minLength": 1, "maxLength": 80 },
            "emoji": { "type": "string", "minLength": 1, "maxLength": 16 },
            "sessionId": { "type": "string", "minLength": 1, "maxLength": 128 },
            "model": { "type": "string" },
            "instructions": { "type": "string", "maxLength": 100000 },
            "workspace": { "type": "string" }
        }), &["idempotencyKey", "harness"], false, false),
        tool_decl("agents_list", "List visible managed agents.", json!({
            "harness": { "type": "string" },
            "status": { "type": "string" },
            "cursor": { "type": "string" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
        }), &[], true, false),
        tool_decl("agents_get", "Get metadata for one managed agent.", json!({
            "agentId": { "type": "string" }
        }), &["agentId"], true, false),
        tool_decl("agents_prompt", "Send a prompt to a managed agent.", json!({
            "agentId": { "type": "string" },
            "requestId": { "type": "string", "minLength": 8, "maxLength": 128 },
            "text": { "type": "string", "minLength": 1, "maxLength": 100000 },
            "delivery": { "type": "string", "enum": ["followUp", "steer", "turn", "interrupt"] }
        }), &["agentId", "requestId", "text"], false, false),
        tool_decl("agents_submission", "Read status and reply of a submission.", json!({
            "agentId": { "type": "string" },
            "submissionId": { "type": "string" }
        }), &["agentId", "submissionId"], true, false),
        tool_decl("agents_history", "Read paginated conversation history of an agent.", json!({
            "agentId": { "type": "string" },
            "cursor": { "type": "string" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
            "direction": { "type": "string", "enum": ["backward", "forward"] },
            "includeTools": { "type": "boolean" }
        }), &["agentId"], true, false),
        tool_decl("agents_cancel", "Cancel an agent's active turn or submission.", json!({
            "agentId": { "type": "string" },
            "submissionId": { "type": "string" }
        }), &["agentId"], false, false),
        tool_decl("agents_delete", "Archive a managed agent.", json!({
            "agentId": { "type": "string" },
            "mode": { "type": "string", "enum": ["archive", "erase"] }
        }), &["agentId"], false, true),
        tool_decl("agents_update", "Update a managed agent's name and/or emoji.", json!({
            "agentId": { "type": "string" },
            "name": { "type": "string", "minLength": 1, "maxLength": 80 },
            "emoji": { "type": "string", "minLength": 1, "maxLength": 16 }
        }), &["agentId"], false, false),
        tool_decl("agents_wake", "Wake a dormant managed agent harness.", json!({
            "agentId": { "type": "string" }
        }), &["agentId"], false, false),
        tool_decl("agents_models", "List available models for an agent or harness.", json!({
            "agentId": { "type": "string" },
            "harness": { "type": "string" }
        }), &[], true, false),
        tool_decl("agents_configure", "Switch an agent's live model and/or thinkingLevel.", json!({
            "agentId": { "type": "string" },
            "provider": { "type": "string" },
            "modelId": { "type": "string" },
            "thinkingLevel": { "type": "string", "enum": ["off", "minimal", "low", "medium", "high", "xhigh", "max"] }
        }), &["agentId"], false, false),
        tool_decl("elicitation_create", "Ask the human a confirmation, structured form, or HTTPS URL prompt.", json!({
            "message": { "type": "string", "minLength": 1, "maxLength": 4000 },
            "mode": { "type": "string", "enum": ["form", "url"] },
            "requestedSchema": { "type": "object", "description": "Flat form schema. Use a string enum for one choice or an array of string enum items for multiple choices." },
            "url": { "type": "string" },
            "title": { "type": "string" },
            "sessionId": { "type": "string" },
            "timeoutMs": {
                "type": "integer",
                "description": "Wait up to 300000 ms by default. Set 0 to wait until answered or cancelled.",
                "anyOf": [{ "const": 0 }, { "minimum": 1000, "maximum": axo_protocol::elicitation::TIMEOUT_MS }]
            }
        }), &["message"], false, false),
    ]
}
