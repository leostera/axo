//! Caller principals, ownership visibility, human-only consent, and child-agent attenuation (§10).

use std::fmt;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::errors::{ErrorCode, ManagedError};
use crate::ids::ValidationError;
use crate::types::Isolation;

/// Visibility scope granted to a remote OAuth MCP controller.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteAccess {
    /// Isolated to agents created by this remote client (§10.1 default).
    #[default]
    Owned,
    /// Account-owner access: sees all agents on the host, while never elevating to human consent (§10.4).
    All,
}

/// Who authenticated a request to axod or an MCP server (§2, §10, RFD0101).
#[derive(Clone, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Principal {
    /// The human owner (signed Axo.app locally, or the authenticated account over the relay).
    Person,
    /// A coding agent running inside a specific Axo Session.
    Session { session_id: String },
    /// A non-Session process running as the local user on the Mac (RFD0100/RFD0101).
    LocalUser,
    /// A remote OAuth controller reaching the host over the relay, isolated to its own agents.
    Remote {
        account_id: String,
        client_id: String,
    },
    /// An account-owner remote OAuth controller with visibility across every agent on the host,
    /// while remaining strictly unable to answer human-only `input_required` consent prompts (§10.4).
    RemoteOwner {
        account_id: String,
        client_id: String,
    },
}

impl Principal {
    /// Stable, bijective storage key for SQLite `agent_owners.principal` and `submissions.principal`.
    pub fn canonical_key(&self) -> String {
        match self {
            Self::Person => "person".to_owned(),
            Self::LocalUser => "local_user".to_owned(),
            Self::Session { session_id } => format!("session:{session_id}"),
            Self::Remote {
                account_id,
                client_id,
            } => format!("remote:{account_id}:{client_id}"),
            Self::RemoteOwner {
                account_id,
                client_id,
            } => format!("remote_owner:{account_id}:{client_id}"),
        }
    }

    /// Parses a [`Self::canonical_key`] back into a [`Principal`].
    pub fn parse_canonical_key(raw: &str) -> Result<Self, ValidationError> {
        if raw == "person" {
            return Ok(Self::Person);
        }
        if raw == "local_user" {
            return Ok(Self::LocalUser);
        }
        if let Some(session_id) = raw.strip_prefix("session:") {
            if session_id.is_empty() {
                return Err(ValidationError("empty session principal id"));
            }
            return Ok(Self::Session {
                session_id: session_id.to_owned(),
            });
        }
        if let Some(rest) = raw.strip_prefix("remote:") {
            let (account_id, client_id) = rest
                .split_once(':')
                .ok_or(ValidationError("malformed remote principal key"))?;
            if account_id.is_empty() || client_id.is_empty() {
                return Err(ValidationError("empty remote principal account or client"));
            }
            return Ok(Self::Remote {
                account_id: account_id.to_owned(),
                client_id: client_id.to_owned(),
            });
        }
        if let Some(rest) = raw.strip_prefix("remote_owner:") {
            let (account_id, client_id) = rest
                .split_once(':')
                .ok_or(ValidationError("malformed remote_owner principal key"))?;
            if account_id.is_empty() || client_id.is_empty() {
                return Err(ValidationError(
                    "empty remote_owner principal account or client",
                ));
            }
            return Ok(Self::RemoteOwner {
                account_id: account_id.to_owned(),
                client_id: client_id.to_owned(),
            });
        }
        Err(ValidationError("unknown principal key"))
    }

    /// Whether `self` may see and control an agent owned by `owner` (§10.1).
    ///
    /// - `Person`, `LocalUser`, and `RemoteOwner` see every agent on the host (including unowned/UI-started ones).
    /// - `Session` and `Remote` see only agents they created.
    pub fn can_see(&self, owner: Option<&Principal>) -> bool {
        match self {
            Self::Person | Self::LocalUser | Self::RemoteOwner { .. } => true,
            Self::Session { .. } | Self::Remote { .. } => owner == Some(self),
        }
    }

    /// Whether `self` may answer a human-targeted `input_required` question (§10.4, RFD0077).
    ///
    /// Strictly only `Principal::Person`: controlling an agent never confers consent authority.
    pub const fn can_answer_person_question(&self) -> bool {
        matches!(self, Self::Person)
    }

