//! Coding-agent discovery (`axo.agents.list`, RFD0072) and the managed-agents service
//! (`dev.leostera.mcp/managed-agents`, RFD0101).

pub(crate) mod history;
pub(crate) mod mcp_wire;
pub(crate) mod protocols_service;
pub(crate) mod service;
pub(crate) mod sessions_service;
pub(crate) mod tracker;

use std::sync::Arc;

use axo_agent::AgentKind;
use axo_agent::discovery::{self, SearchPlaces};
use axo_ipc::{Extension, TypedMethods};
use axo_managed_agents::{ErrorCode, ManagedError};
use axo_protocol::rpc::{self, method};
use jsonrpc_core::IoHandler;
use serde_json::{Value, json};

use crate::callers;
use crate::core::Core;

pub(crate) struct Agents;

impl Extension for Agents {
    fn name(&self) -> &'static str {
        "agents"
    }

    fn register(&self, methods: &mut IoHandler) {
        methods.add_typed(
            method::AGENTS_LIST,
            "expected no parameters",
            |_: rpc::NoParams| async move {
                let home = crate::current_user_home_directory().unwrap_or_default();
                Ok(rpc::AgentsList {
                    agents: list(&home).await,
                })
            },
        );
    }
}

/// RPC extension backing the `dev.leostera.mcp/managed-agents` MCP tools (RFD0101).
pub(crate) struct ManagedAgents(pub(crate) Arc<Core>);

fn envelope(result: Result<Value, ManagedError>) -> Value {
    match result {
        Ok(ok) => json!({ "ok": ok }),
        Err(error) => json!({ "error": error }),
    }
}

fn session_envelope(
    result: Result<Value, axo_managed_agents::sessions::SessionError>,
) -> Value {
    match result {
        Ok(ok) => json!({ "ok": ok }),
        Err(error) => json!({ "error": error }),
    }
}

impl Extension for ManagedAgents {
    fn name(&self) -> &'static str {
        "managed_agents"
    }

    fn register(&self, methods: &mut IoHandler) {
        let core = Arc::clone(&self.0);
        methods.add_typed(method::MANAGED_LIST, "expected list params", move |params: Value| {
            let core = Arc::clone(&core);
            async move {
                let peer = axo_ipc::peer::current();
                let principal = callers::principal_of(&core, &peer);
                let result = match serde_json::from_value::<service::ListParams>(params) {
                    Ok(req) => service::list(&core, &principal, req).await,
                    Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
                };
                Ok(envelope(result))
            }
        });

        let core = Arc::clone(&self.0);
        methods.add_typed(method::MANAGED_GET, "expected {agentId}", move |params: Value| {
            let core = Arc::clone(&core);
            async move {
                let peer = axo_ipc::peer::current();
                let principal = callers::principal_of(&core, &peer);
                let result = match serde_json::from_value::<service::GetParams>(params) {
                    Ok(req) => service::get(&core, &principal, req).await,
                    Err(e) => Err(ManagedError::new(ErrorCode::UnknownAgent, e.to_string())),
                };
                Ok(envelope(result))
            }
        });

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_CREATE,
            "expected create params",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::CreateParams>(params) {
                        Ok(req) => service::create(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
                    };
                    Ok(envelope(result))
                }
            },
        );

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_PROMPT,
            "expected prompt params",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::PromptParams>(params) {
                        Ok(req) => service::prompt(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
                    };
                    Ok(envelope(result))
                }
            },
        );

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_SUBMISSION,
            "expected submission params",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::SubmissionParams>(params) {
                        Ok(req) => service::submission(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(
                            ErrorCode::UnknownSubmission,
                            e.to_string(),
                        )),
                    };
                    Ok(envelope(result))
                }
            },
        );

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_HISTORY,
            "expected history params",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::HistoryParams>(params) {
                        Ok(req) => service::history(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
                    };
                    Ok(envelope(result))
                }
            },
        );

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_CANCEL,
            "expected cancel params",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::CancelParams>(params) {
                        Ok(req) => service::cancel(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
                    };
                    Ok(envelope(result))
                }
            },
        );

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_DELETE,
            "expected delete params",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::DeleteParams>(params) {
                        Ok(req) => service::delete(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
                    };
                    Ok(envelope(result))
                }
            },
        );

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_TASK_GET,
            "expected {taskId}",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::TaskParams>(params) {
                        Ok(req) => service::task_get(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(
                            ErrorCode::UnknownSubmission,
                            e.to_string(),
                        )),
                    };
                    Ok(envelope(result))
                }
            },
        );

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_TASK_CANCEL,
            "expected {taskId}",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::TaskParams>(params) {
                        Ok(req) => service::task_cancel(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(
                            ErrorCode::UnknownSubmission,
                            e.to_string(),
                        )),
                    };
                    Ok(envelope(result))
                }
            },
        );

        let core = Arc::clone(&self.0);
        methods.add_typed(
            method::MANAGED_TASK_LIST,
            "expected task list params",
            move |params: Value| {
                let core = Arc::clone(&core);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let result = match serde_json::from_value::<service::TaskListParams>(params) {
                        Ok(req) => service::task_list(&core, &principal, req).await,
                        Err(e) => Err(ManagedError::new(ErrorCode::Unsupported, e.to_string())),
                    };
                    Ok(envelope(result))
                }
            },
        );

        // `dev.leostera.mcp/sessions` RPC methods.
        macro_rules! reg_session {
            ($method:expr, $desc:expr, $params_ty:ty, $func:path, $err_code:expr) => {{
                let core = Arc::clone(&self.0);
                methods.add_typed($method, $desc, move |params: Value| {
                    let core = Arc::clone(&core);
                    async move {
                        let peer = axo_ipc::peer::current();
                        let principal = callers::principal_of(&core, &peer);
                        let result = match serde_json::from_value::<$params_ty>(params) {
                            Ok(req) => $func(&core, &principal, req).await,
                            Err(e) => Err(axo_managed_agents::sessions::SessionError::new(
                                $err_code,
                                e.to_string(),
                            )),
                        };
                        Ok(session_envelope(result))
                    }
                });
            }};
        }

        use axo_managed_agents::sessions::SessionErrorCode;
        reg_session!(
            method::SESSIONS_LIST,
            "expected sessions_list params",
            sessions_service::ListParams,
            sessions_service::list,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_GET,
            "expected {sessionId}",
            sessions_service::GetParams,
            sessions_service::get,
            SessionErrorCode::UnknownSession
        );
        reg_session!(
            method::SESSIONS_CREATE,
            "expected sessions_create params",
            sessions_service::CreateParams,
            sessions_service::create,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_READ,
            "expected sessions_read params",
            sessions_service::ReadParams,
            sessions_service::read,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_APPEND,
            "expected sessions_append params",
            sessions_service::AppendParams,
            sessions_service::append,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_DELETE,
            "expected sessions_delete params",
            sessions_service::DeleteParams,
            sessions_service::delete,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_FORK,
            "expected sessions_fork params",
            sessions_service::ForkParams,
            sessions_service::fork,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_MERGE,
            "expected sessions_merge params",
            sessions_service::MergeParams,
            sessions_service::merge,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_REBASE,
            "expected sessions_rebase params",
            sessions_service::RebaseParams,
            sessions_service::rebase,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_REDACT,
            "expected sessions_redact params",
            sessions_service::RedactParams,
            sessions_service::redact,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_TRANSLATE,
            "expected sessions_translate params",
            sessions_service::TranslateParams,
            sessions_service::translate,
            SessionErrorCode::Unsupported
        );
        reg_session!(
            method::SESSIONS_SEARCH,
            "expected sessions_search params",
            sessions_service::SearchParams,
            sessions_service::search,
            SessionErrorCode::Unsupported
        );

        let core_proto = Arc::clone(&self.0);
        methods.add_typed(
            method::MCP_PROTOCOL_CALL,
            "expected {tool, arguments}",
            move |params: Value| {
                let core = Arc::clone(&core_proto);
                async move {
                    let peer = axo_ipc::peer::current();
                    let principal = callers::principal_of(&core, &peer);
                    let tool = params
                        .get("tool")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let args = params
                        .get("arguments")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({}));
                    match protocols_service::dispatch(&core, &principal, &tool, args).await {
                        Some(Ok(payload)) => Ok(serde_json::json!({
                            "content": [{ "type": "text", "text": payload.to_string() }],
                            "structuredContent": payload,
                        })),
                        Some(Err(err)) => {
                            let payload = serde_json::json!({ "error": err });
                            Ok(serde_json::json!({
                                "isError": true,
                                "content": [{ "type": "text", "text": payload.to_string() }],
                                "structuredContent": payload,
                            }))
                        }
                        None => Err(jsonrpc_core::Error::invalid_params(format!(
                            "unknown MCP protocol tool: {tool}"
                        ))),
                    }
                }
            },
        );
    }
}

