import AxoProtocol
import Foundation

/// The bounded RFD0106 wire contract. Unknown/malformed metadata never hides a human turn.
public struct MessageOrigin: Equatable, Sendable, Decodable {
  public enum Kind: String, Sendable { case mcpfsEvent = "mcpfs_event", agent, supervision, timer }
  public struct Display: Equatable, Sendable {
    public let title: String
    public let detail: String?
    public let tone: String?
    public let icon: String?
    public let url: String?
  }
  public struct Sender: Equatable, Sendable {
    public let id: String?
    public let name: String?
    public let emoji: String?
  }

  public let kind: Kind
  public let display: Display?
  public let sender: Sender?
  public let payload: JSONValue?
  let fields: JSONValue

  public var eventName: String? { field("eventName") }
  public var server: String? { field("server") }
  func field(_ name: String) -> String? { fields[name]?.stringValue }

  public init?(_ value: JSONValue) {
    guard case .object = value, let name = value["kind"]?.stringValue, let kind = Kind(rawValue: name) else { return nil }
    let limits: [String: Int]
    switch kind {
    case .mcpfsEvent:
      limits = ["server": 120, "eventName": 160, "eventType": 160, "eventId": 256, "cursor": 256,
        "label": 160, "resourceUri": 512, "subscriptionId": 128, "timestamp": 64]
      guard let event = value["eventName"]?.stringValue, !event.isEmpty else { return nil }
    case .agent: limits = [:]
    case .supervision:
      limits = ["workerId": 256, "workerName": 120, "workerEmoji": 16, "supervisionId": 128, "reason": 256]
      guard let event = value["event"]?.stringValue, ["completed", "blocked", "failed"].contains(event) else { return nil }
    case .timer: limits = ["timerId": 128, "label": 160]
    }
    guard Self.bounded(value, limits) else { return nil }
    var display: Display?
    if kind == .mcpfsEvent, let raw = value["display"] {
      guard Self.bounded(raw, ["title": 120, "detail": 80, "icon": 32, "url": 512]),
        let title = raw["title"]?.stringValue, !title.isEmpty else { return nil }
      let tone = raw["tone"]?.stringValue
      if raw["tone"] != nil {
        guard let tone, ["neutral", "info", "success", "warning", "danger"].contains(tone) else { return nil }
      }
      display = Display(title: title, detail: raw["detail"]?.stringValue, tone: tone,
        icon: raw["icon"]?.stringValue, url: raw["url"]?.stringValue)
    }
    var sender: Sender?
    if kind == .agent, let raw = value["sender"] {
      guard Self.bounded(raw, ["id": 128, "name": 120, "emoji": 16]) else { return nil }
      sender = Sender(id: raw["id"]?.stringValue, name: raw["name"]?.stringValue, emoji: raw["emoji"]?.stringValue)
    }
    self.kind = kind
    self.display = display
    self.sender = sender
    self.payload = kind == .mcpfsEvent ? value["payload"] : nil
    self.fields = value
  }

  public init(from decoder: any Decoder) throws {
    let raw = try JSONValue(from: decoder)
    guard let parsed = Self(raw) else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid axoOrigin"))
    }
    self = parsed
  }

  private static func bounded(_ value: JSONValue, _ limits: [String: Int]) -> Bool {
    guard case .object = value else { return false }
    return limits.allSatisfy { key, limit in
      guard let raw = value[key] else { return true }
      guard let text = raw.stringValue else { return false }
      return text.utf16.count <= limit
    }
  }
}
