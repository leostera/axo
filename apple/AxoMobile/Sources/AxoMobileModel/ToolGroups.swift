import Foundation

/// Where a tool's row sits among the tools the agent used one after another, with nothing said in
/// between: they show as one block, headed by what they did together. As on the web.
public struct ToolGroupPlace: Equatable, Sendable {
  public let first: Bool
  public let last: Bool
  /// On the first row of a block of two or more: what the block did, as "Read 3 files, ran a command".
  public let title: String?

  public init(first: Bool, last: Bool, title: String?) {
    self.first = first
    self.last = last
    self.title = title
  }

  /// Each row's place in its block, for rows given by their tool (nil for a row that is not a tool's).
  public static func places(_ tools: [ToolActivity?]) -> [ToolGroupPlace?] {
    var places = [ToolGroupPlace?](repeating: nil, count: tools.count)
    var start = 0
    while start < tools.count {
      guard tools[start] != nil else {
        start += 1
        continue
      }
      var end = start
      while end + 1 < tools.count, tools[end + 1] != nil { end += 1 }
      let block = tools[start...end].compactMap { $0 }
      let title = block.count > 1 ? Self.title(of: block) : nil
      for index in start...end {
        places[index] = ToolGroupPlace(first: index == start, last: index == end, title: index == start ? title : nil)
      }
      start = end + 1
    }
    return places
  }

  /// What a block of tools did, in the order it first did each thing: "Read 3 files, edited 2 files, ran 4 commands".
  public static func title(of tools: [ToolActivity]) -> String {
    struct Action {
      let verb: String
      let one: String
      let many: String
      var things: Set<String> = []
      var count = 0
    }
    var order: [String] = []
    var actions: [String: Action] = [:]
    for tool in tools {
      let (verb, one, many) = action(tool)
      let key = "\(verb) \(one) \(many)"
      var entry = actions[key] ?? Action(verb: verb, one: one, many: many)
      entry.count += 1
      // A file edited twice is one file edited.
      if many == "files", let path = tool.subtitle?.components(separatedBy: " · ").first { entry.things.insert(path) }
      if actions[key] == nil { order.append(key) }
      actions[key] = entry
    }
    struct Phrase {
      let verb: String
      var objects: [String]
      let named: Bool
    }
    var phrases: [Phrase] = []
    let entries = order.compactMap { actions[$0] }
    for action in entries.prefix(3) {
      let n = action.things.isEmpty ? action.count : action.things.count
      let short = action.one.count > 48 ? String(action.one.prefix(47)) + "…" : action.one
      let object = n == 1 ? short : action.many.isEmpty ? "\(short) \(n) times" : "\(n) \(action.many)"
      if action.many.isEmpty, let last = phrases.indices.last,
        phrases[last].named, phrases[last].verb == action.verb {
        phrases[last].objects.append(object)
      } else {
        phrases.append(Phrase(verb: action.verb, objects: [object], named: action.many.isEmpty))
      }
    }
    let sentence = phrases.map { "\($0.verb) \(englishList($0.objects))" }.joined(separator: ", ")
    let hidden = entries.dropFirst(3).reduce(0) { $0 + $1.count }
    return sentence.prefix(1).uppercased() + sentence.dropFirst() + (hidden > 0 ? " · +\(hidden) more" : "")
  }

  private static func englishList(_ items: [String]) -> String {
    if items.count < 2 { return items.first ?? "" }
    if items.count == 2 { return items.joined(separator: " and ") }
    return items.dropLast().joined(separator: ", ") + ", and " + (items.last ?? "")
  }

  /// How a tool's work reads: its verb, and what it acts on, one and many.
  private static func action(_ tool: ToolActivity) -> (String, String, String) {
    switch tool.name {
    case "bash": return ("ran", "a command", "commands")
    case "edit": return ("edited", "a file", "files")
    case "write": return ("wrote", "a file", "files")
    case "read": return ("read", "a file", "files")
    case "codemode", "mcpScript": return ("ran", "a script", "scripts")
    case "grep", "find", "ls", "search": return ("searched", "once", "times")
    default:
      let summary = tool.summary.trimmingCharacters(in: CharacterSet(charactersIn: "…"))
      let parts = summary.split(separator: " ", maxSplits: 1)
      return (parts.first.map { $0.lowercased() } ?? "ran", parts.count > 1 ? String(parts[1]) : tool.displayName, "")
    }
  }
}

