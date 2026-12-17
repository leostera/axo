//! The account's calls to this Mac: `axo.remote.*`, from the web and the phone through the relay
//! (RFD0024, RFD0034 step 6).
//!
//! They are ordinary methods of axod, beside the local ones, that answer only
//! [`Caller::Relay`]: the relay is a transport that hands each request to axod as the account
//! and sends the answer back. The account sees a redacted view: Sessions as
//! [`RemoteSessionSnapshot`]s (folder names, no paths) and layouts pruned to terminals.
//!
//! Every call names the Mac it is for (`target`); a call for an earlier identity of this Mac is
//! refused as stale, so a phone holding an old list can't act on a Mac that was reset.

use std::future::Future;
use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axo_ipc::peer::Caller;
use axo_ipc::{Extension, Only, TypedMethods};
use axo_managed_agents::{ErrorCode, ManagedError, Principal};
use axo_protocol::commands::{CommandId, EntryId, StopTarget};
use axo_protocol::rpc::error_code::{
    BUSY, INVALID_PARAMS, NOT_FOUND, REFUSED, STALE_HOST, TIMED_OUT,
};
use axo_protocol::rpc::{self, MethodError, PromptDelivery};
use axo_protocol::{Layout, LayoutNode, RemoteSessionSnapshot, SessionId, SessionRecord, ShellId};
use axo_pty::WindowSize;
use axo_relay::{ClientDelivery, ModelChoice, PiKey};
use jsonrpc_core::IoHandler;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::Core;
use crate::ops;
use crate::session_context::{self, Assignment, Role};

/// What a local client is told when it calls a method meant for the account: there is none.
const RELAY_ONLY: Only = Only {
    caller: Caller::Relay,
    code: -32601,
    message: "Method not found",
};

/// Prompts on their way to Pi on this Mac at once; more are refused until one ends.
const MAX_PROMPTS: usize = 16;
/// The longest prompt text the account may send.

/// The account's methods.
pub(crate) struct Remote {
    core: Arc<Core>,
    prompts: Arc<AtomicUsize>,
}

impl Remote {
    pub(crate) fn new(core: Arc<Core>) -> Self {
        Self {
            core,
            prompts: Arc::default(),
        }
    }
}

/// A call's failure as the account sees it: a code and a fixed message.

