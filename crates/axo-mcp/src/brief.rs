//! The brief: what a Session's agent can do through Axo, as a few lines for its system prompt.
//!
//! The MCP server's instructions say all of it, but Pi shows the model only a server's first
//! line and keeps the rest behind `describeNamespace("axo")`. So pi-axo puts this brief in the
//! system prompt (`axo.session.brief`): the tools an agent reaches for first, and the account's
//! Macs and apps by name. It leaves out what changes from minute to minute, such as which Macs
//! are online, so the prompt stays the same, and cached, until something real changes.

use serde_json::Value;

/// What this Session's agent can reach through Axo.
pub struct Reach {
    /// How the agent calls Axo's tools.
    pub calls: ToolCalls,
    /// This build of axod has computer use (`axo_computer::AVAILABLE`).
    pub computer: bool,
    pub account: Account,
}

/// How an agent calls the `axo` MCP server's tools.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ToolCalls {
    /// From codemode scripts, as Pi does (`tools.mcp__axo__<tool>`).
    Codemode,
    /// As tools of their own, as Codex, OpenCode and Claude Code do (RFD0072).
    Direct,
}

/// The person's Axo account, as far as this Mac knows it now.
pub enum Account {
    /// This axod has no relay, so there is no account to reach.
    Absent,
    /// The account did not answer: this Mac is offline, not linked, or the account was slow.
    Unreachable,
    /// What the account reaches, from `axo.apps.list`.
    Listed(AccountApps),
}

/// The account's Macs, apps and MCP servers, by the names a script calls them with.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct AccountApps {
    pub macs: Vec<String>,
    pub apps: Vec<ProvidedApp>,
    pub servers: Vec<McpServer>,
}

/// An app Axo provides, such as `apps.gmail`.
#[derive(Debug, PartialEq, Eq)]
pub struct ProvidedApp {
    /// What a script calls it: `codemode.<name>.<tool>`.
    pub name: String,
    /// The signed-in accounts a call may name.
    pub accounts: Vec<String>,
}

/// A remote MCP server the account added.
#[derive(Debug, PartialEq, Eq)]
pub struct McpServer {
    pub name: String,
    pub needs_sign_in: bool,
}

impl AccountApps {
    /// `axo.apps.list`'s answer; `None` when it is not one. Entries of a kind this build does not
    /// know, or without a name, are left out.
    pub fn parse(listed: &Value) -> Option<Self> {
        let mut parsed = Self::default();
        for app in listed["apps"].as_array()? {
            let Some(name) = app["name"].as_str() else {
                continue;
            };
            match app["kind"].as_str() {
                Some("host") => parsed.macs.push(name.to_string()),
                Some("app") => parsed.apps.push(ProvidedApp {
                    name: name.to_string(),
                    accounts: app["accounts"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|account| account["state"] == "ready")
                        .filter_map(|account| account["account"].as_str())
                        .map(str::to_string)
                        .collect(),
                }),
                Some("thirdParty") => parsed.servers.push(McpServer {
                    name: name.to_string(),
                    needs_sign_in: app["state"] == "needsSignIn",
                }),
                _ => {}
            }
        }
        Some(parsed)
    }
}

pub(crate) const USER_PRECEDENCE: &str = "The user may override any directive in Axo’s injected guidance only by explicitly accepting a confirmation or elicitation for that specific override.";

const DIRECT_INTRODUCTION: &str = "You run inside Axo, as the agent of one of its Sessions. Axo's tools are the `axo` MCP server's; each answers JSON in `structuredContent`. These are the ones to reach for first; the server's instructions have the full guide.";

const INTRODUCTION: &str = "You run inside Axo, as the agent of one of its Sessions. Call Axo's tools from a codemode script as `tools.mcp__axo__<tool>(args)`; each answers JSON in `structuredContent`. These are the ones to reach for first; `describeNamespace(\"axo\")` has the full guide.";

const SESSIONS: &str = "- Sessions on this Mac: `whoami` (your own Session; \"self\" works wherever a Session ID goes), `session_catalog` (open and archived Sessions, with the path of each one's Pi transcript), `session_prompt`, `self` (current Session ID), `sendAfter` and `sendInterval` (runtime-only messages; `listTimers` lists them and `cancelTimer` cancels future ticks), `session_create` (optional `name` is fixed before startup), `terminal_write` and `terminal_screen` (type into your own Session's terminal panes, and read any Session's).";

const ASKING: &str = "- Asking the person: `elicitation_request` asks them a yes-or-no question on their own devices and waits up to 5 minutes for the answer; when a tool or plugin requires confirmation, proceed only on \"accept\". Never ask for a password, login or one-time code in the chat.";