/// Human wording shared by tool rows and group summaries. Mirrors Web's tool-labels.ts.
struct ToolWording {
  let label: String
  let past: String
  let running: String

  init(_ raw: String) {
    let name = raw.hasPrefix("functions.") ? String(raw.dropFirst("functions.".count)) : raw
    if name.hasPrefix("mcp__"), let separator = name.dropFirst(5).range(of: "__") {
      let server = String(name[name.index(name.startIndex, offsetBy: 5)..<separator.lowerBound])
      let tool = String(name[separator.upperBound...])
      if server.lowercased() == "axo" { self.init(tool); return }
      let label = Self.humanize(server) + " · " + Self.humanize(tool)
      self.init(label: label, past: "Ran " + label, running: "Running " + label)
      return
    }
    if let action = Self.actions[name], let verb = Self.verbs[action.0] {
      self.init(label: action.2 ?? Self.humanize(action.0) + " " + action.1,
        past: verb.0 + " " + action.1, running: verb.1 + " " + action.1)
      return
    }
    let label = Self.humanize(name)
    self.init(label: label, past: "Ran " + label, running: "Running " + label)
  }

  private init(label: String, past: String, running: String) {
    self.label = label
    self.past = past
    self.running = running
  }

  private static func humanize(_ name: String) -> String {
    let spaced = name.replacingOccurrences(of: "([a-z0-9])([A-Z])", with: "$1 $2", options: .regularExpression)
    let words = spaced.components(separatedBy: CharacterSet(charactersIn: "_ .-").union(.whitespacesAndNewlines))
      .filter { !$0.isEmpty }.map { acronyms[$0.lowercased()] ?? $0.lowercased() }
    let text = words.joined(separator: " ")
    return text.isEmpty ? "Tool" : text.prefix(1).uppercased() + text.dropFirst()
  }

  private static let acronyms = [
    "api": "API", "css": "CSS", "html": "HTML", "http": "HTTP", "https": "HTTPS",
    "id": "ID", "ids": "IDs", "ios": "iOS", "json": "JSON", "mcp": "MCP", "pr": "PR", "prs": "PRs",
    "sql": "SQL", "ui": "UI", "url": "URL", "urls": "URLs", "github": "GitHub", "gitlab": "GitLab", "macos": "macOS",
  ]

  private static let verbs: [String: (String, String)] = [
    "list": ("Listed", "Listing"),
    "check": ("Checked", "Checking"),
    "start": ("Started", "Starting"),
    "message": ("Messaged", "Messaging"),
    "read": ("Read", "Reading"),
    "update": ("Updated", "Updating"),
    "supervise": ("Supervised", "Supervising"),
    "search": ("Searched", "Searching"),
    "ask": ("Asked", "Asking"),
    "run": ("Ran", "Running"),
    "create": ("Created", "Creating"),
    "delete": ("Deleted", "Deleting"),
    "stop": ("Stopped", "Stopping"),
    "open": ("Opened", "Opening"),
    "close": ("Closed", "Closing"),
    "write": ("Wrote", "Writing"),
    "move": ("Moved", "Moving"),
    "share": ("Shared", "Sharing"),
    "save": ("Saved", "Saving"),
  ]