    /// Whether agents created by `self` are subject to child attenuation (§10.2).
    pub const fn requires_child_attenuation(&self) -> bool {
        matches!(self, Self::Session { .. })
    }
}

impl fmt::Display for Principal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.canonical_key())
    }
}

/// Checks visibility under §10.1, returning `unknownAgent` (never `forbidden`) when unseen.
pub fn check_visible(caller: &Principal, owner: Option<&Principal>) -> Result<(), ManagedError> {
    if caller.can_see(owner) {
        Ok(())
    } else {
        Err(ManagedError::new(
            ErrorCode::UnknownAgent,
            "No such agent.",
        ))
    }
}

/// Authority scope of a creating agent principal (§10.2).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParentScope {
    pub workspace: Option<String>,
    pub allowed_harnesses: Vec<String>,
    pub isolation: Isolation,
}

/// Requested authority for a child agent created by another agent (§10.2).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChildRequest {
    pub workspace: Option<String>,
    pub harness: String,
    pub isolation: Isolation,
}

/// Enforces §10.2: an agent created by another agent MUST NOT receive more authority than its creator.
pub fn check_attenuation(parent: &ParentScope, child: &ChildRequest) -> Result<(), ManagedError> {
    if !parent
        .allowed_harnesses
        .iter()
        .any(|h| h == &child.harness)
    {
        return Err(ManagedError::new(
            ErrorCode::Forbidden,
            "child agent cannot use a harness its creator lacks",
        ));
    }
    if child.isolation < parent.isolation {
        return Err(ManagedError::new(
            ErrorCode::Forbidden,
            "child agent cannot run with weaker isolation than its creator",
        ));
    }
    if let Some(parent_ws) = &parent.workspace {
        let Some(child_ws) = &child.workspace else {
            return Err(ManagedError::new(
                ErrorCode::Forbidden,
                "child agent must stay within its creator's workspace",
            ));
        };
        if !workspace_is_within(parent_ws, child_ws) {
            return Err(ManagedError::new(
                ErrorCode::Forbidden,
                "child agent workspace escapes its creator's workspace",
            ));
        }
    }
    Ok(())
}

/// Lexical path containment check (no filesystem IO): normalizes `.` and rejects `..` traversal
/// or sibling-prefix tricks (`/app-other` is NOT within `/app`).
fn workspace_is_within(parent: &str, child: &str) -> bool {
    let Some(parent_norm) = normalize_absolute(Path::new(parent)) else {
        return false;
    };
    let Some(child_norm) = normalize_absolute(Path::new(child)) else {
        return false;
    };
    child_norm.starts_with(&parent_norm)
}