/// Registers `name` to parse its parameters as `P`, check they are for this Mac, and run `call`.
fn add<P, R, F, Fut>(handler: &mut IoHandler, core: &Arc<Core>, name: &'static str, call: F)
where
    P: for<'de> Deserialize<'de> + Targeted + Send + 'static,
    R: Serialize + 'static,
    F: Fn(Arc<Core>, P) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<R, MethodError>> + Send + 'static,
{
    let core = Arc::clone(core);
    let call = Arc::new(call);
    handler.add_typed_only(RELAY_ONLY, name, "Invalid params", move |params: Value| {
        let core = Arc::clone(&core);
        let call = Arc::clone(&call);
        async move {
            let request: P =
                serde_json::from_value(params).map_err(|_| axo_ipc::rpc_error(invalid()))?;
            let target = request.target();
            if target.host_id != core.host_id || target.host_generation != core.host_generation {
                return Err(axo_ipc::rpc_error(MethodError::new(
                    STALE_HOST,
                    "Stale host",
                )));
            }
            call(core, request).await.map_err(axo_ipc::rpc_error)
        }
    });
}

/// Pi has no credentials for the model's provider.
const NOT_SIGNED_IN: i64 = -32007;

fn invalid() -> MethodError {
    MethodError::new(INVALID_PARAMS, "Invalid params")
}

/// How the account is told an operation failed; the details stay on this Mac.
fn failed(error: io::Error) -> MethodError {
    match error.kind() {
        io::ErrorKind::InvalidInput => invalid(),
        io::ErrorKind::NotFound => MethodError::new(NOT_FOUND, "Resource not found"),
        io::ErrorKind::AddrInUse | io::ErrorKind::WouldBlock => {
            MethodError::new(BUSY, "Resource busy")
        }
        io::ErrorKind::PermissionDenied => {
            MethodError::new(NOT_SIGNED_IN, "Not signed in to that model's provider")
        }
        io::ErrorKind::TimedOut => MethodError::new(TIMED_OUT, "Pi is still starting; try again"),
        _ => MethodError::new(REFUSED, "Operation failed"),
    }
}

fn remote(core: &Core, session: &SessionRecord) -> RemoteSessionSnapshot {
    RemoteSessionSnapshot::from_record(session, &core.host_id, &axo_relay::current_timestamp())
}

impl Extension for Remote {
    fn name(&self) -> &'static str {
        "remote"
    }

    fn register(&self, handler: &mut IoHandler) {
        let core = &self.core;
        add(
            handler,
            core,
            "axo.remote.agents.list",
            |core, _: AgentsParams| async move {
                let agents = crate::agents::list(&core.home)
                    .await
                    .into_iter()
                    .filter(|entry| entry.installed)
                    .map(|entry| entry.agent)
                    .collect::<Vec<_>>();
                Ok(serde_json::json!({ "agents": agents }))
            },
        );
        add(
            handler,
            core,
            "axo.remote.agents.models",
            |core, request: AgentModelsParams| async move {
                use axo_agent::catalog::CatalogError;
                let models = axo_agent::catalog::models(&core.home, request.agent)
                    .await
                    .map_err(|error| match error {
                        CatalogError::NotInstalled => {
                            MethodError::new(NOT_FOUND, "This agent is not installed on the host")
                        }
                        CatalogError::Busy => {
                            MethodError::new(BUSY, "Model catalog busy; try again")
                        }
                        CatalogError::Failed => {
                            MethodError::new(REFUSED, "Could not read this agent's model catalog")
                        }
                    })?;
                Ok(Answer::Models { models })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.create",
            // The account names no paths: a new Session starts beside another, or at home.
            |core, request: CreateSessionParams| async move {
                let session = crate::sessions::create(
                    &core,
                    rpc::CreateSession {
                        location: request
                            .like
                            .map_or(rpc::SessionLocation::AtHome, rpc::SessionLocation::Like),
                        name: request.name,
                        agent: request.agent,
                    },
                )
                .await
                .map_err(failed)?;
                Ok(Answer::Session {
                    session: remote(&core, &session),
                })
            },
        );
        add(
            handler,
            core,
            crate::forks::REMOTE_PLAN,
            |core, request: ForkPlanParams| async move {
                crate::forks::destination_plan(core, request.snapshot()).await
            },
        );
        add(
            handler,
            core,
            crate::forks::REMOTE_METHOD,
            |core, request: ForkSessionParams| async move {
                crate::forks::destination_fork(
                    core,
                    crate::forks::Request {
                        source_host_id: request.source_host_id,
                        session_id: request.session_id,
                        epoch: request.epoch,
                        head: request.head,
                        request_id: request.request_id,
                        folder: request.folder,
                        agent: request.agent,
                    },
                )
                .await
            },
        );
        add(
            handler,
            core,
            crate::branch::METHOD,
            |core, request: crate::branch::Params<HostRef>| async move {
                crate::forks::destination_branch(core, request).await
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.close",
            |core, request: SessionTargetParams| async move {
                ops::close_session(&core, request.session_id)
                    .await
                    .map_err(failed)?;
                Ok(Answer::SessionClosed {
                    closed: true,
                    session_id: request.session_id,
                })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.rename",
            |core, request: RenameSessionParams| async move {
                ops::rename(&core, request.session_id, request.name)
                    .await
                    .map_err(failed)?;
                Ok(Answer::Saved { saved: true })
            },
        );
        add(
            handler,
            core,
            "axo.remote.shell.create",
            |core, request: SessionTargetParams| async move {
                let shell = ops::create_shell(&core, request.session_id)
                    .await
                    .map_err(failed)?;
                Ok(Answer::ShellCreated {
                    host_id: core.host_id.clone(),
                    session_id: request.session_id,
                    shell_id: shell.id,
                })
            },
        );
        add(
            handler,
            core,
            "axo.remote.shell.close",
            |core, request: ShellTargetParams| async move {
                ops::close_shell(&core, request.session_id, request.shell_id)
                    .await
                    .map_err(failed)?;
                Ok(Answer::ShellClosed {
                    closed: true,
                    host_id: core.host_id.clone(),
                    session_id: request.session_id,
                    shell_id: request.shell_id,
                })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.layout.set",
            |core, request: LayoutSetParams| async move {
                let layout = Layout::try_from(request.layout).map_err(|_| invalid())?;
                ops::set_layout(&core, request.session_id, layout)
                    .await
                    .map_err(failed)?;
                Ok(Answer::Saved { saved: true })
            },
        );
        add(
            handler,
            core,
            "axo.remote.terminal.input",
            |core, request: TerminalInputParams| async move {
                // Typing into a dormant Pi starts it; this keystroke is lost, as it has nowhere
                // to go yet.
                if !ops::wake(&core, request.session_id, Some(request.shell_id))
                    .await
                    .map_err(failed)?
                {
                    ops::write_input(
                        &core,
                        request.session_id,
                        request.shell_id,
                        request.sequence,
                        request.data,
                    )
                    .await
                    .map_err(failed)?;
                }
                Ok(Answer::InputAccepted {
                    accepted: true,
                    sequence: request.sequence,
                })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.context",
            |core, request: ContextParams| async move {
                let assignment = Assignment {
                    revision: request.revision,
                    role: request.role,
                    project_id: request.project_id,
                    project_name: request.project_name,
                    instructions: request.instructions,
                };
                if !assignment.valid() {
                    return Err(invalid());
                }
                let id = request.session_id;
                let path = session_context::path(&core, id);
                let applied = core
                    .store
                    .call(move |db| {
                        // Closed sessions can be reopened. They must receive role
                        // removals too, even while absent from the live catalog.
                        if axo_store::read_session_summary(db, id)?.is_none() {
                            return Err(io::ErrorKind::NotFound.into());
                        }
                        session_context::apply(&path, assignment)
                    })
                    .await
                    .map_err(failed)?;
                if !applied {
                    return Err(MethodError::new(REFUSED, "Stale session context"));
                }
                Ok(serde_json::json!({ "applied": true, "revision": request.revision }))
            },
        );
        let prompts = Arc::clone(&self.prompts);
        add(
            handler,
            core,
            "axo.remote.session.prompt",
            move |core, request: PromptParams| {
                let prompts = Arc::clone(&prompts);
                async move {
                    prompt(&core, &prompts, request).await?;
                    Ok(Answer::PromptAccepted { accepted: true })
                }
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.commands",
            |core, request: SessionTargetParams| async move {
                let commands = ops::pi_commands(&core, request.session_id)
                    .await
                    .map_err(failed)?;
                Ok(Answer::Commands { commands })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.models",
            |core, request: SessionTargetParams| async move {
                let models = ops::pi_models(&core, request.session_id)
                    .await
                    .map_err(failed)?;
                Ok(Answer::Models { models })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.model.set",
            |core, request: ModelSetParams| async move {
                if request.model.is_none() && request.thinking_level.is_none() {
                    return Err(invalid());
                }
                ops::set_model(
                    &core,
                    request.session_id,
                    request.model.map(|model| {
                        (
                            model.provider.as_str().to_owned(),
                            model.id.as_str().to_owned(),
                        )
                    }),
                    request.thinking_level,
                )
                .await
                .map_err(failed)?;
                Ok(Answer::Saved { saved: true })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.restart",
            |core, request: SessionTargetParams| async move {
                ops::restart_for_client(&core, request.session_id)
                    .await
                    .map_err(failed)?;
                Ok(Answer::Restarted { restarted: true })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.stop",
            |core, request: StopParams| async move {
                let stop = StopTarget::new(request.turn_id, request.seen, request.command_ids)
                    .map_err(|_| invalid())?;
                let stopped = ops::stop_turn(&core, request.session_id, stop)
                    .await
                    .map_err(failed)?;
                Ok(Answer::Stopped { stopped })
            },
        );
        add(
            handler,
            core,
            "axo.remote.session.key",
            |core, request: KeyParams| async move {
                if !ops::wake(&core, request.session_id, None)
                    .await
                    .map_err(failed)?
                {
                    ops::press_key(&core, request.session_id, request.key)
                        .await
                        .map_err(failed)?;
                }
                Ok(Answer::KeyAccepted { accepted: true })
            },
        );
        add(
            handler,
            core,
            "axo.remote.terminal.resize",
            |core, request: TerminalResizeParams| async move {
                let size = WindowSize::new(request.rows, request.columns).ok_or_else(invalid)?;
                // A client sizing the pane is showing the Session: its Pi starts, at that size.
                ops::wake(&core, request.session_id, Some(request.shell_id))
                    .await
                    .map_err(failed)?;
                ops::resize(&core, request.session_id, request.shell_id, size)
                    .await
                    .map_err(failed)?;
                Ok(Answer::ResizeAccepted {
                    accepted: true,
                    rows: request.rows,
                    columns: request.columns,
                })
            },
        );
        // Remote MCP (`dev.leostera.mcp/managed-agents`, RFD0101 Phase 5): accepts an opaque
        // MCP JSON-RPC 2.0 frame forwarded over the relay with caller identity, answers using
        // `axo_mcp`'s canonical managed-agents definitions and `crate::agents::service` under
        // `Principal::Remote` (isolated to owned agents) or `Principal::RemoteOwner` (account-wide
        // visibility), never elevating to `Principal::Person`.
        add(
            handler,
            core,
            "axo.remote.mcp",
            |core, request: RemoteMcpParams| async move {
                if request.account_id.is_empty()
                    || request.client_id.is_empty()
                    || request.account_id.contains(':')
                    || request.client_id.contains(':')
                {
                    return Err(invalid());
                }
                let principal = match request.access {
                    axo_managed_agents::RemoteAccess::Owned => Principal::Remote {
                        account_id: request.account_id,
                        client_id: request.client_id,
                    },
                    axo_managed_agents::RemoteAccess::All => Principal::RemoteOwner {
                        account_id: request.account_id,
                        client_id: request.client_id,
                    },
                };
                Ok(handle_remote_mcp(&core, &principal, &request.frame).await)
            },
        );
    }
}

async fn handle_remote_mcp(core: &Arc<Core>, principal: &Principal, frame: &Value) -> Value {
    let Some(id) = frame.get("id") else {
        return serde_json::json!({ "accepted": true });
    };
    let method = frame["method"].as_str().unwrap_or_default();
    let params = frame.get("params").cloned().unwrap_or(Value::Null);
    let response = match method {
        "initialize" => serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": crate::agents::mcp_wire::MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "experimental": crate::agents::mcp_wire::managed_extensions_block(),
                },
                "serverInfo": { "name": "axo", "version": crate::agents::mcp_wire::server_version() },
            }
        }),
        "server/discover" => serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": crate::agents::mcp_wire::MCP_PROTOCOL_VERSION_2026,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "extensions": crate::agents::mcp_wire::managed_extensions_block(),
                },
                "serverInfo": { "name": "axo", "version": crate::agents::mcp_wire::server_version() },
            }
        }),
        "ping" => serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": crate::agents::mcp_wire::managed_agent_tool_declarations() },
        }),
        "tools/call" => remote_mcp_tool_call(core, principal, id, &params).await,
        "tasks/get" => remote_mcp_task_get(core, principal, id, &params).await,
        "tasks/cancel" => remote_mcp_task_cancel(core, principal, id, &params).await,
        "tasks/list" => remote_mcp_task_list(core, principal, id, &params).await,
        other => serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("method not found: {other}") },
        }),
    };
    serde_json::json!({ "response": response })
}

