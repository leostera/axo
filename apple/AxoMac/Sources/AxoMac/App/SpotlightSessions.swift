import AppKit
import AxoProtocol
@preconcurrency import CoreSpotlight
import UniformTypeIdentifiers

/// Puts this Mac's open Sessions, and one "New Axo Session" entry, into Spotlight. Choosing one
/// hands Axo an activity (`open(_:)`): a Session opens in Ghostty, the entry starts a Session in
/// the home folder. Only names and folders are indexed, never transcripts.
@MainActor
final class SpotlightSessions {
  static let shared = SpotlightSessions()
  nonisolated static let domain = "dev.leostera.axo.sessions"
  nonisolated static let openSessionActivityType = "dev.leostera.axo.open-session"
  /// The app's model, for activities that arrive through the application delegate.
  static weak var sessions: SessionsModel?
  private var indexed: [String: String] = [:]
  private var replacedPreviousLaunch = false
  /// Retained so macOS Spotlight ingests the latest engagement donation before deallocation.
  private var currentActivity: NSUserActivity?

  func update(_ sessions: [TerminalSession]) {
    var items: [String: CSSearchableItem] = [:]
    for session in sessions {
      let searchable = Self.makeItem(for: session)
      items[searchable.uniqueIdentifier] = searchable
    }
    let newItem = Self.makeNewSessionItem()
    items[newItem.uniqueIdentifier] = newItem
    // Only what changed: Spotlight reindexing is not free, and Sessions report status often.
    let signature = items.mapValues(Self.signature(for:))
    guard signature != indexed else { return }
    let removed = Set(indexed.keys).subtracting(signature.keys)
    let changed = items.filter { indexed[$0.key] != signature[$0.key] }.map(\.value)
    indexed = signature
    let index = CSSearchableIndex.default()
    guard replacedPreviousLaunch else {
      // A previous launch's entries (closed Sessions, older per-folder items) are unknown here:
      // replace the whole domain once, then only what changed.
      replacedPreviousLaunch = true
      let all = Array(items.values)
      index.deleteSearchableItems(withDomainIdentifiers: [Self.domain]) { _ in
        index.indexSearchableItems(all)
      }
      return
    }
    if !removed.isEmpty { index.deleteSearchableItems(withIdentifiers: Array(removed)) }
    if !changed.isEmpty { index.indexSearchableItems(changed) }
  }

  /// Donates an `NSUserActivity` linked to the Session's Spotlight item whenever the person opens
  /// it, teaching Spotlight's on-device ranker that Axo Sessions are actively used.
  func recordOpened(_ session: TerminalSession, now: Date = Date()) {
    let activity = Self.makeOpenActivity(for: session, now: now)
    currentActivity?.invalidate()
    currentActivity = activity
    activity.becomeCurrent()
  }

  /// Builds the CoreSpotlight item for an open Session with title-level `axo <name>` aliases,
  /// user-ownership flags, recency dates, and a relative ranking hint so Spotlight ranks Axo
  /// matches above generic web/browser results.
  nonisolated static func makeItem(for session: TerminalSession) -> CSSearchableItem {
    let attributes = Self.attributeSet(for: session)
    return Self.item(Self.sessionIdentifier(session.id), attributes)
  }

  nonisolated static func makeNewSessionItem() -> CSSearchableItem {
    let attributes = CSSearchableItemAttributeSet(contentType: .item)
    attributes.title = "New Axo Session"
    attributes.displayName = attributes.title
    attributes.alternateNames = ["axo new", "axo new session", "new session"]
    attributes.contentDescription = "Start a Session in your home folder"
    attributes.keywords = ["axo", "new", "session"]
    attributes.userCreated = true
    attributes.userOwned = true
    attributes.userCurated = true
    attributes.rankingHint = 80
    return Self.item("new", attributes)
  }

  nonisolated static func makeOpenActivity(
    for session: TerminalSession, now: Date = Date()
  ) -> NSUserActivity {
    let activity = NSUserActivity(activityType: Self.openSessionActivityType)
    let attributes = Self.attributeSet(for: session, lastUsedOverride: now)
    attributes.relatedUniqueIdentifier = Self.sessionIdentifier(session.id)
    activity.title = attributes.title
    activity.persistentIdentifier = Self.sessionIdentifier(session.id)
    activity.userInfo = ["sessionID": session.id.rawValue]
    activity.requiredUserInfoKeys = ["sessionID"]
    activity.keywords = Set(attributes.keywords ?? [])
    activity.isEligibleForSearch = true
    activity.contentAttributeSet = attributes
    return activity
  }

  nonisolated static func sessionIdentifier(_ id: SessionID) -> String {
    "session:\(id.rawValue)"
  }