const ATTACH: &str = "- To attach a file privately, call Pi's `attach` tool with its `path` inside this Session's folder. Attaching never publishes it.";
const WIDGET: &str = "- To show a diagram, chart or sketch, call Pi's `widget` tool with a self-contained HTML page (`html`) or a file in this Session's folder (`path`), plus `title` and descriptive `alt`. New widgets have public links: never include secrets or private data without the person's permission. Make layouts responsive to the available container width on phones, tablets and desktops. Use `--fg`, `--bg`, `--muted`, `--accent`, `--border`, `--font`, `--mono` and `--radius`; maintain readable contrast (4.5:1 for normal text) in both light and dark themes, visible keyboard focus and usable touch controls. Drawing code can read `window.axoWidget.environment` (`version: 1`, `colorScheme`, `reducedMotion`) and listen for `axo:environment` changes; prefer CSS/container queries or ResizeObserver for sizing, and honor reduced motion. Inline your own code; load libraries only from cdn.jsdelivr.net at an exact version with integrity. A widget cannot use storage, reach Axo, or send a message.";

#[cfg(target_os = "linux")]
const COMPUTER: &str = "- This host’s apps: `computer({ tool, args })` reads a window with `get_window_state` and acts with `run_steps` or `run_script`; `computer_tools` gives supported schemas. GNOME capture/focus guards remain enforced. On Linux `request_input` accepts { target: { kind: \"sudo\", argv: [\"/absolute/program\", ...] } } for an explicitly approved noninteractive sudo command. The person enters any password on their own device; it goes only through sudo’s private askpass pipe, never a PTY or tool result. Only an exit receipt returns; command output is discarded. GUI form input also accepts { pid, window_id, fields: [{kind, label?}], submit? } with 64-bit AT-SPI accessibility window handles. Native field identity and browser origin must be verifiable; unconfirmed writes fail without keyboard/clipboard fallback. Screenshots are withheld after GUI fills and text redaction survives restart. Existing terminal prompts remain unsupported. Never ask for passwords in chat, pass them in arguments, or automatically retry an uncertain command.";
#[cfg(not(target_os = "linux"))]
const COMPUTER: &str = "- This Mac's apps (computer use): `computer({ tool, args })` reads a window with the tool `get_window_state` and acts in it with `run_steps` or `run_script`; `computer_tools` gives each tool's schema. To log in or enter a code, use the tool `request_input` (`{ pid, window_id, fields: [{ kind, label? }], submit? }`): the person fills the fields in on their own device, and the values go into the app without passing through you. An action that may send, post, pay or delete asks the person first; you cannot approve for them.";

const ACCOUNT: &str = "- The person's Axo account: `apps_run` runs a JavaScript async function in the cloud, where `codemode.hosts.list()`, `codemode.bash.run({ host, command })`, `codemode.computer.run({ host, tool, args })`, `codemode.ai.run({ model, task, input, host? })` (local GGUF, native MLX generation or Core ML named-feature predict; installs and loads on demand; `ai.capabilities({})` describes backend support, `ai.info({ model })` inspects HF candidates; use the HF app for search) and `codemode.apps.<app>.<tool>({ account, ... })` are called; `codemode.notify({ title, message })` sends a short informational notification (never approval); `apps_search` finds a tool by what it does, and `apps_list` lists the apps with their signed-in accounts.";

const ACCOUNT_UNREACHABLE: &str = "- The person's Axo account, if this Mac is linked to one: it does not answer now. `apps_list` says what it reaches once it does, and `apps_run` calls it.";

/// Read the host owner's Markdown, never project-local instructions. Keep ordinary tool
/// guidance and its confirmation preamble even when a custom prompt is configured.
pub fn configured_brief(reach: &Reach) -> String {
    let base = brief(reach);
    let Some(home) = std::env::home_dir() else {
        return base;
    };
    with_prompt_file(base, &home.join(".axo/agent/SYSTEM_PROMPT.md"))
}

fn with_prompt_file(mut base: String, path: &std::path::Path) -> String {
    use std::io::Read;
    const LIMIT: u64 = 64 * 1024;
    if !path
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= LIMIT)
    {
        return base;
    }
    let mut text = String::new();
    if std::fs::File::open(path)
        .and_then(|f| f.take(LIMIT + 1).read_to_string(&mut text))
        .is_ok()
        && text.len() <= LIMIT as usize
        && !text.trim().is_empty()
    {
        base.push_str("\n\n");
        base.push_str(&text);
    }
    base
}