async fn remote_mcp_tool_call(
    core: &Arc<Core>,
    principal: &Principal,
    id: &Value,
    params: &Value,
) -> Value {
    use crate::agents::{protocols_service, service, sessions_service};
    use axo_managed_agents::sessions::{SessionError, SessionErrorCode};

    let name = params["name"].as_str().unwrap_or_default();
    let args = match params.get("arguments") {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        Some(Value::Null) | None => serde_json::json!({}),
        Some(_) => {
            return serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32602, "message": "arguments must be an object" },
            });
        }
    };
    let task_mode = params.get("task").is_some_and(Value::is_object);

    if let Some(proto_result) = protocols_service::dispatch(core, principal, name, args.clone()).await {
        return match proto_result {
            Ok(ok) => serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": ok.to_string() }],
                    "structuredContent": ok,
                },
            }),
            Err(error) => {
                let envelope = serde_json::json!({ "error": error });
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": envelope.to_string() }],
                        "structuredContent": envelope,
                    },
                })
            }
        };
    }

    if name.starts_with("sessions_") {
        let session_result: Result<Value, SessionError> = match name {
            "sessions_list" => match serde_json::from_value::<sessions_service::ListParams>(args) {
                Ok(req) => sessions_service::list(core, principal, req).await,
                Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
            },
            "sessions_get" => match serde_json::from_value::<sessions_service::GetParams>(args) {
                Ok(req) => sessions_service::get(core, principal, req).await,
                Err(e) => Err(SessionError::new(SessionErrorCode::UnknownSession, e.to_string())),
            },
            "sessions_create" => {
                match serde_json::from_value::<sessions_service::CreateParams>(args) {
                    Ok(req) => sessions_service::create(core, principal, req).await,
                    Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
                }
            }
            "sessions_read" => match serde_json::from_value::<sessions_service::ReadParams>(args) {
                Ok(req) => sessions_service::read(core, principal, req).await,
                Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
            },
            "sessions_append" => {
                match serde_json::from_value::<sessions_service::AppendParams>(args) {
                    Ok(req) => sessions_service::append(core, principal, req).await,
                    Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
                }
            }
            "sessions_delete" => {
                match serde_json::from_value::<sessions_service::DeleteParams>(args) {
                    Ok(req) => sessions_service::delete(core, principal, req).await,
                    Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
                }
            }
            "sessions_fork" => match serde_json::from_value::<sessions_service::ForkParams>(args) {
                Ok(req) => sessions_service::fork(core, principal, req).await,
                Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
            },
            "sessions_merge" => match serde_json::from_value::<sessions_service::MergeParams>(args) {
                Ok(req) => sessions_service::merge(core, principal, req).await,
                Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
            },
            "sessions_rebase" => {
                match serde_json::from_value::<sessions_service::RebaseParams>(args) {
                    Ok(req) => sessions_service::rebase(core, principal, req).await,
                    Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
                }
            }
            "sessions_redact" => {
                match serde_json::from_value::<sessions_service::RedactParams>(args) {
                    Ok(req) => sessions_service::redact(core, principal, req).await,
                    Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
                }
            }
            "sessions_translate" => {
                match serde_json::from_value::<sessions_service::TranslateParams>(args) {
                    Ok(req) => sessions_service::translate(core, principal, req).await,
                    Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
                }
            }
            "sessions_search" => {
                match serde_json::from_value::<sessions_service::SearchParams>(args) {
                    Ok(req) => sessions_service::search(core, principal, req).await,
                    Err(e) => Err(SessionError::new(SessionErrorCode::Unsupported, e.to_string())),
                }
            }
            other => {
                return serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32602, "message": format!("unknown tool: {other}") },
                });
            }
        };
        return match session_result {
            Ok(ok) => serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": ok.to_string() }],
                    "structuredContent": ok,
                },
            }),
            Err(error) => {
                let envelope = serde_json::json!({ "error": error });
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": envelope.to_string() }],
                        "structuredContent": envelope,
                    },
                })
            }
        };
    }

    let result: Result<Value, ManagedError> = match name {
        "agents_list" => match serde_json::from_value::<service::ListParams>(args) {
            Ok(req) => service::list(core, principal, req).await,
            Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
        },
        "agents_get" => match serde_json::from_value::<service::GetParams>(args) {
            Ok(req) => service::get(core, principal, req).await,
            Err(e) => Err(ManagedError::new(ErrorCode::UnknownAgent, e.to_string())),
        },
        "agents_create" => match serde_json::from_value::<service::CreateParams>(args) {
            Ok(req) => service::create(core, principal, req).await,
            Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
        },
        "agents_prompt" => match serde_json::from_value::<service::PromptParams>(args) {
            Ok(req) => service::prompt(core, principal, req).await,
            Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
        },
        "agents_submission" => match serde_json::from_value::<service::SubmissionParams>(args) {
            Ok(req) => service::submission(core, principal, req).await,
            Err(e) => Err(ManagedError::new(ErrorCode::UnknownSubmission, e.to_string())),
        },
        "agents_history" => match serde_json::from_value::<service::HistoryParams>(args) {
            Ok(req) => service::history(core, principal, req).await,
            Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
        },
        "agents_cancel" => match serde_json::from_value::<service::CancelParams>(args) {
            Ok(req) => service::cancel(core, principal, req).await,
            Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
        },
        "agents_delete" => match serde_json::from_value::<service::DeleteParams>(args) {
            Ok(req) => service::delete(core, principal, req).await,
            Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
        },
        other => {
            return serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32602, "message": format!("unknown tool: {other}") },
            });
        }
    };

    match result {
        Ok(ok) => {
            if name == "agents_prompt" && task_mode {
                let Some(submission) = ok.get("submission") else {
                    return serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32603, "message": "missing submission in agents_prompt reply" },
                    });
                };
                return serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": crate::agents::mcp_wire::create_task_result(submission),
                });
            }
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": ok.to_string() }],
                    "structuredContent": ok,
                },
            })
        }
        Err(error) => {
            let envelope = serde_json::json!({ "error": error });
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "isError": true,
                    "content": [{ "type": "text", "text": envelope.to_string() }],
                    "structuredContent": envelope,
                },
            })
        }
    }
}

