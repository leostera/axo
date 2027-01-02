import Foundation

/// Semantic SF Symbols for local, Fleet and namespaced MCP tools. Keep raw names unchanged.
public enum ToolSymbol {
  public static func name(for raw: String) -> String {
    let parts = raw.replacingOccurrences(of: "functions.", with: "").components(separatedBy: "__")
    let name = (parts.last ?? raw).split(separator: ".").last.map(String.init) ?? raw
    if parts.contains(where: { $0.lowercased().contains("clankmail") || $0.lowercased() == "mail" })
      || name.hasPrefix("mail_") || name.hasSuffix("_mail") || name == "mail" {
      return "envelope"
    }
    if name == "agents_create" || name == "start_agent" { return "square.and.pencil" }
    let families = [
      ("projects_", "folder"), ("agents_", "list.bullet.rectangle"), ("sessions_", "list.bullet.rectangle"),
      ("apps_", "square.grid.2x2"), ("hosts_", "desktopcomputer"),
      ("windows_", "laptopcomputer"), ("computer_", "laptopcomputer"), ("screen_", "laptopcomputer"),
      ("elicitation_", "questionmark.bubble"), ("timers_", "clock.arrow.circlepath"), ("schedule_", "clock.arrow.circlepath"),
      ("files_", "doc.text"), ("app_assets_", "doc.text"), ("terminals_", "terminal"),
    ]
    if let family = families.first(where: { name.hasPrefix($0.0) }) { return family.1 }
    if name.hasSuffix("_search") || ["search", "grep", "find", "ls"].contains(name) { return "magnifyingglass" }
    switch name {
    case "read", "write": return "doc.text"
    case "bash", "shell", "shell_command", "exec_command": return "terminal"
    case "codemode", "mcpScript": return "chevron.left.forwardslash.chevron.right"
    case "edit": return "pencil"
    default: return "wrench"
    }
  }
}
