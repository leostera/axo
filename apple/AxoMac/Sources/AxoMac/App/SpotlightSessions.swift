import AppKit
import AxoProtocol
import CoreSpotlight
import UniformTypeIdentifiers

/// Puts this Mac's open Sessions, and a "New Axo Session in …" entry per folder they work in,
/// into Spotlight. Choosing one hands Axo an activity (`open(_:)`): a Session opens in Ghostty,
/// a folder starts a Session there. Only names and folders are indexed, never transcripts.
@MainActor
final class SpotlightSessions {
  static let shared = SpotlightSessions()
  static let domain = "dev.leostera.axo.sessions"
  /// The app's model, for activities that arrive through the application delegate.
  static weak var sessions: SessionsModel?
  private var indexed: [String: String] = [:]

  func update(_ sessions: [TerminalSession]) {
    var items: [String: CSSearchableItem] = [:]
    var folders: Set<String> = []
    for session in sessions {
      let attributes = CSSearchableItemAttributeSet(contentType: .item)
      attributes.title = "\(session.emoji.map { "\($0) " } ?? "")\(session.displayName)"
      attributes.contentDescription = "Axo Session in \(session.folder)"
      attributes.keywords = ["axo", "session", session.folderName]
      items["session:\(session.id.rawValue)"] = item("session:\(session.id.rawValue)", attributes)
      folders.insert(session.folder)
    }
    for folder in folders {
      let attributes = CSSearchableItemAttributeSet(contentType: .folder)
      attributes.title = "New Axo Session in \((folder as NSString).lastPathComponent)"
      attributes.contentDescription = folder
      attributes.keywords = ["axo", "new", "session"]
      items["folder:\(folder)"] = item("folder:\(folder)", attributes)
    }
    // Only what changed: Spotlight reindexing is not free, and Sessions report status often.
    let signature = items.mapValues { "\($0.attributeSet.title ?? "")|\($0.attributeSet.contentDescription ?? "")" }
    guard signature != indexed else { return }
    let removed = Set(indexed.keys).subtracting(signature.keys)
    let changed = items.filter { indexed[$0.key] != signature[$0.key] }.map(\.value)
    indexed = signature
    let index = CSSearchableIndex.default()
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
    } else if let folder = id.stripPrefix("folder:") {
      sessions.startSession(inFolder: URL(fileURLWithPath: folder))
    }
    return true
  }
}

extension String {
  fileprivate func stripPrefix(_ prefix: String) -> String? {
    hasPrefix(prefix) ? String(dropFirst(prefix.count)) : nil
  }
}