async fn remote_mcp_task_get(
    core: &Arc<Core>,
    principal: &Principal,
    id: &Value,
    params: &Value,
) -> Value {
    let Some(task_id) = params["taskId"].as_str().filter(|s| !s.is_empty()) else {
        return serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32602, "message": "taskId is required" },
        });
    };
    match crate::agents::service::task_get(
        core,
        principal,
        crate::agents::service::TaskParams {
            task_id: task_id.to_owned(),
        },
    )
    .await
    {
        Ok(ok) => serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": crate::agents::mcp_wire::task_get_result(&ok["submission"]),
        }),
        Err(err) => {
            let code = if err.code == ErrorCode::UnknownSubmission { -32602 } else { -32603 };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": code, "message": err.message },
            })
        }
    }
}

async fn remote_mcp_task_cancel(
    core: &Arc<Core>,
    principal: &Principal,
    id: &Value,
    params: &Value,
) -> Value {
    let Some(task_id) = params["taskId"].as_str().filter(|s| !s.is_empty()) else {
        return serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32602, "message": "taskId is required" },
        });
    };
    match crate::agents::service::task_cancel(
        core,
        principal,
        crate::agents::service::TaskParams {
            task_id: task_id.to_owned(),
        },
    )
    .await
    {
        Ok(ok) => serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": crate::agents::mcp_wire::task_get_result(&ok["submission"]),
        }),
        Err(err) => {
            let code = if err.code == ErrorCode::UnknownSubmission { -32602 } else { -32603 };
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": code, "message": err.message },
            })
        }
    }
}