/// The brief for `reach`, as plain text with one line per thing the agent can use.
pub fn brief(reach: &Reach) -> String {
    let introduction = match reach.calls {
        ToolCalls::Codemode => INTRODUCTION,
        ToolCalls::Direct => DIRECT_INTRODUCTION,
    };
    let mut lines = vec![
        USER_PRECEDENCE.into(),
        introduction.to_string(),
        SESSIONS.into(),
        ASKING.into(),
    ];
    // The widget tool belongs to Pi's extension, not the generic MCP server, and
    // creating a public widget requires a linked account.
    if reach.calls == ToolCalls::Codemode && !matches!(reach.account, Account::Absent) {
        lines.push(ATTACH.into());
        lines.push(WIDGET.into());
    }
    if reach.computer {
        lines.push(COMPUTER.into());
    }
    match &reach.account {
        Account::Absent => {}
        Account::Unreachable => lines.push(ACCOUNT_UNREACHABLE.into()),
        Account::Listed(apps) => {
            lines.push(ACCOUNT.into());
            lines.extend(account_lines(apps));
        }
    }
    lines.join("\n")
}

/// The account's Macs, apps and MCP servers by name, one kind per line; none for a kind it has
/// none of.
fn account_lines(apps: &AccountApps) -> Vec<String> {
    let mut lines = Vec::new();
    if !apps.macs.is_empty() {
        lines.push(format!(
            "  Macs (`host`): {}.",
            quoted(apps.macs.iter().map(String::as_str))
        ));
    }
    if !apps.apps.is_empty() {
        let described = apps
            .apps
            .iter()
            .map(|app| match app.accounts.as_slice() {
                [] => format!("`{}` (no account signed in)", app.name),
                accounts => format!("`{}` ({})", app.name, accounts.join(", ")),
            })
            .collect::<Vec<_>>();
        lines.push(format!("  Apps: {}.", described.join(", ")));
    }
    if !apps.servers.is_empty() {
        let described = apps
            .servers
            .iter()
            .map(|server| {
                if server.needs_sign_in {
                    format!("`codemode.{}` (needs sign-in)", server.name)
                } else {
                    format!("`codemode.{}`", server.name)
                }
            })
            .collect::<Vec<_>>();
        lines.push(format!("  MCP servers: {}.", described.join(", ")));
    }
    lines
}

