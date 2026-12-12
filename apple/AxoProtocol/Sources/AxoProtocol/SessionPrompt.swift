import Foundation

/// The daemon's answer to `axo.session.prompt`.
public struct SessionPromptResult: Decodable, Equatable, Sendable {
  public let accepted: Bool
  /// True when the Session's agent is still starting and the prompt waits for it.
  public let queued: Bool

  public init(accepted: Bool, queued: Bool = false) {
    self.accepted = accepted
    self.queued = queued
  }
}