async fn remote_mcp_task_list(
    core: &Arc<Core>,
    principal: &Principal,
    id: &Value,
    params: &Value,
) -> Value {
    let limit = params["limit"].as_u64().map(|n| n as usize);
    match crate::agents::service::task_list(
        core,
        principal,
        crate::agents::service::TaskListParams { limit },
    )
    .await
    {
        Ok(ok) => {
            let tasks = ok["submissions"]
                .as_array()
                .map(|items| items.iter().map(crate::agents::mcp_wire::task_summary_item).collect::<Vec<_>>())
                .unwrap_or_default();
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tasks": tasks },
            })
        }
        Err(err) => serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32603, "message": err.message },
        }),
    }
}

/// A person away from the Mac prompts a Session's Pi: its attachments are fetched, all of them
/// or none (RFD0030), then Pi gets it, and this returns once Pi has it in its log (RFD0033).
async fn prompt(
    core: &Arc<Core>,
    prompts: &AtomicUsize,
    request: PromptParams,
) -> Result<(), MethodError> {
    // Refused before any attachment is fetched or a slot is taken.
    if request.text.is_blank() && request.attachments.is_empty() {
        return Err(invalid());
    }
    let source = core.assets.get();
    if source.is_none() && !request.attachments.is_empty() {
        return Err(MethodError::new(
            REFUSED,
            "this Mac can't fetch attachments",
        ));
    }
    if prompts.fetch_add(1, Ordering::SeqCst) >= MAX_PROMPTS {
        prompts.fetch_sub(1, Ordering::SeqCst);
        return Err(MethodError::new(
            BUSY,
            "too many prompts are on their way on this Mac",
        ));
    }
    let delivered = deliver(core, source, request).await;
    prompts.fetch_sub(1, Ordering::SeqCst);
    delivered
}

