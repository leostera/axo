import AxoProtocol
import Foundation

/// Parsed once at transcript ingestion, never while a row streams or lays out.
public struct SystemEvent: Equatable, Sendable {
  public enum Category: String, Sendable { case mail, agent, supervision, timer, mcp }
  public enum Tone: String, Sendable { case neutral, info, success, warning, error }
  public struct Metadata: Equatable, Sendable {
    public let label: String
    public let value: String
    public var mono = false
  }

  public var category: Category
  public var tone: Tone = .neutral
  public var icon: String
  public var iconEmoji: String?
  public var title: String
  public var detail: String?
  public internal(set) var url: URL?
  public var metadata: [Metadata] = []
  public var bodyText: String
  public var jsonText: String?
  public let rawText: String
  public var wrappedByLocalProgram = false

  public static func parse(_ text: String, origin: MessageOrigin? = nil, legacyOrigin: String? = nil) -> Self? {
    if let origin {
      switch origin.kind {
      case .mcpfsEvent: return mcpfs(origin, text: text)
      case .agent:
        guard let sender = origin.sender, nonempty(sender.name) != nil || nonempty(sender.id) != nil else { return legacyAgent(text, raw: text) }
        return agent(text, raw: text, name: sender.name, id: sender.id, emoji: sender.emoji)
      case .supervision: return supervision(origin, text: text)
      case .timer: return timer(label: origin.field("label"), body: text, raw: text, id: origin.field("timerId"))
      }
    }
    // Ordinary human turns take no regex/JSON/presentation work.
    let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if body.hasPrefix("["), let event = legacy(body, raw: text) { return event }
    switch legacyOrigin?.trimmingCharacters(in: .whitespacesAndNewlines) {
    case "mcpfs": return Self(category: .mcp, icon: "bolt", title: "mcpfs: Event", detail: preview(text), metadata: [.init(label: "Source", value: "mcpfs")], bodyText: body, rawText: text)
    case "supervision": return Self(category: .supervision, icon: "eye", title: "Supervision update", detail: preview(text), bodyText: body, rawText: text)
    case "timer": return timer(label: nil, body: text, raw: text)
    case "local_program", "localProgram": return legacyAgent(body, raw: text)
    default: return nil
    }
  }

