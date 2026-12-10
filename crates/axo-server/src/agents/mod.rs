//! Coding-agent discovery (`axo.agents.list`, RFD0072) and the managed-agents service
//! (`dev.leostera.mcp/managed-agents`, RFD0101).

pub(crate) mod history;
pub(crate) mod service;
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
