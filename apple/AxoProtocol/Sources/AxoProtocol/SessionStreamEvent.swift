import Foundation

/// One agent bridge event (`pi.event`) forwarded by axod on a session event stream.
public struct PiSessionEvent: Equatable, Sendable {
  public let sessionID: SessionID
  public let piSessionID: String
  public let streamID: String
  public let sequence: UInt64
  public let name: String
  public let data: JSONValue

  public init(
    sessionID: SessionID,
    piSessionID: String,
    streamID: String,
    sequence: UInt64,
    name: String,
    data: JSONValue
  ) {
    self.sessionID = sessionID
    self.piSessionID = piSessionID
    self.streamID = streamID
    self.sequence = sequence
    self.name = name
    self.data = data
  }
}

/// Events on a per-Session stream (`axo.session.events.stream` with `includeTerminalOutput: true`).
///
/// Separate from `TerminalSessionEvent` so catalog consumers stay exhaustive over catalog events
/// while chat/session consumers receive `pi.event` updates without paying to base64-decode PTY
/// output bytes.
public enum SessionStreamEvent: Decodable, Equatable, Sendable {
  case sessionSnapshot(TerminalSession)
  case sessionRemoved(sessionID: SessionID)
  case shellActivity(sessionID: SessionID, shellID: ShellID, activity: TerminalShellActivity)
  case piEvent(PiSessionEvent)
  /// PTY output notification; payload bytes are intentionally skipped for chat consumers.
  case terminalOutput(sessionID: SessionID, shellID: ShellID, sequence: UInt64)
  /// Earlier events were discarded; the consumer must resubscribe and resynchronize.
  case subscriptionLagged
  /// Event types this consumer does not act on, kept for forward compatibility.
  case ignored(type: String)

  private enum CodingKeys: String, CodingKey {
    case type, session, sessionId, shellId, activity, sequence
    case piSessionId, streamId, name, data
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    switch try container.decode(String.self, forKey: .type) {
    case "session.snapshot":
      self = .sessionSnapshot(try container.decode(TerminalSession.self, forKey: .session))
    case "session.removed":
      self = .sessionRemoved(sessionID: try container.decode(SessionID.self, forKey: .sessionId))
    case "shell.activity":
      self = .shellActivity(
        sessionID: try container.decode(SessionID.self, forKey: .sessionId),
        shellID: try container.decode(ShellID.self, forKey: .shellId),
        activity: try container.decode(TerminalShellActivity.self, forKey: .activity))
    case "pi.event":
      self = .piEvent(
        PiSessionEvent(
          sessionID: try container.decode(SessionID.self, forKey: .sessionId),
          piSessionID: try container.decode(String.self, forKey: .piSessionId),
          streamID: try container.decode(String.self, forKey: .streamId),
          sequence: try container.decode(UInt64.self, forKey: .sequence),
          name: try container.decode(String.self, forKey: .name),
          data: try container.decodeIfPresent(JSONValue.self, forKey: .data) ?? .null))
    case "terminal.output":
      self = .terminalOutput(
        sessionID: try container.decode(SessionID.self, forKey: .sessionId),
        shellID: try container.decode(ShellID.self, forKey: .shellId),
        sequence: try container.decode(UInt64.self, forKey: .sequence))
    case "subscription.lagged":
      self = .subscriptionLagged
    case let type:
      self = .ignored(type: type)
    }
  }
}