async fn deliver(
    core: &Arc<Core>,
    source: Option<axo_relay::assets::AssetSource>,
    request: PromptParams,
) -> Result<(), MethodError> {
    let fetched = match source {
        Some(source) if !request.attachments.is_empty() => {
            let attachments = request.attachments.clone();
            axo_relay::assets::fetch_all(&source, &attachments)
                .await
                .map_err(|error| {
                    MethodError::new(
                        -32010,
                        match error {
                            axo_relay::assets::FetchError::NotFound => {
                                "an attachment is no longer in the account"
                            }
                            axo_relay::assets::FetchError::Mismatch => {
                                "an attachment did not match its name"
                            }
                            axo_relay::assets::FetchError::Failed(_) => {
                                "an attachment could not be fetched"
                            }
                        },
                    )
                })?
        }
        _ => Vec::new(),
    };
    // A client that sends no commandId still gets one, so pi-axo queues its prompt in the log
    // while Pi works rather than steering it into a queue a stop would empty (RFD0024).
    let command_id = match request.command_id {
        Some(command_id) => command_id,
        None => axo_protocol::new_uuid_v4()
            .ok()
            .and_then(|id| CommandId::try_from(id).ok())
            .ok_or_else(|| MethodError::new(REFUSED, "Operation failed"))?,
    };
    let delivery = match request.delivery {
        ClientDelivery::FollowUp => PromptDelivery::FollowUp,
        ClientDelivery::Steer => PromptDelivery::Steer,
        ClientDelivery::Interrupt => PromptDelivery::Interrupt,
    };
    crate::sessions::prompt_from_client(
        core,
        request.session_id,
        request.text,
        command_id,
        fetched,
        delivery,
    )
    .await
    .map_err(failed)
}

/// What `axo.remote.*` calls answer.
#[derive(Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
enum Answer {
    Session {
        session: RemoteSessionSnapshot,
    },
    SessionClosed {
        closed: bool,
        session_id: SessionId,
    },
    ShellCreated {
        host_id: String,
        session_id: SessionId,
        shell_id: ShellId,
    },
    ShellClosed {
        closed: bool,
        host_id: String,
        session_id: SessionId,
        shell_id: ShellId,
    },
    Saved {
        saved: bool,
    },
    InputAccepted {
        accepted: bool,
        sequence: u64,
    },
    ResizeAccepted {
        accepted: bool,
        rows: u32,
        columns: u32,
    },
    PromptAccepted {
        accepted: bool,
    },
    KeyAccepted {
        accepted: bool,
    },
    /// Whether the turn the stop named was running, and is now stopping.
    Stopped {
        stopped: bool,
    },
    Commands {
        commands: Vec<axo_protocol::PiCommandInfo>,
    },
    Models {
        models: Vec<axo_protocol::PiModelInfo>,
    },
    Restarted {
        restarted: bool,
    },
}

/// The Mac a call is for, by its current identity.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostRef {
    host_id: String,
    host_generation: String,
}

/// A call's parameters, each naming the Mac it is for.
trait Targeted {
    fn target(&self) -> &HostRef;
}

impl Targeted for crate::branch::Params<HostRef> {
    fn target(&self) -> &HostRef {
        &self.target
    }
}