  static func supervision(_ origin: MessageOrigin, text: String) -> Self {
    let status = origin.field("event") ?? ""
    let base = nonempty(origin.field("workerName")) ?? nonempty(origin.field("workerId")) ?? "Worker"
    let emoji = nonempty(origin.field("workerEmoji"))
    let worker = emoji.map { base.hasPrefix($0) ? base : "\($0) \(base)" } ?? base
    let lines = text.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    let rest = lines.first?.hasPrefix("[Supervision:") == true ? Array(lines.dropFirst()) : lines
    let reason = nonempty(origin.field("reason")) ?? rest.first { !$0.hasPrefix("Use agents_") }
    let detail = reason.map { truncate(replace(replace($0, #"^(?:Final message|Reason|Last output):\s*"#, ""), #"\s*\[elicitation\s+[^\]]+\]\s*$"#, ""), 110) }
    let suffix: String
    let tone: Tone
    let icon: String
    switch status {
    case "completed": (suffix, tone, icon) = ("finished", .success, "checkmark")
    case "blocked": (suffix, tone, icon) = ("needs input", .warning, "exclamationmark.triangle")
    case "failed": (suffix, tone, icon) = ("failed", .error, "xmark")
    default: (suffix, tone, icon) = (humanize(status).lowercased(), .neutral, "eye")
    }
    var event = Self(category: .supervision, tone: tone, icon: icon, title: "\(worker) \(suffix)", detail: detail,
      metadata: [.init(label: "Status", value: status), .init(label: "Worker", value: worker)],
      bodyText: rest.isEmpty ? (origin.field("reason") ?? text) : rest.joined(separator: "\n\n"), rawText: text)
    event.add("Agent ID", origin.field("workerId"), mono: true)
    event.add("Supervision", origin.field("supervisionId"), mono: true)
    return event
  }

  static func timer(label: String?, body: String, raw: String, id: String? = nil) -> Self {
    let label = nonempty(label).map(inline)
    let preview = preview(body)
    var event = Self(category: .timer, icon: "clock", title: (label ?? preview).map { "Timer: \($0)" } ?? "Timer",
      detail: label != nil && preview != label ? preview : nil,
      metadata: [.init(label: "Source", value: "Timer")], bodyText: nonempty(body) ?? label ?? "", rawText: raw)
    event.add("Label", label)
    event.add("Timer ID", id, mono: true)
    return event
  }

  static func agent(_ body: String, raw: String, name: String? = nil, id: String? = nil, emoji: String? = nil) -> Self {
    let name = name.flatMap { nonempty(inline($0)) }, id = id.flatMap { nonempty(inline($0)) }
    let emoji = emoji.flatMap { nonempty(inline($0)) }
    let sender = (name ?? id).map { [emoji, $0].compactMap { $0 }.joined(separator: " ") }
    var event = Self(category: .agent, icon: "arrow.left", title: sender.map { "Message from \($0)" } ?? "Message from another agent",
      detail: preview(body, 90), metadata: [.init(label: sender == nil ? "Source" : "From", value: sender ?? "Agent message")],
      bodyText: body.trimmingCharacters(in: .whitespacesAndNewlines), rawText: raw)
    event.add("Agent ID", id, mono: true)
    return event
  }

  mutating func add(_ label: String, _ value: String?, mono: Bool = false) {
    if let value = Self.nonempty(value) { metadata.append(.init(label: label, value: value, mono: mono)) }
  }

  static func nonempty(_ value: String?) -> String? {
    guard let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
    return text
  }

  static func inline(_ text: String) -> String {
    let spaced = replace(text, #"[\r\n\t\u2028\u2029]+"#, " ")
    return replace(replace(spaced, #"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]"#, ""), #"\s{2,}"#, " ").trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func truncate(_ text: String, _ limit: Int) -> String {
    let value = inline(text)
    return value.utf16.count > limit ? clipped(value, max(1, limit - 1)).trimmingCharacters(in: .whitespaces) + "…" : value
  }

  static func preview(_ text: String, _ limit: Int = 110) -> String? {
    guard let first = text.components(separatedBy: .newlines).first(where: { nonempty($0) != nil }) else { return nil }
    var line = replace(first.trimmingCharacters(in: .whitespaces), #"^(?:#{1,6}|[-*+])\s+"#, "")
    for pattern in [#"\*\*([^*]+)\*\*"#, #"__([^_]+)__"#, #"`([^`]+)`"#] { line = replace(line, pattern, "$1") }
    return truncate(line, limit)
  }

  static func humanize(_ text: String) -> String {
    let words = inline(replace(replace(text, #"[._:/-]+"#, " "), #"([a-z0-9])([A-Z])"#, "$1 $2")).lowercased()
    return words.isEmpty ? "Event" : words.prefix(1).uppercased() + words.dropFirst()
  }

  static func replace(_ text: String, _ pattern: String, _ replacement: String) -> String {
    text.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
  }

  /// Captures include the full match, so the legacy parser can remove exactly the wrapper it recognized.
  static func match(_ pattern: String, _ text: String) -> [String]? {
    guard let regex = try? NSRegularExpression(pattern: pattern),
      let found = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return nil }
    return (0..<found.numberOfRanges).map { index in
      Range(found.range(at: index), in: text).map { String(text[$0]) } ?? ""
    }
  }

  public static func safeHTTPS(_ text: String?) -> URL? {
    guard let raw = nonempty(text), raw.utf16.count <= 512,
      raw.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) && !CharacterSet.whitespacesAndNewlines.contains($0) }),
      let parts = URLComponents(string: raw), parts.scheme?.lowercased() == "https", parts.host?.isEmpty == false,
      parts.user == nil, parts.password == nil, let url = parts.url, url.absoluteString.utf16.count <= 512 else { return nil }
    return url
  }
}