  private static let actions: [String: (String, String, String?)] = [
    "hosts_list": ("list", "hosts", nil),
    "projects_list": ("list", "projects", nil),
    "projects_get": ("check", "project", "Get project"),
    "projects_create": ("create", "project", nil),
    "projects_update": ("update", "project", nil),
    "projects_move": ("move", "session", nil),
    "projects_coordinate": ("update", "project coordinator", nil),
    "projects_usage": ("check", "project usage", nil),
    "agents_list": ("list", "agents", nil),
    "agents_get": ("check", "agent", nil),
    "agents_create": ("start", "agent", nil),
    "agents_prompt": ("message", "agent", nil),
    "agents_history": ("read", "agent history", nil),
    "agents_update": ("update", "agent", nil),
    "agents_supervise": ("supervise", "agent", nil),
    "agents_sessions": ("list", "agent sessions", nil),
    "agents_cancel": ("stop", "agent", nil),
    "agents_delete": ("delete", "agent", nil),
    "agents_configure": ("update", "agent configuration", nil),
    "agents_models": ("list", "agent models", nil),
    "agents_submission": ("check", "message delivery", nil),
    "agents_supervisions": ("list", "agent supervisions", nil),
    "agents_unsupervise": ("stop", "agent supervision", nil),
    "agents_wake": ("start", "agent", nil),
    "sessions_list": ("list", "sessions", nil),
    "sessions_get": ("check", "session", nil),
    "sessions_read": ("read", "session", nil),
    "sessions_search": ("search", "sessions", nil),
    "sessions_create": ("create", "session", nil),
    "sessions_delete": ("delete", "session", nil),
    "sessions_append": ("write", "session message", nil),
    "sessions_fork": ("create", "session branch", nil),
    "sessions_merge": ("update", "session branch", "Merge session"),
    "sessions_rebase": ("update", "session branch", "Rebase session"),
    "sessions_redact": ("update", "session redaction", "Redact session"),
    "sessions_share": ("share", "session", nil),
    "sessions_unshare": ("stop", "session sharing", nil),
    "sessions_translate": ("create", "session translation", "Translate session"),
    "elicitation_create": ("ask", "user", nil),
    "apps_tools_search": ("search", "app tools", nil),
    "apps_tools_call": ("run", "app tool", nil),
    "terminals_list": ("list", "terminals", nil),
    "terminals_create": ("open", "terminal", nil),
    "terminals_read": ("read", "terminal", nil),
    "terminals_write": ("write", "terminal input", nil),
    "terminals_close": ("close", "terminal", nil),
    "terminals_resize": ("update", "terminal size", nil),
    "terminals_signal": ("message", "terminal", "Signal terminal"),
    "timers_list": ("list", "timers", nil),
    "timers_create": ("create", "timer", nil),
    "timers_cancel": ("stop", "timer", nil),
    "files_list": ("list", "files", nil),
    "files_delete": ("delete", "file", nil),
    "files_upload_prepare": ("create", "file upload", nil),
    "app_assets_list": ("list", "files", nil),
    "app_assets_get": ("check", "file", "Get file"),
    "app_assets_read": ("read", "file", nil),
    "app_assets_save": ("save", "file", nil),
    "computer_list_apps": ("list", "apps", nil),
    "computer_list_windows": ("list", "windows", nil),
    "computer_get_window_state": ("check", "window", nil),
    "computer_capabilities": ("check", "computer capabilities", nil),
    "computer_screenshot": ("create", "screenshot", "Take screenshot"),
    "computer_act": ("run", "computer action", nil),
    "computer_run_steps": ("run", "computer steps", nil),
    "computer_request_input": ("ask", "for computer input", nil),
    "bash": ("run", "command", nil),
    "exec_command": ("run", "command", nil),
    "shell_command": ("run", "command", nil),
    "read": ("read", "file", nil),
    "edit": ("update", "file", "Edit file"),
    "write": ("write", "file", nil),
    "codemode": ("run", "code", nil),
    "mcpScript": ("run", "script", nil),
    "exec": ("run", "code", nil),
    "web_search": ("search", "web", nil),
    "source_check": ("check", "sources", nil),
    "fetch_content": ("read", "web content", nil),
    "get_search_content": ("read", "search results", nil),
    "model_fallback_config": ("update", "model fallback settings", nil),
  ]
}

extension ToolActivity {
  /// The tool's input in a line, for its row: the path it works on, or the first line it was given.
  public var preview: String {
    if let subtitle, !subtitle.isEmpty { return subtitle }
    let text = command ?? (input?.kind == .arguments ? nil : input?.text) ?? ""
    return text.components(separatedBy: "\n").lazy.map { $0.trimmingCharacters(in: .whitespaces) }
      .first { !$0.isEmpty && !$0.hasPrefix("//") } ?? ""
  }
}