/// Every agent, in `AgentKind::ALL`'s order, each looked for at the same time.
pub(crate) async fn list(home: &std::path::Path) -> Vec<rpc::AgentAvailability> {
    let lookups = AgentKind::ALL.map(|kind| {
        let places = SearchPlaces::from_environment(kind, home);
        tokio::spawn(
            async move { discovery::discover(kind, &places, discovery::VERSION_TIMEOUT).await },
        )
    });
    let mut agents = Vec::new();
    for (kind, lookup) in AgentKind::ALL.into_iter().zip(lookups) {
        let found = lookup
            .await
            .unwrap_or_else(|_| Err(discovery::DiscoveryError::NotInstalled(kind)));
        agents.push(availability(kind, found));
    }
    agents
}

fn availability(
    kind: AgentKind,
    found: Result<discovery::InstalledAgent, discovery::DiscoveryError>,
) -> rpc::AgentAvailability {
    let capabilities = kind.capabilities();
    match found {
        Ok(installed) => rpc::AgentAvailability {
            agent: kind,
            installed: true,
            executable: Some(installed.executable.display().to_string()),
            version: Some(installed.version.to_string()),
            problem: None,
            capabilities,
        },
        Err(error) => rpc::AgentAvailability {
            agent: kind,
            installed: false,
            executable: None,
            version: None,
            problem: Some(error.to_string()),
            capabilities,
        },
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn every_agent_is_listed_with_what_it_can_do() {
        crate::test_support::init_test_env();
        // The test environment points Codex, OpenCode and Claude Code at the fakes.
        let listed = super::list(std::path::Path::new("/nonexistent-home")).await;
        let kinds: Vec<_> = listed.iter().map(|agent| agent.agent).collect();
        assert_eq!(kinds, axo_agent::AgentKind::ALL);
        let codex = &listed[1];
        assert!(codex.installed, "{codex:?}");
        assert_eq!(codex.version.as_deref(), Some("0.170.0"));
        let claude = &listed[3];
        assert!(claude.installed, "{claude:?}");
        assert!(!claude.capabilities.deliveries.steer);
        let wire = serde_json::to_value(&listed[2]).unwrap();
        assert_eq!(wire["agent"], "opencode");
        assert_eq!(wire["capabilities"]["deliveries"]["followUp"], true);
    }
}