macro_rules! params {
    ($($name:ident { $($field:ident: $type:ty $(= $default:ident)?),* $(,)? })*) => {
        $(
            #[derive(Debug, Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct $name {
                target: HostRef,
                $($(#[serde($default)])? $field: $type,)*
            }

            impl Targeted for $name {
                fn target(&self) -> &HostRef {
                    &self.target
                }
            }
        )*
    };
}

impl ForkPlanParams {
    fn snapshot(self) -> crate::forks::SnapshotRequest {
        crate::forks::SnapshotRequest {
            source_host_id: self.source_host_id,
            session_id: self.session_id,
            epoch: self.epoch,
            head: self.head,
        }
    }
}

params! {
    AgentsParams {}
    AgentModelsParams { agent: axo_agent::AgentKind }
    RemoteMcpParams {
        account_id: String,
        client_id: String,
        frame: Value,
        access: axo_managed_agents::RemoteAccess = default,
    }
    SessionTargetParams { session_id: SessionId }
    ContextParams {
        session_id: SessionId,
        revision: u64,
        role: Role,
        project_id: Option<SessionId>,
        project_name: Option<String>,
        instructions: Option<String>,
    }
    ForkPlanParams {
        source_host_id: String,
        session_id: SessionId,
        epoch: u64,
        head: u64,
    }
    ForkSessionParams {
        source_host_id: String,
        session_id: SessionId,
        epoch: u64,
        head: u64,
        request_id: SessionId,
        folder: Option<std::path::PathBuf>,
        agent: Option<axo_agent::AgentKind>,
    }
    CreateSessionParams {
        like: Option<SessionId> = default,
        name: Option<rpc::SessionName> = default,
        // Pi when absent, as from a phone or a browser older than the picker (RFD0072).
        agent: axo_agent::AgentKind = default,
    }
    RenameSessionParams { session_id: SessionId, name: String }
    ShellTargetParams { session_id: SessionId, shell_id: ShellId }
    LayoutSetParams { session_id: SessionId, layout: LayoutNode }
    TerminalInputParams { session_id: SessionId, shell_id: ShellId, sequence: u64, data: rpc::TerminalBytes }
    TerminalResizeParams { session_id: SessionId, shell_id: ShellId, rows: u32, columns: u32 }
    KeyParams { session_id: SessionId, key: PiKey }
    PromptParams {
        session_id: SessionId,
        text: rpc::PromptText,
        command_id: Option<CommandId> = default,
        attachments: axo_protocol::asset::Attachments = default,
        // When a working Pi takes it (RFD0033); a follow-up when absent.
        delivery: ClientDelivery = default,
    }
    ModelSetParams {
        session_id: SessionId,
        model: Option<ModelChoice> = default,
        thinking_level: Option<axo_protocol::ThinkingLevel> = default,
    }
    StopParams {
        session_id: SessionId,
        turn_id: Option<EntryId> = default,
        seen: Option<EntryId> = default,
        command_ids: Vec<CommandId> = default,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Fixture;
    use axo_protocol::parity::{PARITY, Remote as Parity};
    use serde_json::json;

    fn methods(fixture: &Fixture) -> IoHandler {
        let mut handler = IoHandler::new();
        Remote::new(Arc::clone(&fixture.core)).register(&mut handler);
        handler
    }

    async fn call(handler: &IoHandler, method: &str, params: Value) -> Value {
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let answer = handler.handle_request(&request.to_string()).await;
        serde_json::from_str(&answer.unwrap()).unwrap()
    }

    async fn as_account(handler: &IoHandler, method: &str, params: Value) -> Value {
        axo_ipc::peer::as_relay(call(handler, method, params)).await
    }

    fn target(fixture: &Fixture) -> Value {
        json!({ "hostId": fixture.core.host_id, "hostGeneration": fixture.core.host_generation })
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn every_remote_call_the_parity_table_promises_is_answered_and_no_planned_one() {
        let fixture = Fixture::new().await;
        let handler = methods(&fixture);
        for parity in PARITY {
            match parity.remote {
                // Empty params fail parsing, so nothing runs; "method not found" would mean the
                // call is not wired.
                Parity::Call(name) => assert_eq!(
                    as_account(&handler, name, json!({})).await["error"]["code"],
                    -32602,
                    "{name} is promised but not answered"
                ),
                Parity::Planned(name) => assert_eq!(
                    as_account(&handler, name, json!({})).await["error"]["code"],
                    -32601,
                    "{name} is answered: move it to Remote::Call"
                ),
                _ => {}
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn model_discovery_rejects_unscoped_requests_before_running_any_agent() {
        let fixture = Fixture::new().await;
        let handler = methods(&fixture);
        let method = "axo.remote.agents.models";
        let valid = json!({ "target": target(&fixture), "agent": "pi" });
        assert_eq!(call(&handler, method, valid).await["error"]["code"], -32601);
        let mut stale = target(&fixture);
        stale["hostGeneration"] = json!("00000000-0000-4000-8000-000000000001");
        assert_eq!(
            as_account(&handler, method, json!({ "target": stale, "agent": "pi" })).await["error"]
                ["code"],
            STALE_HOST
        );
        for invalid in [
            json!({ "target": target(&fixture), "agent": "arbitrary" }),
            json!({ "target": target(&fixture), "agent": "pi", "sessionId": "surprise" }),
        ] {
            assert_eq!(
                as_account(&handler, method, invalid).await["error"]["code"],
                INVALID_PARAMS
            );
        }
        assert!(fixture.core.catalog.records().is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn account_context_is_typed_ordered_and_survives_daemon_restarts() {
        let mut fixture = Fixture::new().await;
        let handler = methods(&fixture);
        let id = fixture.new_session().await.id;
        let method = "axo.remote.session.context";
        let assignment = json!({
            "target": target(&fixture), "sessionId": id, "revision": 42, "role": "coordinator",
            "projectId": "00000000-0000-4000-8000-000000000001",
            "projectName": "Sample", "instructions": "user guidance",
        });
        assert_eq!(
            call(&handler, method, assignment.clone()).await["error"]["code"],
            -32601
        );
        for (key, bad) in [
            ("role", json!("arbitrary")),
            ("role", json!("assistant")),
            ("role", json!("none")),
            ("projectId", json!("../../")),
            ("systemPrompt", json!("override")),
            ("instructions", json!("a".repeat(32_769))),
            ("revision", json!(1_u64 << 53)),
        ] {
            let mut invalid = assignment.clone();
            invalid[key] = bad;
            assert_eq!(
                as_account(&handler, method, invalid).await["error"]["code"],
                INVALID_PARAMS,
                "{key}"
            );
        }
        let path = session_context::path(&fixture.core, id);
        assert!(!path.exists());
        for _ in 0..2 {
            assert_eq!(
                as_account(&handler, method, assignment.clone()).await["result"],
                json!({"applied": true, "revision": 42})
            );
        }
        let state: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(state["role"], "coordinator");
        assert_eq!(state["instructions"], "user guidance");
        drop(handler);
        fixture.restart().await;
        let handler = methods(&fixture);
        assert_eq!(
            as_account(&handler, method, assignment.clone()).await["error"]["code"],
            STALE_HOST
        );
        let current =
            json!({"target": target(&fixture), "sessionId": id, "role": "none", "revision": 42});
        assert_eq!(
            as_account(&handler, method, current.clone()).await["error"]["code"],
            REFUSED
        );
        let mut clear = current.clone();
        clear["revision"] = json!(43);
        assert_eq!(
            as_account(&handler, method, clear).await["result"]["applied"],
            true
        );
        let mut late = assignment;
        late["target"] = target(&fixture);
        assert_eq!(
            as_account(&handler, method, late).await["error"]["code"],
            REFUSED
        );
        let state: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(state, json!({"role": "none", "revision": 43}));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn full_size_assignment_crosses_relay_frames_and_can_be_cleared_when_closed() {
        use axo_relay::fragments::{Reassembler, fragment_params, split};
        let fixture = Fixture::new().await;
        let handler = methods(&fixture);
        let id = fixture.new_session().await.id;
        let method = "axo.remote.session.context";
        let instructions = "\u{0001}".repeat(32_768);
        let message = json!({
            "jsonrpc": "2.0", "id": 1, "method": method,
            "params": {
                "target": target(&fixture), "sessionId": id, "revision": 1, "role": "member",
                "projectId": "00000000-0000-4000-8000-000000000001",
                "projectName": "🦎".repeat(40), "instructions": instructions,
            }
        });
        let frames = split(&message.to_string(), "ctx").unwrap();
        assert!(frames.len() > 1);
        let mut receiver = Reassembler::default();
        let mut whole = None;
        for frame in frames {
            let part: Value = serde_json::from_str(&frame).unwrap();
            whole = receiver.receive(fragment_params(&part).unwrap()).unwrap();
        }
        let rpc: Value = serde_json::from_str(&whole.unwrap()).unwrap();
        let result = as_account(&handler, method, rpc["params"].clone()).await;
        assert_eq!(result["result"]["applied"], true);
        let path = session_context::path(&fixture.core, id);
        let state: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(state["instructions"], instructions);
        ops::close_session(&fixture.core, id).await.unwrap();
        let clear =
            json!({"target": target(&fixture), "sessionId": id, "role": "none", "revision": 2});
        assert_eq!(
            as_account(&handler, method, clear).await["result"]["applied"],
            true
        );
        let state: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(state, json!({"role": "none", "revision": 2}));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn only_the_account_is_answered_and_only_for_this_mac() {
        let fixture = Fixture::new().await;
        let handler = methods(&fixture);
        let params = json!({ "target": target(&fixture) });

        // A local program sees no such method, even with a valid call.
        let local = call(&handler, "axo.remote.session.create", params.clone()).await;
        assert_eq!(
            local["error"],
            json!({ "code": -32601, "message": "Method not found" })
        );

        let created = as_account(&handler, "axo.remote.session.create", params).await;
        let session = &created["result"]["session"];
        let beside = as_account(
            &handler,
            "axo.remote.session.create",
            json!({ "target": target(&fixture), "like": session["sessionId"] }),
        )
        .await;
        assert_eq!(
            beside["result"]["session"]["folderName"], session["folderName"],
            "{beside}"
        );
        // The account sees names, not paths.
        for answer in [&created, &beside] {
            assert!(
                !answer
                    .to_string()
                    .contains(&*fixture.core.home.to_string_lossy()),
                "{answer}"
            );
        }

        // The phone and the web pick the agent (RFD0072).
        let codex = as_account(
            &handler,
            "axo.remote.session.create",
            json!({ "target": target(&fixture), "agent": "codex" }),
        )
        .await;
        let id = codex["result"]["session"]["sessionId"]
            .as_str()
            .expect(&codex.to_string())
            .parse()
            .unwrap();
        assert_eq!(
            fixture.listed(id).unwrap().agent,
            axo_agent::AgentKind::Codex
        );
        let unknown = as_account(
            &handler,
            "axo.remote.session.create",
            json!({ "target": target(&fixture), "agent": "gemini" }),
        )
        .await;
        assert!(unknown.get("error").is_some(), "{unknown}");

        let stale = as_account(
            &handler,
            "axo.remote.session.create",
            json!({ "target": { "hostId": fixture.core.host_id, "hostGeneration": "an-earlier-one" } }),
        ).await;
        assert_eq!(
            stale["error"],
            json!({ "code": -32002, "message": "Stale host" })
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_failed_operation_tells_the_account_only_its_kind() {
        let fixture = Fixture::new().await;
        let handler = methods(&fixture);
        let unknown = SessionId::from_u128(42);
        let renamed = as_account(
            &handler,
            "axo.remote.session.rename",
            json!({ "target": target(&fixture), "sessionId": unknown, "name": "x" }),
        )
        .await;
        assert_eq!(
            renamed["error"],
            json!({ "code": -32004, "message": "Resource not found" })
        );
        let empty = as_account(
            &handler,
            "axo.remote.session.prompt",
            json!({ "target": target(&fixture), "sessionId": unknown, "text": "" }),
        )
        .await;
        assert_eq!(empty["error"]["code"], -32602);
        let model = as_account(
            &handler,
            "axo.remote.session.model.set",
            json!({ "target": target(&fixture), "sessionId": unknown }),
        )
        .await;
        assert_eq!(
            model["error"]["code"], -32602,
            "neither a model nor a level"
        );
    }
}
