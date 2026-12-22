import Foundation

/// One tool call a Session made, as the account's activity log keeps it.
public struct CallRecord: Decodable, Equatable, Sendable, Identifiable {
  public enum Outcome: String, Decodable, Sendable { case ok, error, unknown }

  public let callId: String
  /// ISO 8601.
  public let at: String
  public let service: String
  public let tool: String
  public let durationMs: Int
  public let outcome: Outcome
  public let error: String?
  public let input: JSONValue

  public var id: String { callId }

  public init(
    callId: String, at: String, service: String, tool: String, durationMs: Int = 0, outcome: Outcome = .ok,
    error: String? = nil, input: JSONValue = .null
  ) {
    self.callId = callId
    self.at = at
    self.service = service
    self.tool = tool
    self.durationMs = durationMs
    self.outcome = outcome
    self.error = error
    self.input = input
  }

  private enum Keys: String, CodingKey { case callId, at, service, tool, durationMs, outcome, error, input }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: Keys.self)
    callId = try c.decode(String.self, forKey: .callId)
    at = try c.decode(String.self, forKey: .at)
    service = try c.decode(String.self, forKey: .service)
    tool = try c.decode(String.self, forKey: .tool)
    durationMs = try c.decodeIfPresent(Int.self, forKey: .durationMs) ?? 0
    outcome = (try? c.decode(Outcome.self, forKey: .outcome)) ?? .unknown
    error = try c.decodeIfPresent(String.self, forKey: .error)
    input = try c.decodeIfPresent(JSONValue.self, forKey: .input) ?? .null
  }

  /// When it was made.
  public var date: Date? {
    (try? Date(at, strategy: .iso8601))
      ?? (try? Date(at, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
  }
}

/// The call log's hash chain, replayed in the cloud: whether anything stored was changed.
public struct CallLogIntegrity: Decodable, Equatable, Sendable {
  public let verified: Bool
  public let events: Int
  public let head: String?
  public let reason: String?

  public init(verified: Bool, events: Int, head: String? = nil, reason: String? = nil) {
    self.verified = verified
    self.events = events
    self.head = head
    self.reason = reason
  }
}
