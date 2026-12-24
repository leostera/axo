/** Display copy only. Raw identifiers remain on the transcript and in each row's tooltip. */
export interface ToolWording {
  readonly label: string;
  readonly past: string;
  readonly running: string;
}

type Verb = "list" | "check" | "start" | "message" | "read" | "update" | "supervise" | "search" | "ask" | "run" | "create" | "delete" | "stop" | "open" | "close" | "write" | "move" | "share" | "save";
const verbs: Record<Verb, readonly [string, string]> = {
  list: ["Listed", "Listing"], check: ["Checked", "Checking"], start: ["Started", "Starting"],
  message: ["Messaged", "Messaging"], read: ["Read", "Reading"], update: ["Updated", "Updating"],
  supervise: ["Supervised", "Supervising"], search: ["Searched", "Searching"], ask: ["Asked", "Asking"],
  run: ["Ran", "Running"], create: ["Created", "Creating"], delete: ["Deleted", "Deleting"],
  stop: ["Stopped", "Stopping"], open: ["Opened", "Opening"], close: ["Closed", "Closing"],
  write: ["Wrote", "Writing"], move: ["Moved", "Moving"], share: ["Shared", "Sharing"],
  save: ["Saved", "Saving"],
};
// Object-first API identifiers do not read naturally when merely replacing their underscores.
const actions: Record<string, readonly [Verb, string, string?]> = {
  hosts_list: ["list", "hosts"], projects_list: ["list", "projects"],
  projects_get: ["check", "project", "Get project"], projects_create: ["create", "project"],
  projects_update: ["update", "project"], projects_move: ["move", "session"],
  projects_coordinate: ["update", "project coordinator"], projects_usage: ["check", "project usage"],
  agents_list: ["list", "agents"], agents_get: ["check", "agent"], agents_create: ["start", "agent"],
  agents_prompt: ["message", "agent"], agents_history: ["read", "agent history"],
  agents_update: ["update", "agent"], agents_supervise: ["supervise", "agent"],
  agents_sessions: ["list", "agent sessions"], agents_cancel: ["stop", "agent"],
  agents_delete: ["delete", "agent"], agents_configure: ["update", "agent configuration"],
  agents_models: ["list", "agent models"], agents_submission: ["check", "message delivery"],
  agents_supervisions: ["list", "agent supervisions"], agents_unsupervise: ["stop", "agent supervision"],
  agents_wake: ["start", "agent"],
  sessions_list: ["list", "sessions"], sessions_get: ["check", "session"],
  sessions_read: ["read", "session"], sessions_search: ["search", "sessions"],
  sessions_create: ["create", "session"], sessions_delete: ["delete", "session"],
  sessions_append: ["write", "session message"], sessions_fork: ["create", "session branch"],
  sessions_merge: ["update", "session branch", "Merge session"],
  sessions_rebase: ["update", "session branch", "Rebase session"],
  sessions_redact: ["update", "session redaction", "Redact session"],
  sessions_share: ["share", "session"], sessions_unshare: ["stop", "session sharing"],
  sessions_translate: ["create", "session translation", "Translate session"],
  elicitation_create: ["ask", "user"], apps_tools_search: ["search", "app tools"],
  apps_tools_call: ["run", "app tool"],
  terminals_list: ["list", "terminals"], terminals_create: ["open", "terminal"],
  terminals_read: ["read", "terminal"], terminals_write: ["write", "terminal input"],
  terminals_close: ["close", "terminal"], terminals_resize: ["update", "terminal size"],
  terminals_signal: ["message", "terminal", "Signal terminal"],
  timers_list: ["list", "timers"], timers_create: ["create", "timer"], timers_cancel: ["stop", "timer"],
  files_list: ["list", "files"], files_delete: ["delete", "file"], files_upload_prepare: ["create", "file upload"],
  app_assets_list: ["list", "files"], app_assets_get: ["check", "file", "Get file"],
  app_assets_read: ["read", "file"], app_assets_save: ["save", "file"],
  computer_list_apps: ["list", "apps"], computer_list_windows: ["list", "windows"],
  computer_get_window_state: ["check", "window"], computer_capabilities: ["check", "computer capabilities"],
  computer_screenshot: ["create", "screenshot", "Take screenshot"], computer_act: ["run", "computer action"],
  computer_run_steps: ["run", "computer steps"], computer_request_input: ["ask", "for computer input"],
  bash: ["run", "command"], exec_command: ["run", "command"], shell_command: ["run", "command"],
  read: ["read", "file"], edit: ["update", "file", "Edit file"], write: ["write", "file"],
  codemode: ["run", "code"], mcpScript: ["run", "script"], exec: ["run", "code"],
  web_search: ["search", "web"], source_check: ["check", "sources"], fetch_content: ["read", "web content"],
  get_search_content: ["read", "search results"], model_fallback_config: ["update", "model fallback settings"],
};

const words: Record<string, string> = {
  api: "API", css: "CSS", html: "HTML", http: "HTTP", https: "HTTPS", id: "ID", ids: "IDs",
  ios: "iOS", json: "JSON", mcp: "MCP", pr: "PR", prs: "PRs", sql: "SQL", ui: "UI", url: "URL", urls: "URLs",
  github: "GitHub", gitlab: "GitLab", macos: "macOS",
};
function humanize(name: string): string {
  const text = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").split(/[_\s.\-]+/).filter(Boolean)
    .map(word => Object.hasOwn(words, word.toLowerCase()) ? words[word.toLowerCase()]! : word.toLowerCase()).join(" ");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "Tool";
}

/** Handles both direct Axo names and namespaced MCP/function calls without exposing wire names. */
export function toolWording(raw: string): ToolWording {
  const name = raw.replace(/^functions\./, "");
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) {
    const server = mcp[1]!;
    const tool = mcp[2]!;
    if (server.toLowerCase() === "axo") return toolWording(tool);
    const label = `${humanize(server)} · ${humanize(tool)}`;
    return { label, past: `Ran ${label}`, running: `Running ${label}` };
  }
  const action = Object.hasOwn(actions, name) ? actions[name] : undefined;
  if (action) {
    const [verb, object, label] = action;
    const [past, running] = verbs[verb];
    return { label: label ?? `${humanize(verb)} ${object}`, past: `${past} ${object}`, running: `${running} ${object}` };
  }
  const label = humanize(name);
  return { label, past: `Ran ${label}`, running: `Running ${label}` };
}

export function toolLabel(name: string): string { return toolWording(name).label; }

export function toolSummary(name: string, status: "running" | "completed" | "failed"): string {
  const wording = toolWording(name);
  if (status === "failed") return `Failed · ${wording.label}`;
  return status === "running" ? `${wording.running}…` : wording.past;
}