fn normalize_absolute(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                // Reject any `..` traversal in untrusted child paths so symlink escapes cannot sneak through.
                return None;
            }
            Component::Normal(part) => out.push(part),
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn principal_canonical_keys_round_trip() {
        let principals = [
            Principal::Person,
            Principal::LocalUser,
            Principal::Session {
                session_id: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b".to_owned(),
            },
            Principal::Remote {
                account_id: "acct_123".to_owned(),
                client_id: "mcpfs_abc".to_owned(),
            },
            Principal::RemoteOwner {
                account_id: "acct_123".to_owned(),
                client_id: "mcpfs_owner".to_owned(),
            },
        ];
        for p in principals {
            let key = p.canonical_key();
            assert_eq!(Principal::parse_canonical_key(&key).unwrap(), p);
        }
        assert!(Principal::parse_canonical_key("").is_err());
        assert!(Principal::parse_canonical_key("session:").is_err());
        assert!(Principal::parse_canonical_key("remote:only_account").is_err());
        assert!(Principal::parse_canonical_key("remote::client").is_err());
        assert!(Principal::parse_canonical_key("remote_owner:only_account").is_err());
        assert!(Principal::parse_canonical_key("remote_owner::client").is_err());
    }

    #[test]
    fn visibility_hides_unseen_agents_as_unknown_agent() {
        let s1 = Principal::Session {
            session_id: "s1".to_owned(),
        };
        let s2 = Principal::Session {
            session_id: "s2".to_owned(),
        };
        let remote = Principal::Remote {
            account_id: "a".to_owned(),
            client_id: "c".to_owned(),
        };
        let remote_owner = Principal::RemoteOwner {
            account_id: "a".to_owned(),
            client_id: "owner".to_owned(),
        };

        assert!(Principal::Person.can_see(Some(&s1)));
        assert!(Principal::Person.can_see(None));
        assert!(Principal::LocalUser.can_see(Some(&s1)));
        assert!(Principal::LocalUser.can_see(None));
        assert!(remote_owner.can_see(Some(&s1)));
        assert!(remote_owner.can_see(Some(&remote)));
        assert!(remote_owner.can_see(None));

        assert!(s1.can_see(Some(&s1)));
        assert!(!s1.can_see(Some(&s2)));
        assert!(!s1.can_see(None));
        assert!(!remote.can_see(Some(&s1)));
        assert!(!remote.can_see(Some(&remote_owner)));
        assert!(!remote.can_see(None));

        let err = check_visible(&s2, Some(&s1)).unwrap_err();
        assert_eq!(err.code, ErrorCode::UnknownAgent);
    }

    #[test]
    fn only_person_may_answer_person_questions() {
        assert!(Principal::Person.can_answer_person_question());
        assert!(!Principal::LocalUser.can_answer_person_question());
        assert!(
            !Principal::Session {
                session_id: "s1".to_owned()
            }
            .can_answer_person_question()
        );
        assert!(
            !Principal::Remote {
                account_id: "a".to_owned(),
                client_id: "c".to_owned()
            }
            .can_answer_person_question()
        );
        assert!(
            !Principal::RemoteOwner {
                account_id: "a".to_owned(),
                client_id: "owner".to_owned()
            }
            .can_answer_person_question()
        );
    }

    #[test]
    fn attenuation_blocks_escapes_weaker_isolation_and_extra_harnesses() {
        let parent = ParentScope {
            workspace: Some("/Users/leo/repo".to_owned()),
            allowed_harnesses: vec!["pi".to_owned()],
            isolation: Isolation::Workspace,
        };

        // Same workspace or nested subdirectory is allowed.
        for ok_ws in ["/Users/leo/repo", "/Users/leo/repo/sub", "/Users/leo/repo/./a/b"] {
            assert!(
                check_attenuation(
                    &parent,
                    &ChildRequest {
                        workspace: Some(ok_ws.to_owned()),
                        harness: "pi".to_owned(),
                        isolation: Isolation::Workspace,
                    }
                )
                .is_ok(),
                "expected {ok_ws} to be allowed"
            );
        }

        // Stronger isolation (Sandbox >= Workspace) is allowed.
        assert!(
            check_attenuation(
                &parent,
                &ChildRequest {
                    workspace: Some("/Users/leo/repo".to_owned()),
                    harness: "pi".to_owned(),
                    isolation: Isolation::Sandbox,
                }
            )
            .is_ok()
        );

        // Escaped workspaces, traversal, sibling prefixes, relative paths, and None are rejected.
        for bad_ws in [
            None,
            Some("/etc"),
            Some("/Users/leo/repo-other"),
            Some("/Users/leo/repo/../other"),
            Some("relative/sub"),
        ] {
            let err = check_attenuation(
                &parent,
                &ChildRequest {
                    workspace: bad_ws.map(str::to_owned),
                    harness: "pi".to_owned(),
                    isolation: Isolation::Workspace,
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::Forbidden);
        }

        // Weaker isolation rejected.
        assert_eq!(
            check_attenuation(
                &parent,
                &ChildRequest {
                    workspace: Some("/Users/leo/repo".to_owned()),
                    harness: "pi".to_owned(),
                    isolation: Isolation::None,
                }
            )
            .unwrap_err()
            .code,
            ErrorCode::Forbidden
        );

        // Undeclared harness rejected.
        assert_eq!(
            check_attenuation(
                &parent,
                &ChildRequest {
                    workspace: Some("/Users/leo/repo".to_owned()),
                    harness: "codex".to_owned(),
                    isolation: Isolation::Workspace,
                }
            )
            .unwrap_err()
            .code,
            ErrorCode::Forbidden
        );
    }
}