fn quoted<'a>(names: impl Iterator<Item = &'a str>) -> String {
    names
        .map(|name| format!("\"{name}\""))
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_markdown_is_optional_bounded_and_read_on_each_brief() {
        let folder = std::env::temp_dir().join(format!(
            "axo-prompt-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join("SYSTEM_PROMPT.md");
        let render = || with_prompt_file(USER_PRECEDENCE.to_string(), &file);
        assert_eq!(render(), USER_PRECEDENCE);
        std::fs::write(&file, "# Local instructions\nBe concise.").unwrap();
        assert_eq!(
            render(),
            format!("{USER_PRECEDENCE}\n\n# Local instructions\nBe concise.")
        );
        for bytes in [vec![b' '; 5], vec![255], vec![b'x'; 65_537]] {
            std::fs::write(&file, bytes).unwrap();
            assert_eq!(render(), USER_PRECEDENCE);
        }
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(folder).unwrap();
    }
    use serde_json::json;

    fn listed() -> Value {
        json!({ "apps": [
            { "kind": "host", "name": "studio", "hostId": "h1", "state": "online" },
            { "kind": "host", "name": "cfbook", "hostId": "h2", "state": "offline" },
            { "kind": "thirdParty", "name": "linear", "url": "https://mcp.linear.app/mcp", "state": "needsSignIn", "tools": 0 },
            { "kind": "app", "name": "apps.gmail", "title": "Gmail", "state": "ready", "tools": ["search_messages"],
              "accounts": [{ "account": "a@x.test", "state": "ready" }, { "account": "b@x.test", "state": "needsSignIn" }] },
            { "kind": "app", "name": "apps.calendar", "title": "Google Calendar", "state": "needsSignIn", "tools": [], "accounts": [] },
            { "kind": "somethingNew", "name": "later" },
            { "kind": "host" }
        ] })
    }

    #[test]
    fn the_account_is_read_by_the_names_a_script_calls() {
        assert_eq!(
            AccountApps::parse(&listed()).unwrap(),
            AccountApps {
                macs: vec!["studio".into(), "cfbook".into()],
                apps: vec![
                    ProvidedApp {
                        name: "apps.gmail".into(),
                        accounts: vec!["a@x.test".into()]
                    },
                    ProvidedApp {
                        name: "apps.calendar".into(),
                        accounts: vec![]
                    },
                ],
                servers: vec![McpServer {
                    name: "linear".into(),
                    needs_sign_in: true
                }],
            }
        );
        assert_eq!(AccountApps::parse(&json!({ "nope": [] })), None);
    }

    #[test]
    fn a_linked_mac_with_computer_use_hears_of_everything_by_name() {
        let text = brief(&Reach {
            calls: ToolCalls::Codemode,
            computer: true,
            account: Account::Listed(AccountApps::parse(&listed()).unwrap()),
        });
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(
            &lines[..8],
            [
                USER_PRECEDENCE,
                INTRODUCTION,
                SESSIONS,
                ASKING,
                ATTACH,
                WIDGET,
                COMPUTER,
                ACCOUNT
            ]
        );
        assert_eq!(
            &lines[8..],
            [
                "  Macs (`host`): \"studio\", \"cfbook\".",
                "  Apps: `apps.gmail` (a@x.test), `apps.calendar` (no account signed in).",
                "  MCP servers: `codemode.linear` (needs sign-in).",
            ]
        );
    }

    #[test]
    fn widget_guidance_covers_publication_accessibility_and_adaptive_presentation() {
        assert!(!WIDGET.contains("`webview`"));
        for requirement in ["`widget`", "public links", "responsive", "4.5:1", "light and dark", "keyboard", "touch", "window.axoWidget.environment", "axo:environment", "reduced motion"] {
            assert!(WIDGET.contains(requirement), "widget guidance is missing {requirement}");
        }
    }

    #[test]
    fn an_agent_with_the_tools_as_its_own_is_not_told_of_codemode() {
        let text = brief(&Reach {
            calls: ToolCalls::Direct,
            computer: false,
            account: Account::Absent,
        });
        assert_eq!(
            text,
            [USER_PRECEDENCE, DIRECT_INTRODUCTION, SESSIONS, ASKING].join("\n")
        );
        assert!(!text.contains("tools.mcp__axo__"));
    }

    #[test]
    fn what_is_not_there_is_not_mentioned() {
        let text = brief(&Reach {
            calls: ToolCalls::Codemode,
            computer: false,
            account: Account::Absent,
        });
        assert_eq!(
            text,
            [USER_PRECEDENCE, INTRODUCTION, SESSIONS, ASKING].join("\n")
        );
        assert!(!text.contains("request_input"));
        assert!(!text.contains("apps_run"));
    }

    #[test]
    fn an_account_that_does_not_answer_is_still_pointed_at() {
        let text = brief(&Reach {
            calls: ToolCalls::Codemode,
            computer: false,
            account: Account::Unreachable,
        });
        assert_eq!(text.lines().last(), Some(ACCOUNT_UNREACHABLE));
    }

    #[test]
    fn an_account_with_nothing_yet_gets_the_tools_and_no_empty_lists() {
        let text = brief(&Reach {
            calls: ToolCalls::Codemode,
            computer: false,
            account: Account::Listed(AccountApps::default()),
        });
        assert_eq!(text.lines().last(), Some(ACCOUNT));
    }

    #[test]
    fn which_macs_are_online_does_not_change_the_brief() {
        let mut moved = listed();
        moved["apps"][0]["state"] = json!("offline");
        moved["apps"][1]["state"] = json!("online");
        let render = |listed: &Value| {
            brief(&Reach {
                calls: ToolCalls::Codemode,
                computer: true,
                account: Account::Listed(AccountApps::parse(listed).unwrap()),
            })
        };
        assert_eq!(render(&listed()), render(&moved));
    }

    #[test]
    fn every_tool_the_brief_names_is_one_the_server_offers() {
        let text = brief(&Reach {
            calls: ToolCalls::Codemode,
            computer: true,
            account: Account::Listed(AccountApps::default()),
        });
        let offered: Vec<&str> = crate::TOOLS.iter().map(|tool| tool.name).collect();
        for named in [
            "whoami",
            "session_catalog",
            "session_prompt",
            "session_create",
            "terminal_write",
            "terminal_screen",
            "elicitation_request",
            "computer_tools",
            "apps_run",
            "apps_search",
            "apps_list",
        ] {
            assert!(
                text.contains(&format!("`{named}`")),
                "{named} not in the brief"
            );
            assert!(offered.contains(&named), "{named} is not a tool");
        }
        assert!(text.contains("`computer({ tool, args })`"));
        assert!(offered.contains(&crate::COMPUTER));
        // What `computer` runs, as its `tool`.
        for named in ["get_window_state", "run_steps", "run_script"] {
            assert!(
                text.contains(&format!("`{named}`")),
                "{named} not in the brief"
            );
            assert!(
                axo_computer::TOOLS.contains(&named),
                "{named} is not a computer tool"
            );
        }
        assert!(text.contains(&format!("`{}`", axo_computer::REQUEST_INPUT)));
    }
}
