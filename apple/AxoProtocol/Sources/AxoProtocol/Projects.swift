import Foundation

public struct ProjectSession: Codable, Sendable, Hashable {
  public let hostId: UUID
  public let sessionId: SessionID

  public init(hostId: UUID, sessionId: SessionID) {
    self.hostId = hostId
    self.sessionId = sessionId
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(hostId.uuidString.lowercased(), forKey: .hostId)
    try c.encode(sessionId, forKey: .sessionId)
  }
}

public struct AccountProject: Decodable, Identifiable, Equatable, Sendable {
  public enum Icon: String, Codable, CaseIterable, Sendable {
    case folder, orbit, bolt, cube, layers, cloud
  }

  /// Identities only: model labels and supported thinking levels belong to each host's catalog.
  public struct ModelIdentity: Codable, Hashable, Sendable {
    public let provider: String
    public let id: String
    public init(provider: String, id: String) { self.provider = provider; self.id = id }
  }

  public struct ModelDefault: Codable, Equatable, Sendable {
    public var agent: CodingAgent
    public var model: ModelIdentity?
    public var thinkingLevel: ThinkingLevel?

    public init(agent: CodingAgent, model: ModelIdentity? = nil, thinkingLevel: ThinkingLevel? = nil) {
      self.agent = agent
      self.model = agent == .claudeCode ? nil : model
      self.thinkingLevel = self.model == nil ? nil : thinkingLevel
    }
  }

  public let id: UUID
  public var name: String
  public var icon: Icon
  public var symbol: String?
  public var coordinatorModel: ModelDefault?
  public var sessionModel: ModelDefault?
  public var instructions: String
  public var pinned: Bool
  public var archived: Bool
  public var sessions: [ProjectSession]
  public var coordinator: ProjectSession?

  public init(id: UUID = UUID(), name: String = "", icon: Icon = .folder, instructions: String = "",
    pinned: Bool = true, archived: Bool = false, sessions: [ProjectSession] = [], symbol: String? = nil,
    coordinatorModel: ModelDefault? = nil, sessionModel: ModelDefault? = nil) {
    self.id = id
    self.name = name
    self.icon = icon
    self.symbol = symbol
    self.coordinatorModel = coordinatorModel
    self.sessionModel = sessionModel
    self.instructions = instructions
    self.pinned = pinned
    self.archived = archived
    self.sessions = sessions
  }
}

public struct ProjectSnapshot: Decodable, Sendable {
  public let revision: Int
  public let projects: [AccountProject]
  public init(revision: Int, projects: [AccountProject]) {
    self.revision = revision
    self.projects = projects
  }
}

public enum ProjectRequest: Encodable, Sendable {
  case list
  case coordinate(ProjectSession, in: UUID, revision: Int)
  case promote(ProjectSession, in: UUID, revision: Int)
  case create(AccountProject, revision: Int)
  case update(AccountProject, revision: Int)
  case move([ProjectSession], to: UUID?, revision: Int)

  private enum Key: CodingKey { case op, id, revision, name, icon, symbol, instructions, pinned, archived, sessions, coordinatorModel, sessionModel }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: Key.self)
    switch self {
    case .list:
      try c.encode("list", forKey: .op)
    case .create(let project, let revision), .update(let project, let revision):
      if case .create = self {
        try c.encode("create", forKey: .op)
        try c.encode(project.sessions, forKey: .sessions)
        try c.encodeIfPresent(project.symbol, forKey: .symbol)
        try c.encodeIfPresent(project.coordinatorModel, forKey: .coordinatorModel)
        try c.encodeIfPresent(project.sessionModel, forKey: .sessionModel)
      } else {
        try c.encode("update", forKey: .op)
        try c.encode(project.archived, forKey: .archived)
        // Null explicitly clears an inherited default or extended icon on update.
        try c.encode(project.symbol, forKey: .symbol)
        try c.encode(project.coordinatorModel, forKey: .coordinatorModel)
        try c.encode(project.sessionModel, forKey: .sessionModel)
      }
      try c.encode(revision, forKey: .revision)
      try c.encode(project.id.uuidString.lowercased(), forKey: .id)
      try c.encode(project.name, forKey: .name)
      try c.encode(project.icon, forKey: .icon)
      try c.encode(project.instructions, forKey: .instructions)
      try c.encode(project.pinned, forKey: .pinned)
    case .coordinate(let session, let id, let revision), .promote(let session, let id, let revision):
      if case .promote = self {
        try c.encode("promote", forKey: .op)
      } else {
        try c.encode("coordinate", forKey: .op)
      }
      try c.encode(revision, forKey: .revision)
      try c.encode(id.uuidString.lowercased(), forKey: .id)
      try c.encode([session], forKey: .sessions)
    case .move(let sessions, let id, let revision):
      try c.encode("move", forKey: .op)
      try c.encode(revision, forKey: .revision)
      try c.encode(id?.uuidString.lowercased(), forKey: .id)
      try c.encode(sessions, forKey: .sessions)
    }
  }
}
