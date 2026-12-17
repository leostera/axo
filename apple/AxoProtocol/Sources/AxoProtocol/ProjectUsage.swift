import Foundation

public struct ProjectUsageRequest: Encodable, Sendable {
  public static let batchSize = 8
  public let id: UUID
  public let revision: Int
  public let sessions: [ProjectSession]

  public init?(id: UUID, revision: Int, sessions: [ProjectSession]) {
    guard revision >= 0, (1...Self.batchSize).contains(sessions.count),
      Set(sessions).count == sessions.count else { return nil }
    self.id = id
    self.revision = revision
    self.sessions = sessions
  }

  private enum CodingKeys: CodingKey { case id, revision, sessions }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id.uuidString.lowercased(), forKey: .id)
    try c.encode(revision, forKey: .revision)
    try c.encode(sessions, forKey: .sessions)
  }
}

public struct ProjectUsageResult: Decodable, Sendable {
  public let revision: Int
  public let rows: [ProjectUsageRow]
}

public struct ProjectUsageRow: Decodable, Sendable {
  public let session: ProjectSession
  public let inherited: Int
  public let usage: SessionUsage?

  private enum Key: CodingKey { case inherited, usage }

  public init(from decoder: Decoder) throws {
    session = try ProjectSession(from: decoder)
    let c = try decoder.container(keyedBy: Key.self)
    inherited = try c.decode(Int.self, forKey: .inherited)
    usage = try c.decode(SessionUsage?.self, forKey: .usage)
  }
}

/// Cumulative for one synced log, already excluding history shared with another project member.
public struct SessionUsage: Decodable, Sendable {
  public let head: Int
  public let through: Int
  public let messages: Int
  public let toolCalls: Int
  public let assistantMessages: Int
  public let meteredMessages: Int
  public let pricedMessages: Int
  public let input: Int
  public let output: Int
  public let cacheRead: Int
  public let cacheWrite: Int
  public let totalTokens: Int
  public let costUSD: Double

  public var complete: Bool { through >= head }
}
