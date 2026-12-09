import AxoProtocol

/// The open Sessions as Axod last described them. A pure value: `SessionsModel` holds one.
///
/// Invariant: `sessions` is in creation order (oldest first, ties by ID, as Axod lists them) with
/// no duplicate IDs, whatever order Axod or a command result delivers them in. Session IDs are
/// UUIDs and carry no order of their own.
struct SessionCatalog: Equatable {
  private(set) var sessions: [TerminalSession]

  init(_ sessions: [TerminalSession] = []) {
    // The last record for an ID wins, as it would if they arrived one at a time.
    let byID = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    self.sessions = byID.values.sorted(by: Self.isCreatedBefore)
  }

  var isEmpty: Bool { sessions.isEmpty }

  func session(for sessionID: SessionID) -> TerminalSession? {
    index(of: sessionID).map { sessions[$0] }
  }

  /// Inserts `session`, or replaces the record with its ID.
  mutating func upsert(_ session: TerminalSession) {
    if let index = index(of: session.id) {
      guard sessions[index].createdAt != session.createdAt else {
        sessions[index] = session
        return
      }
      sessions.remove(at: index)
    }
    let position = sessions.firstIndex { Self.isCreatedBefore(session, $0) } ?? sessions.endIndex
    sessions.insert(session, at: position)
  }

  func upserting(_ session: TerminalSession) -> SessionCatalog {
    var copy = self
    copy.upsert(session)
    return copy
  }

  mutating func remove(_ sessionIDs: Set<SessionID>) {
    sessions.removeAll { sessionIDs.contains($0.id) }
  }

  func removing(_ sessionIDs: Set<SessionID>) -> SessionCatalog {
    var copy = self
    copy.remove(sessionIDs)
    return copy
  }

  private func index(of sessionID: SessionID) -> Int? {
    sessions.firstIndex { $0.id == sessionID }
  }

  private static func isCreatedBefore(_ left: TerminalSession, _ right: TerminalSession) -> Bool {
    let (leftCreated, rightCreated) = (left.createdAt ?? 0, right.createdAt ?? 0)
    return leftCreated != rightCreated
      ? leftCreated < rightCreated : left.id.rawValue < right.id.rawValue
  }
}