  nonisolated static func sessionID(from activity: NSUserActivity) -> SessionID? {
    if activity.activityType == CSSearchableItemActionType,
      let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String,
      let raw = id.stripPrefix("session:")
    {
      return SessionID(rawValue: raw)
    }
    if activity.activityType == Self.openSessionActivityType,
      let raw = activity.userInfo?["sessionID"] as? String
    {
      return SessionID(rawValue: raw)
    }
    return nil
  }

  nonisolated static func isNewSessionActivity(_ activity: NSUserActivity) -> Bool {
    guard activity.activityType == CSSearchableItemActionType,
      let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String
    else { return false }
    // Older indexes still hold per-folder entries; every new Session starts at home now.
    return id == "new" || id.hasPrefix("folder:")
  }

  /// Handles Spotlight's activity; false when it is not one of these items.
  static func open(_ activity: NSUserActivity) -> Bool {
    guard let sessions else { return false }
    if let sessionID = Self.sessionID(from: activity) {
      sessions.openInTerminal(sessionID)
      return true
    }
    if Self.isNewSessionActivity(activity) {
      sessions.startSession(named: nil)
      return true
    }
    return false
  }

  private nonisolated static func attributeSet(
    for session: TerminalSession, lastUsedOverride: Date? = nil
  ) -> CSSearchableItemAttributeSet {
    let attributes = CSSearchableItemAttributeSet(contentType: .item)
    let title = "\(session.emoji.map { "\($0) " } ?? "")\(session.displayName)"
    attributes.title = title
    attributes.displayName = title
    attributes.alternateNames = Self.alternateNames(for: session)
    attributes.contentDescription = "Axo Session in \(session.folder)"
    attributes.keywords = Self.deduplicated(["axo", "session", session.folderName, session.displayName])
    attributes.userCreated = true
    attributes.userOwned = true
    attributes.userCurated = true
    attributes.rankingHint = NSNumber(value: Self.rankingHint(for: session))
    let activityDate = lastUsedOverride ?? Self.activityDate(for: session)
    attributes.lastUsedDate = activityDate
    attributes.contentModificationDate = Self.activityDate(for: session) ?? activityDate
    return attributes
  }

  private nonisolated static func alternateNames(for session: TerminalSession) -> [String] {
    var candidates: [String] = [
      "axo \(session.displayName)",
      session.displayName,
    ]
    if !session.folderName.isEmpty {
      candidates.append("axo \(session.folderName)")
      candidates.append(session.folderName)
    }
    if session.folderName == "main" || session.folderName == "master" {
      let repoName = URL(fileURLWithPath: session.folder).deletingLastPathComponent().lastPathComponent
      if !repoName.isEmpty && repoName != "/" && repoName != "Users" && repoName != "home" {
        candidates.append("axo \(repoName)")
        candidates.append(repoName)
      }
    }
    return Self.deduplicated(candidates)
  }

  private nonisolated static func rankingHint(for session: TerminalSession) -> Int {
    switch session.status {
    case .needsAttention, .working:
      return 100
    case .ready, .starting:
      return session.lastMessageAt != nil ? 95 : 90
    case .unavailable, .none:
      return 90
    }
  }

  private nonisolated static func activityDate(for session: TerminalSession) -> Date? {
    guard let timestamp = session.lastMessageAt ?? session.createdAt, timestamp > 0 else {
      return nil
    }
    return Date(timeIntervalSince1970: TimeInterval(timestamp))
  }

  private nonisolated static func deduplicated(_ values: [String]) -> [String] {
    var seen: Set<String> = []
    var out: [String] = []
    for value in values {
      let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { continue }
      if seen.insert(trimmed.lowercased()).inserted {
        out.append(trimmed)
      }
    }
    return out
  }

  private nonisolated static func item(
    _ id: String, _ attributes: CSSearchableItemAttributeSet
  ) -> CSSearchableItem {
    let item = CSSearchableItem(uniqueIdentifier: id, domainIdentifier: Self.domain, attributeSet: attributes)
    item.expirationDate = .distantFuture
    return item
  }

  private nonisolated static func signature(for item: CSSearchableItem) -> String {
    let attrs = item.attributeSet
    let aliases = (attrs.alternateNames ?? []).joined(separator: ",")
    let hint = attrs.rankingHint?.intValue ?? 0
    let used = Int(attrs.lastUsedDate?.timeIntervalSince1970 ?? 0)
    return "\(attrs.title ?? "")|\(attrs.contentDescription ?? "")|\(aliases)|\(hint)|\(used)"
  }
}

extension String {
  fileprivate func stripPrefix(_ prefix: String) -> String? {
    hasPrefix(prefix) ? String(dropFirst(prefix.count)) : nil
  }
}
