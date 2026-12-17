import AxoProtocol
import Foundation

/// Axo owns follow-ups until the host can take them. Commands refer to the revision displayed
/// to the person, so an action from an old list cannot change the next one.
public struct AccountQueueRequest: Encodable, Sendable {
  public enum Action: Sendable, Equatable {
    case enqueue(text: String, skill: String?, attachments: [Attachment])
    case edit, save(String), cancel, delete, steer, retry
    case move(beforeId: String?)
  }

  public let hostId: UUID
  public let sessionId: SessionID
  private let mutation: (id: String, revision: Int, action: Action)?

  public init(hostId: UUID, sessionId: SessionID) {
    self.hostId = hostId
    self.sessionId = sessionId
    self.mutation = nil
  }

  public init(hostId: UUID, sessionId: SessionID, id: String, revision: Int, action: Action) {
    self.hostId = hostId
    self.sessionId = sessionId
    self.mutation = (id, revision, action)
  }

  private enum Keys: CodingKey {
    case hostId, sessionId, op, id, revision, text, skill, attachments, beforeId
  }

  public func encode(to encoder: Encoder) throws {
    var data = encoder.container(keyedBy: Keys.self)
    try data.encode(hostId.uuidString.lowercased(), forKey: .hostId)
    try data.encode(sessionId, forKey: .sessionId)
    guard let mutation else {
      try data.encode("list", forKey: .op)
      return
    }
    try data.encode(mutation.id, forKey: .id)
    try data.encode(mutation.revision, forKey: .revision)
    switch mutation.action {
    case .enqueue(let text, let skill, let attachments):
      try data.encode("enqueue", forKey: .op)
      try data.encode(text, forKey: .text)
      try data.encodeIfPresent(skill, forKey: .skill)
      try data.encode(attachments, forKey: .attachments)
    case .move(let beforeId):
      try data.encode("move", forKey: .op)
      // Moving to the end requires JSON null, not a missing key.
      try data.encode(beforeId, forKey: .beforeId)
    case .save(let text):
      try data.encode("save", forKey: .op)
      try data.encode(text, forKey: .text)
    case .edit: try data.encode("edit", forKey: .op)
    case .cancel: try data.encode("cancel", forKey: .op)
    case .delete: try data.encode("delete", forKey: .op)
    case .steer: try data.encode("steer", forKey: .op)
    case .retry: try data.encode("retry", forKey: .op)
    }
  }
}

public struct AccountQueueItem: Decodable, Equatable, Sendable, Identifiable {
  public enum State: String, Sendable, Decodable {
    case queued, sending, failed, uncertain
  }

  public let id: String
  public let text: String
  public let attachments: [Attachment]
  public let skill: String?
  public let editing: Bool
  public let state: State
  public let delivery: PromptDelivery

  public var mutable: Bool { !editing && (state == .queued || state == .failed) }
}

public struct AccountQueueSnapshot: Decodable, Sendable, Equatable {
  public let revision: Int
  public let items: [AccountQueueItem]
}

public struct AccountQueueChange: Decodable, Sendable {
  public let hostId: UUID
  public let sessionId: SessionID
  public let revision: Int

  public init(hostId: UUID, sessionId: SessionID, revision: Int) {
    self.hostId = hostId
    self.sessionId = sessionId
    self.revision = revision
  }
}
