import AxoProtocol
import Foundation

/// Lifecycle time, not message recency: a new snapshot must not restart a working/idle clock.
public enum SessionStatusDuration {
  public static func since(_ session: RemoteSession) -> Date? {
    switch session.status {
    case .working, .ready, nil:
      return session.statusChangedAt
        ?? (try? Date(session.updatedAt, strategy: .iso8601))
        ?? (try? Date(session.updatedAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
    default: return nil
    }
  }

  public static func text(since: Date, now: Date) -> String {
    let seconds = max(0, Int(now.timeIntervalSince(since)))
    if seconds < 60 { return "\(seconds)s" }
    if seconds < 3_600 { return "\(seconds / 60)m \(seconds % 60)s" }
    if seconds < 86_400 { return "\(seconds / 3_600)h \((seconds % 3_600) / 60)m" }
    return "\(seconds / 86_400)d \((seconds % 86_400) / 3_600)h"
  }
}
