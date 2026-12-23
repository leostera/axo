import AxoProtocol
import Foundation

extension SystemEvent {
  static func mcpfs(_ origin: MessageOrigin, text: String) -> Self {
    let topic = nonempty(inline(origin.eventName ?? "")) ?? "event"
    let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let fence = origin.payload == nil && body.contains("```") ? match(#"```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```"#, body) : nil
    let fencedPayload = fence.flatMap { try? JSONDecoder().decode(JSONValue.self, from: Data($0[1].utf8)) }
    let payload = origin.payload ?? fencedPayload
    let nested = payload?["payload"] ?? payload?["event"]?["payload"]
    let objects = [nested, payload?["event"], payload].compactMap { $0 }
    func field(_ key: String) -> String? { objects.lazy.compactMap { nonempty($0[key]?.stringValue) }.first }
    let server = nonempty(origin.server) ?? field("server") ?? field("serverName") ?? (topic == "server.changed" ? field("name") : nil)
    let type = nonempty(origin.field("eventType")) ?? field("eventType") ?? field("type") ?? topic
    let uri = nonempty(origin.field("resourceUri")) ?? field("resourceUri") ?? field("uri")
    let label = nonempty(origin.field("label"))
    let serverTitle = server.map(serverName)
    let mail = isMail(server: server, type: type, topic: topic)
    let summary = payloadSummary(objects, server: server)
    var event = Self(category: mail ? .mail : .mcp, icon: mail ? "envelope" : "bolt",
      title: serverTitle.map { "\($0): \(humanize(type))" } ?? humanize(type),
      detail: summary ?? uri.map { truncate($0, 90) } ?? label.map { truncate($0, 90) } ?? preview(body, 90),
      bodyText: body.hasPrefix("[mcpfs event:") ? "" : body, rawText: text)
    if let payload {
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
      if let data = try? encoder.encode(payload) { event.jsonText = String(decoding: data, as: UTF8.self) }
    }
    event.jsonText = event.jsonText ?? fence?[1]
    if let display = origin.display, !inline(display.title).isEmpty {
      let title = clipped(inline(display.title), 120)
      event.title = title
      if let serverTitle, !titleHasServer(title, serverTitle, server) { event.title = "\(serverTitle): \(title)" }
      event.detail = nonempty(display.detail).map { clipped(inline($0), 80) }
      event.tone = display.tone == "danger" ? .error : Tone(rawValue: display.tone ?? "neutral") ?? .neutral
      event.url = safeHTTPS(display.url)
      if let token = iconToken(display.icon) {
        if let symbol = displaySymbols[token] { event.icon = symbol } else { event.iconEmoji = token }
        if token == "mail" { event.category = .mail }
      }
    } else if mail {
      let from = field("from"), subject = field("subject"), address = field("address")
      if let subject, let sender = from ?? address { event.detail = truncate("\(sender) · \(subject)", 90) }
      else { event.detail = address ?? from ?? subject.map { truncate($0, 90) } ?? uri.map { truncate($0, 90) } }
      let brand = serverTitle ?? "Mail", kind = type.lowercased()
      if kind == "mail.held" || kind.hasSuffix(".held") {
        event.title = "\(brand): Mail waiting for approval"
        event.tone = .warning
        event.detail = event.detail ?? summary
      } else if kind.hasSuffix(".received") {
        let count = objects.lazy.compactMap { $0["count"]?.numberValue }.first
        event.title = count.map { $0 > 1 ? "\(brand): You got \(String(format: "%g", $0)) new emails!" : "\(brand): You got mail!" } ?? "\(brand): You got mail!"
      } else { event.detail = event.detail ?? summary }
    } else {
      let names = [topic.lowercased(), type.lowercased()]
      if names.contains("server.changed") {
        let effect = field("effect")
        event.title = effect?.lowercased() == "synced" ? "mcpfs: Tools synced" : "mcpfs: Servers updated"
        event.icon = "square.grid.2x2"
        event.detail = effect?.lowercased() == "synced" ? serverTitle : nonempty([serverTitle, effect].compactMap { $0 }.joined(separator: " · "))
      } else if names.contains("resource.changed") {
        event.title = "\(serverTitle ?? "mcpfs"): Resource updated"
        event.icon = "square.grid.2x2"
        event.detail = uri.map { truncate($0, 90) } ?? summary ?? label
      } else if names.contains("workspace.changed") {
        event.title = "mcpfs: Workspace updated"
        event.detail = summary ?? uri ?? label
        event.icon = "square.grid.2x2"
      } else if names.contains("elicitation.requested") {
        event.title = "\(serverTitle ?? "mcpfs"): Approval requested"
        event.detail = summary ?? label
        event.icon = "questionmark.circle"
        event.tone = .warning
      } else if names.contains("elicitation.resolved") {
        event.title = "\(serverTitle ?? "mcpfs"): Approval resolved"
        event.detail = summary ?? label
        event.icon = "checkmark"
        event.tone = .success
      }
    }
    event.add("Server", server)
    event.add("Event", type, mono: true)
    if topic != type { event.add("Topic", topic, mono: true) }
    event.add("Label", label)
    event.add("Event ID", origin.field("eventId") ?? field("eventId") ?? field("deliveryId"), mono: true)
    event.add("Cursor", origin.field("cursor"), mono: true)
    event.add("Subscription", origin.field("subscriptionId"), mono: true)
    event.add("URI", uri, mono: true)
    event.add("Timestamp", origin.field("timestamp"), mono: true)
    return event
  }

  static let displaySymbols = ["mail": "envelope", "bell": "bell", "check": "checkmark", "warning": "exclamationmark.triangle",
    "clock": "clock", "bolt": "bolt", "doc": "doc", "folder": "folder", "message": "bubble.left"]

  static func iconToken(_ raw: String?) -> String? {
    guard let raw = nonempty(raw) else { return nil }
    let value = inline(raw)
    if displaySymbols[value.lowercased()] != nil { return value.lowercased() }
    guard value.utf16.count <= 8, match(#"[\sA-Za-z0-9<>\"'`\\|=\[\]]"#, value) == nil,
      match(#"\p{Extended_Pictographic}"#, value) != nil else { return nil }
    return value
  }

  static func clipped(_ text: String, _ limit: Int) -> String {
    var result = ""
    for character in text {
      if result.utf16.count + String(character).utf16.count > limit { break }
      result.append(character)
    }
    return result.trimmingCharacters(in: .whitespaces)
  }

  static func titleHasServer(_ title: String, _ display: String, _ raw: String?) -> Bool {
    [display, raw].compactMap { $0 }.contains { prefix in
      let a = title.lowercased(), b = prefix.lowercased()
      guard a.hasPrefix(b) else { return false }
      guard let next = a.dropFirst(b.count).first else { return true }
      return ": —–-".contains(next) || next.isWhitespace
    }
  }

  static func isMail(server: String?, type: String, topic: String) -> Bool {
    if ["server.changed", "resource.changed", "workspace.changed"].contains(topic.lowercased()) { return false }
    let s = (server ?? "").lowercased(), t = type.lowercased()
    return s.contains("clankmail") || match(#"(?:^|[^a-z])e?mail(?:$|[^a-z])"#, s) != nil
      || t.hasPrefix("mail.") || t.contains(".mail.") || t.contains("email") || (s.contains("mail") && t.hasPrefix("message."))
  }

  static func serverName(_ raw: String) -> String {
    let known = ["axo": "Axo", "clankmail": "Clankmail", "figma": "Figma", "github": "GitHub", "gitlab": "GitLab", "gmail": "Gmail",
      "linear": "Linear", "mcpfs": "mcpfs", "notion": "Notion", "sentry": "Sentry", "slack": "Slack"]
    if let name = known[raw.lowercased()] { return name }
    if match(#"[a-z][A-Z]"#, raw) != nil { return raw }
    return raw.split(whereSeparator: { $0 == "-" || $0 == "_" }).map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
  }

  static func payloadSummary(_ objects: [JSONValue], server: String?) -> String? {
    for obj in objects {
      func string(_ key: String) -> String? { nonempty(obj[key]?.stringValue) }
      if let address = string("address"), let count = obj["count"]?.numberValue {
        return count > 0 ? "\(address) · \(String(format: "%g", count)) new" : address
      }
      if let from = string("from"), let subject = string("subject") { return truncate("\(from) · \(subject)", 110) }
      if let effect = string("effect") { return truncate(effect, 80) }
      for key in ["subject", "title", "summary", "message"] {
        if let headline = string(key) { return truncate(headline, 110) }
      }
    }
    let skip: Set<String> = ["server", "serverName", "eventType", "type", "deliveryId", "eventId", "id", "timestamp", "cursor", "sub", "subscriptionId"]
    for case .object(let values) in objects {
      let pairs = values.keys.sorted().compactMap { key -> String? in
        guard !skip.contains(key), let value = values[key] else { return nil }
        if key == "name", value.stringValue?.lowercased() == server?.lowercased() { return nil }
        switch value {
        case .string(let text): return nonempty(inline(text)).map { "\(key)=\(truncate($0, 48))" }
        case .number(let n): return "\(key)=\(String(format: "%g", n))"
        case .bool(let flag): return "\(key)=\(flag)"
        default: return nil
        }
      }.prefix(3)
      if !pairs.isEmpty { return truncate(pairs.joined(separator: " · "), 110) }
    }
    return nil
  }
}
