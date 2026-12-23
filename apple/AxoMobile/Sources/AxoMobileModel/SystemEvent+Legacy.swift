import AxoProtocol
import Foundation

extension SystemEvent {
  static func legacy(_ input: String, raw: String) -> Self? {
    var body = input
    let wrapped = take(#"^\[From a local program\](?:[ \t]*\r?\n\s*|[ \t]+|$)"#, from: &body) != nil
    var sender: (name: String?, id: String?, emoji: String?)?
    var bareAgent = false
    if let session = take(#"^\[From Axo Session\s+([^\s\]]+)\s+\"((?:[^\"\\]|\\.)*)\"\](?:[ \t]*\r?\n\s*|[ \t]+|$)"#, from: &body) {
      sender = (replace(session[2], #"\\([\"\\])"#, "$1"), session[1], nil)
    } else if let header = take(#"(?i)^\[From agent:\s*([^\]]+)\](?:[ \t]*\r?\n\s*|[ \t]+|$)"#, from: &body) {
      sender = parseSender(header[1])
    } else { bareAgent = take(#"(?i)^\[From agent\](?:[ \t]*\r?\n\s*|[ \t]+|$)"#, from: &body) != nil }
    var event: Self?
    if body.hasPrefix("[mcpfs event:"), let header = match(#"^\[mcpfs event:\s*([^\]]+)\]"#, body) {
      event = legacyMcpfs(body, header: header[1], raw: raw)
    } else if let header = match(#"^\[Supervision:\s*([a-zA-Z0-9_-]+)\][ \t]*([^\n]*)"#, body) {
      var worker = header[2], fields: [String: JSONValue] = ["kind": .string("supervision"), "event": .string(header[1].lowercased())]
      if let sup = match(#"\s+[—–-]\s+supervision\s+(\S+)\s*$"#, worker) {
        fields["supervisionId"] = .string(clipped(sup[1], 128)); worker = String(worker.dropLast(sup[0].count))
      }
      if let id = match(#"\s*\(([^()]+)\)\s*$"#, worker) {
        fields["workerId"] = .string(clipped(id[1], 256)); worker = String(worker.dropLast(id[0].count))
      }
      fields["workerName"] = .string(clipped(nonempty(worker) ?? fields["workerId"]?.stringValue ?? "Worker", 120))
      if let origin = MessageOrigin(.object(fields)) { event = supervision(origin, text: body) }
      else {
        event = Self(category: .supervision, icon: "eye", title: "\(nonempty(worker) ?? "Worker") \(humanize(header[1]).lowercased())", bodyText: body, rawText: raw)
      }
    } else if let header = match(#"^\[Timer:\s*([^\]]*)\]([\s\S]*)$"#, body) {
      event = timer(label: header[1], body: header[2].trimmingCharacters(in: .whitespacesAndNewlines), raw: raw)
    } else if let sender {
      event = agent(body, raw: raw, name: sender.name, id: sender.id, emoji: sender.emoji)
    } else if wrapped || bareAgent {
      event = legacyAgent(body, raw: raw)
    } else if let header = match(#"^\[From[ \t]+([^\]\n]{2,120})\][ \t]*\r?\n"#, body),
      match(#"(?i)^(?:my|our|your|his|her|their|this|that|these|those|the|a|an|here|there)\b"#, header[1]) == nil {
      let sender = parseSender(header[1])
      event = agent(String(body.dropFirst(header[0].count)), raw: raw, name: sender.name, id: sender.id, emoji: sender.emoji)
    }
    event?.wrappedByLocalProgram = wrapped
    // Wrapper stripping is presentation only; Copy always preserves the original message.
    if var event, event.rawText != raw {
      event = Self(category: event.category, tone: event.tone, icon: event.icon, iconEmoji: event.iconEmoji,
        title: event.title, detail: event.detail, url: event.url, metadata: event.metadata, bodyText: event.bodyText,
        jsonText: event.jsonText, rawText: raw, wrappedByLocalProgram: wrapped)
      return event
    }
    return event
  }

  static func legacyMcpfs(_ body: String, header: String, raw: String) -> Self? {
    let parts = match(#"^(.+?)\s*\(([^()]+)\)\s*$"#, header)
    let topic = parts?[1] ?? header
    var fields: [String: JSONValue] = ["kind": .string("mcpfs_event"), "eventName": .string(clipped(topic, 160))]
    var lines = body.components(separatedBy: .newlines)
    lines.removeFirst()
    var meta: [String: String] = [:]
    if let first = lines.first, match(#"^[A-Za-z][A-Za-z0-9_.-]*="#, first.trimmingCharacters(in: .whitespaces)) != nil {
      for segment in first.split(separator: "|") {
        let pair = segment.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        if pair.count == 2 {
          let key = String(pair[0]).trimmingCharacters(in: .whitespaces)
          let value = String(pair[1]).trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: "%7C", with: "|", options: .caseInsensitive)
            .replacingOccurrences(of: "%25", with: "%", options: .caseInsensitive)
          meta[key] = value
        }
      }
      lines.removeFirst()
    }
    if let server = parts?[2] ?? meta["server"] { fields["server"] = .string(clipped(server, 120)) }
    for (wire, old, limit) in [("eventType", "eventType", 160), ("eventId", "id", 256), ("subscriptionId", "sub", 128),
      ("cursor", "cursor", 256), ("label", "label", 160), ("resourceUri", "uri", 512), ("timestamp", "timestamp", 64)] {
      if let value = meta[old] { fields[wire] = .string(clipped(value, limit)) }
    }
    if let title = nonempty(meta["displayTitle"]) {
      var display: [String: JSONValue] = ["title": .string(clipped(inline(title), 120))]
      for (key, old, limit) in [("detail", "displayDetail", 80), ("icon", "displayIcon", 32), ("url", "displayUrl", 512)] {
        if let value = meta[old] {
          if key == "url" {
            if value.utf16.count <= limit { display[key] = .string(value) }
          } else { display[key] = .string(clipped(inline(value), limit)) }
        }
      }
      let tone = (meta["displayTone"] ?? "neutral").lowercased()
      display["tone"] = .string(["info", "success", "warning", "danger"].contains(tone) ? tone : "neutral")
      fields["display"] = .object(display)
    }
    let rest = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    var prose = rest, json: String?
    if let fence = match(#"```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```"#, rest) {
      json = fence[1].trimmingCharacters(in: .whitespacesAndNewlines)
      if let range = prose.range(of: fence[0]) { prose.replaceSubrange(range, with: "\n\n") }
    } else if rest.hasPrefix("{") || rest.hasPrefix("[") { json = rest; prose = "" }
    if let json, let data = json.data(using: .utf8), let payload = try? JSONDecoder().decode(JSONValue.self, from: data) { fields["payload"] = payload }
    guard let origin = MessageOrigin(.object(fields)) else { return nil }
    var event = mcpfs(origin, text: body)
    event.bodyText = prose.trimmingCharacters(in: .whitespacesAndNewlines)
    event.jsonText = event.jsonText ?? json
    if event.detail == nil, event.category == .mcp, origin.display == nil { event.detail = preview(prose, 90) }
    return event
  }

  static func take(_ pattern: String, from body: inout String) -> [String]? {
    guard let parts = match(pattern, body) else { return nil }
    body = String(body.dropFirst(parts[0].count)).trimmingCharacters(in: .whitespacesAndNewlines)
    return parts
  }

  static func parseSender(_ raw: String) -> (name: String?, id: String?, emoji: String?) {
    var name = inline(raw), id: String?, emoji: String?
    if let pair = match(#"^(.+?)\s*\(([^()]{1,128})\)(?:\s+[—–-]\s+.+)?\s*$"#, name),
      match(#"^[A-Za-z0-9_.:-]+$"#, pair[2]) != nil { name = pair[1]; id = pair[2] }
    if let space = name.firstIndex(of: " ") {
      let first = String(name[..<space])
      if first.utf16.count <= 16, match(#"[A-Za-z0-9]"#, first) == nil, match(#"\p{Extended_Pictographic}"#, first) != nil {
        emoji = first; name = String(name[name.index(after: space)...])
      }
    }
    if id == nil, match(#"^[A-Za-z0-9_.-]+:[A-Za-z0-9_.:-]+$"#, name) != nil { id = name }
    return (nonempty(name), id, emoji)
  }

  static func legacyAgent(_ input: String, raw: String) -> Self {
    var body = input
    if let header = take(#"^\[From\s+([^\]]+)\](?:[ \t]*\r?\n\s*|[ \t]+|$)"#, from: &body), header[1].lowercased() != "a local program" {
      let sender = parseSender(header[1]); return agent(body, raw: raw, name: sender.name, id: sender.id, emoji: sender.emoji)
    }
    body = input
    if let header = match(#"(?i)^(?:From|Sender):[ \t]+([^\n]{2,120}?)(?:\r?\n|$)"#, body) {
      let sender = parseSender(header[1])
      if let name = sender.name ?? sender.id, !".!?".contains(name.last ?? " ") {
        return agent(String(body.dropFirst(header[0].count)), raw: raw, name: sender.name, id: sender.id, emoji: sender.emoji)
      }
    }
    if let intro = match(#"(?i)^(?:(?:Hey|Hi|Hello)\b[^.!?\n,]{0,40}[.!?,]\s+)?([^\n,.!?;:()]{2,56}?)(?:\s*\(([^()]{2,64})\))?\s+here(?=$|[\s,!.—–:-])"#, String(body.prefix(200))) {
      let name = replace(inline(intro[1]), #"(?i)^(?:it'?s|this is)\s+"#, "")
      let words = name.split(whereSeparator: \.isWhitespace)
      let stop: Set<String> = Set("all also anyone back check click come down drop everyone everything find from get give go hello here hey hi how it just keep let look make no not nothing now only out over please put read right run see send show someone something start stay still stop take tell thank thanks that then there these they this those try up use wait we what when where who why yes you".split(separator: " ").map(String.init))
      let first = words.first.map { replace(String($0), #"^[^\p{L}\p{N}]+"#, "").lowercased() } ?? ""
      let proper = words.allSatisfy { word in
        let clean = replace(String(word), #"^[^\p{L}\p{N}]+"#, "")
        return clean.isEmpty || ["mcpfs", "axo", "ci", "ai"].contains(clean.lowercased()) || match(#"^[A-Z]"#, clean) != nil
      }
      if name.count <= 48, (1...5).contains(words.count), !first.isEmpty, !stop.contains(first), !(first == "ask" && words.count == 1), !intro[2].isEmpty || proper {
        let sender = parseSender(name)
        return agent(body, raw: raw, name: sender.name, id: nonempty(intro[2]), emoji: sender.emoji)
      }
    }
    return agent(body, raw: raw)
  }
}
