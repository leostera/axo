import Foundation

/// A checkpoint is a durable record in the host's transcript. Rendered rows are not addresses.
public struct BranchPoint: Codable, Equatable, Sendable {
  public let cursor: Int64
  public let hash: String

  public init(cursor: Int64, hash: String) {
    self.cursor = cursor
    self.hash = hash
  }
}

public typealias BranchTarget = ProjectSession

public struct BranchEntry: Decodable, Identifiable, Equatable, Sendable {
  public struct Parent: Decodable, Equatable, Sendable {
    public let hostId: UUID
    public let sessionId: SessionID
    public let cursor: Int64
    public var target: BranchTarget { BranchTarget(hostId: hostId, sessionId: sessionId) }
  }

  public struct Saved: Decodable, Equatable, Sendable {
    public let epoch: Int64
    public let cursor: Int64
    public let hash: String
  }

  public let hostId: UUID
  public let sessionId: SessionID
  public let branchId: SessionID
  public let name: String
  public let createdAt: Int64
  public let parent: Parent?
  public let version: String?
  public let keep: Int64?
  public let saved: Saved?
  public var id: BranchTarget { BranchTarget(hostId: hostId, sessionId: sessionId) }
}

public struct BranchSnapshot: Decodable, Equatable, Sendable {
  public let revision: Int64
  public let entries: [BranchEntry]
  public let opened: BranchTarget?
  public let warning: String?
}

public struct BranchSource: Equatable, Sendable {
  public let target: BranchTarget
  public let revision: Int64
  public let epoch: Int64
  public let head: Int64

  public init(target: BranchTarget, revision: Int64, epoch: Int64, head: Int64) {
    self.target = target
    self.revision = revision
    self.epoch = epoch
    self.head = head
  }
}

/// The account checks both the family revision and the original transcript before making a copy.
public enum BranchRequest: Encodable, Sendable {
  public enum Change: Sendable {
    case fork(BranchPoint, name: String, destination: UUID, folder: String?, windows: Bool)
    case edit(BranchPoint, text: String, skill: String?)
    case backtrack(BranchPoint)
    case restore
  }

  case list(BranchTarget)
  case change(BranchSource, requestId: UUID, Change)

  public var target: BranchTarget {
    switch self {
    case .list(let target): target
    case .change(let source, _, _): source.target
    }
  }

  public var hostId: UUID { target.hostId }

  private enum CodingKeys: CodingKey {
    case hostId, sessionId, op, revision, requestId, epoch, head, at, name, destinationHostId, folder, agent, text, skill
  }

  public func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(hostId.uuidString.lowercased(), forKey: .hostId)
    try values.encode(target.sessionId, forKey: .sessionId)
    guard case .change(let source, let requestId, let change) = self else {
      try values.encode("list", forKey: .op)
      return
    }
    try values.encode(source.revision, forKey: .revision)
    try values.encode(requestId.uuidString.lowercased(), forKey: .requestId)
    try values.encode(source.epoch, forKey: .epoch)
    try values.encode(source.head, forKey: .head)
    switch change {
    case .fork(let at, let name, let destination, let folder, let windows):
      try values.encode("fork", forKey: .op)
      try values.encode(at, forKey: .at)
      try values.encode(name, forKey: .name)
      if destination != hostId {
        try values.encode(destination.uuidString.lowercased(), forKey: .destinationHostId)
        try values.encodeIfPresent(folder, forKey: .folder)
      }
      if windows { try values.encode("codex", forKey: .agent) }
    case .edit(let at, let text, let skill):
      try values.encode("edit", forKey: .op)
      try values.encode(at, forKey: .at)
      try values.encode(text, forKey: .text)
      try values.encodeIfPresent(skill, forKey: .skill)
    case .backtrack(let at):
      try values.encode("backtrack", forKey: .op)
      try values.encode(at, forKey: .at)
    case .restore:
      try values.encode("restore", forKey: .op)
    }
  }
}
