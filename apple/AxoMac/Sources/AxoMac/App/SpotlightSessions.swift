import AppKit
import AxoProtocol
import CoreSpotlight
import UniformTypeIdentifiers

/// Puts this Mac's open Sessions, and one "New Axo Session" entry, into Spotlight. Choosing one
/// hands Axo an activity (`open(_:)`): a Session opens in Ghostty, the entry starts a Session in
/// the home folder. Only names and folders are indexed, never transcripts.
@MainActor
final class SpotlightSessions {
  static let shared = SpotlightSessions()
  static let domain = "dev.leostera.axo.sessions"
  /// The app's model, for activities that arrive through the application delegate.
  static weak var sessions: SessionsModel?
  private var indexed: [String: String] = [:]
  private var replacedPreviousLaunch = false

  func update(_ sessions: [TerminalSession]) {
    var items: [String: CSSearchableItem] = [:]
    for session in sessions {
      let attributes = CSSearchableItemAttributeSet(contentType: .item)
      attributes.title = "\(session.emoji.map { "\($0) " } ?? "")\(session.displayName)"
      attributes.contentDescription = "Axo Session in \(session.folder)"
      attributes.keywords = ["axo", "session", session.folderName]
      items["session:\(session.id.rawValue)"] = item("session:\(session.id.rawValue)", attributes)
    }
    let new = CSSearchableItemAttributeSet(contentType: .item)
    new.title = "New Axo Session"
    new.contentDescription = "Start a Session in your home folder"
    new.keywords = ["axo", "new", "session"]
    items["new"] = item("new", new)
    // Only what changed: Spotlight reindexing is not free, and Sessions report status often.
    let signature = items.mapValues { "\($0.attributeSet.title ?? "")|\($0.attributeSet.contentDescription ?? "")" }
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

  private func item(_ id: String, _ attributes: CSSearchableItemAttributeSet) -> CSSearchableItem {
    let item = CSSearchableItem(uniqueIdentifier: id, domainIdentifier: Self.domain, attributeSet: attributes)
    item.expirationDate = .distantFuture
    return item
  }

  /// Handles Spotlight's activity; false when it is not one of these items.
  static func open(_ activity: NSUserActivity) -> Bool {
    guard let sessions, activity.activityType == CSSearchableItemActionType,
      let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String
    else { return false }
    if let raw = id.stripPrefix("session:"), let sessionID = SessionID(rawValue: raw) {
      sessions.openInTerminal(sessionID)
    } else if id == "new" || id.hasPrefix("folder:") {
      // Older indexes still hold per-folder entries; every new Session starts at home now.
      sessions.startSession(named: nil)
    }
    return true
  }
}

extension String {
  fileprivate func stripPrefix(_ prefix: String) -> String? {
    hasPrefix(prefix) ? String(dropFirst(prefix.count)) : nil
  }
}
