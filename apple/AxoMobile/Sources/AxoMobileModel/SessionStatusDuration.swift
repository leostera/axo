import AxoProtocol
import Foundation

/// Lifecycle time, not message recency: a new snapshot must not restart a working/idle clock.
public enum SessionStatusDuration {
  public static func since(_ session: RemoteSession) -> Date? {
    switch session.status {
    case .working, .starting, .ready, nil:
      return session.statusChangedAt
        ?? (try? Date(session.updatedAt, strategy: .iso8601))
        ?? (try? Date(session.updatedAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
    default: return nil
    }
  }

  public static func text(since: Date, now: Date) -> String {
    ChatMenu.age(of: since, now: now)
  }

  public static func description(since: Date, now: Date, working: Bool) -> String {
    let label = text(since: since, now: now)
    return "\(working ? "Working" : "Idle") for \(label == "now" ? "<1m" : label)"
  }
}
