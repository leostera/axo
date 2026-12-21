import Foundation

/// The account-owned assistant binding. A former Mac assistant remains an ordinary session.
public struct AssistantSession: Codable, Equatable, Sendable {
  public let hostId: UUID
  public let sessionId: SessionID

  public init(hostId: UUID, sessionId: SessionID) {
    self.hostId = hostId
    self.sessionId = sessionId
  }

  private enum CodingKeys: String, CodingKey { case hostId, sessionId }
  public func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(hostId.uuidString.lowercased(), forKey: .hostId)
    try values.encode(sessionId, forKey: .sessionId)
  }
}

public struct AssistantSnapshot: Decodable, Equatable, Sendable {
  public let session: AssistantSession?
  public let claimed: Bool

  public init(session: AssistantSession?, claimed: Bool = false) {
    self.session = session
    self.claimed = claimed
  }
}

public enum AssistantRequest: Encodable, Sendable {
  case get
  case claim(UUID)
  case bind(UUID, AssistantSession)
  case release(UUID)

  private enum CodingKeys: String, CodingKey { case op, token, hostId, sessionId }
  public func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case .get: try values.encode("get", forKey: .op)
    case .claim(let token), .release(let token):
      try values.encode(self.isClaim ? "claim" : "release", forKey: .op)
      try values.encode(token.uuidString.lowercased(), forKey: .token)
    case .bind(let token, let session):
      try values.encode("bind", forKey: .op)
      try values.encode(token.uuidString.lowercased(), forKey: .token)
      try values.encode(session.hostId.uuidString.lowercased(), forKey: .hostId)
      try values.encode(session.sessionId, forKey: .sessionId)
    }
  }

  private var isClaim: Bool { if case .claim = self { true } else { false } }
}
