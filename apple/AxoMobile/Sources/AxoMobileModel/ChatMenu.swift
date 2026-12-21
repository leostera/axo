import AxoProtocol
import Foundation

/// A chat in the menu, with the Mac it is on.
public struct ChatMenuEntry: Equatable, Sendable {
  public let host: RemoteHost
  public let session: RemoteSession

  public init(host: RemoteHost, session: RemoteSession) {
    // A row carries host metadata, never the full directory. Synthesized equality must be
    // O(row size), not O(sessions on host) for every row SwiftUI diffs.
    self.host = RemoteHost(hostId: host.hostId, hostGeneration: host.hostGeneration, label: host.label,
      hostKind: host.hostKind, model: host.model, status: host.status, stale: host.stale,
      lastSeenAt: host.lastSeenAt, sessions: [])
    self.session = session
  }

  /// A chat's identity in the menu: a session id is only unique on its Mac.
  public struct Key: Hashable, Sendable {
    public let host: UUID
    public let session: SessionID

    public init(host: UUID, session: SessionID) {
      self.host = host
      self.session = session
    }
  }

  public var key: Key { Key(host: host.hostId, session: session.sessionId) }
}

/// Session emoji takes precedence over harness branding on every navigation surface.
public enum SessionNavigationIcon: Equatable, Sendable {
  case emoji(String), agent(CodingAgent), fallback
  public init(_ session: RemoteSession) {
    if let emoji = session.emoji?.trimmingCharacters(in: .whitespacesAndNewlines), !emoji.isEmpty {
      self = .emoji(emoji)
    } else if let agent = session.agent {
      self = .agent(agent)
    } else {
      self = .fallback
    }
  }
}

/// Display text mirrors Web's Unicode-code-point budget, including separator and ellipsis.
public struct SessionDescription: Equatable, Sendable {
  public let fullText: String
  public let text: String

  public init(purpose: String?, statusText: String?) {
    fullText = [purpose, statusText].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }.joined(separator: " · ")
    text = fullText.unicodeScalars.count > 256
      ? String(String.UnicodeScalarView(fullText.unicodeScalars.prefix(255)))
        .trimmingCharacters(in: .whitespacesAndNewlines) + "…"
      : fullText
  }
}

/// Every host's chats, ordered for the sidebar and directory.
public enum ChatMenu {
  /// Web's locale/base/numeric title order, independent of activity even for equal titles.
  public static func compareTitles(_ a: ChatMenuEntry, _ b: ChatMenuEntry) -> Bool {
    let left = a.session.displayName.drop(while: { $0.isWhitespace })
    let right = b.session.displayName.drop(while: { $0.isWhitespace })
    let result = String(left).compare(String(right),
      options: [.caseInsensitive, .diacriticInsensitive, .numeric], locale: .current)
    if result != .orderedSame { return result == .orderedAscending }
    if a.host.hostId != b.host.hostId { return a.host.hostId.uuidString < b.host.hostId.uuidString }
    return a.session.sessionId.rawValue < b.session.sessionId.rawValue
  }

  public static func workingFirst(_ entries: [ChatMenuEntry],
    activity: (ChatMenuEntry) -> MobileSessionActivity = { MobileSessionActivity(entry: $0, pending: false, running: false) }
  ) -> [ChatMenuEntry] {
    var working: [ChatMenuEntry] = [], history: [ChatMenuEntry] = []
    for entry in entries {
      if activity(entry).working { working.append(entry) } else { history.append(entry) }
    }
    return working.sorted(by: compareTitles) + history
  }

  /// Last active first; among chats as recent, the newer one first. Stable as activity is equal.
  public static func isMoreRecent(_ a: ChatMenuEntry, than b: ChatMenuEntry) -> Bool {
    let (left, right) = (activity(a.session), activity(b.session))
    if left != right { return left > right }
    if a.session.createdAt != b.session.createdAt {
      return (a.session.createdAt ?? 0) > (b.session.createdAt ?? 0)
    }
    if a.session.sessionId != b.session.sessionId {
      return a.session.sessionId.rawValue > b.session.sessionId.rawValue
    }
    return a.host.hostId.uuidString < b.host.hostId.uuidString
  }

  /// When a chat was last active: its latest completed message, or its creation for a chat with
  /// none yet, as the Mac's recent list orders them. Activity is a finished message, not
  /// streaming, so chats move when a turn produces something rather than on every token. A Mac
  /// too old to report either leaves the snapshot's time, which says when it was sent.
  public static func activity(_ session: RemoteSession) -> Date {
    let seconds = max(session.lastMessageAt ?? 0, session.createdAt ?? 0)
    if seconds > 0 { return Date(timeIntervalSince1970: TimeInterval(seconds)) }
    return (try? Date(session.updatedAt, strategy: .iso8601))
      ?? (try? Date(session.updatedAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
      ?? .distantPast
  }

  /// Every chat on every Mac, the most recently active first: the menu's recent list. Bare
  /// terminals have no chat in them and are not listed.
  public static func recent(hosts: [RemoteHost], sessionsOf: (RemoteHost) -> [RemoteSession]) -> [ChatMenuEntry] {
    // Parse legacy ISO timestamps once per ingestion, never inside a sort comparator.
    hosts.flatMap { host in
      sessionsOf(host).filter { $0.hasAgent != false }.map { ChatMenuEntry(host: host, session: $0) }
    }.map { (entry: $0, order: SessionDirectory.Order($0)) }
      .sorted { $0.order < $1.order }.map(\.entry)
  }

  /// `live` in the order `held` remembers, so rows don't move while the person is looking at the
  /// list. Chats gone drop out; chats new since go first, in `live` order.
  public static func holding(_ held: [ChatMenuEntry.Key]?, live: [ChatMenuEntry]) -> [ChatMenuEntry] {
    guard let held else { return live }
    let byKey = Dictionary(live.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
    let heldKeys = Set(held)
    return live.filter { !heldKeys.contains($0.key) } + held.compactMap { byKey[$0] }
  }

  /// A short age for a row, as the Mac's sidebar shows: "now", "5m", "3h", "2d", "4w".
  public static func age(of date: Date, now: Date) -> String {
    let elapsed = max(0, Int(now.timeIntervalSince(date)))
    switch elapsed {
    case ..<60: return "now"
    case ..<3_600: return "\(elapsed / 60)m"
    case ..<86_400: return "\(elapsed / 3_600)h"
    case ..<604_800: return "\(elapsed / 86_400)d"
    default: return "\(elapsed / 604_800)w"
    }
  }
}
