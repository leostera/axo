import AxoClient
import AxoProtocol
import Foundation
import Observation

extension AccountFeed {
  public func branches(_ request: BranchRequest) async throws -> BranchSnapshot {
    throw AxoClientError.serverRejected(code: -32601, message: "This connection does not support branches.")
  }
}

/// One family has many live tips, each with its own ordered sequence of saved versions.
public struct BranchHistory: Sendable {
  public let target: BranchTarget
  public let snapshot: BranchSnapshot
  public let current: BranchEntry?
  public let tips: [BranchEntry]
  public let versions: [BranchEntry]
  public let origin: BranchEntry?
  private let forks: [Int64: [BranchEntry]]
  private let changes: [Int64: [BranchEntry]]

  init(target: BranchTarget, snapshot: BranchSnapshot) {
    self.target = target
    self.snapshot = snapshot
    let current = snapshot.entries.first { $0.id == target }
    self.current = current
    let tips = snapshot.entries.filter { $0.version == nil }
    self.tips = tips
    let versions = snapshot.entries.reversed().filter { $0.version != nil && $0.branchId == current?.branchId }
    self.versions = versions
    self.origin = snapshot.entries.first { $0.id == current?.parent?.target }
    self.forks = Dictionary(grouping: tips.filter { $0.parent?.target == target }, by: { $0.parent?.cursor ?? 0 })
    self.changes = Dictionary(grouping: versions, by: { $0.keep ?? 0 })
  }

  public func children(at cursor: Int64) -> [BranchEntry] { forks[cursor] ?? [] }
  public func versions(at cursor: Int64) -> [BranchEntry] { changes[cursor] ?? [] }

  public func title(_ entry: BranchEntry) -> String {
    guard let version = entry.version else { return entry.name }
    let number = versions.firstIndex(where: { $0.id == entry.id }).map { " · \(versions.count - $0)" } ?? ""
    return "Before \(version)\(number)"
  }

  public func forkName(_ name: String) -> String {
    let taken = Set(tips.map(\.name))
    var number = 1
    while true {
      let suffix = number == 1 ? " · Fork" : " · Fork \(number)"
      var prefix = String(name.prefix(80))
      while prefix.utf16.count + suffix.utf16.count > 80 { prefix.removeLast() }
      let result = prefix.trimmingCharacters(in: .whitespacesAndNewlines) + suffix
      if !taken.contains(result) { return result }
      number += 1
    }
  }
}

@MainActor @Observable
public final class MobileBranches {
  public struct Replacement: Equatable {
    public let old: SessionID
    public let new: SessionID
  }

  public fileprivate(set) var replacement: Replacement?
  public fileprivate(set) var changing = false
  fileprivate var latest: BranchHistory?
  fileprivate var split: (navigation: Int, target: BranchTarget, cursor: Int64)?

  public init() {}

  public func history(for target: BranchTarget) -> BranchHistory? {
    latest?.target == target ? latest : nil
  }

  fileprivate func accept(_ snapshot: BranchSnapshot, for target: BranchTarget) {
    if let current = history(for: target), current.snapshot.revision >= snapshot.revision { return }
    latest = BranchHistory(target: target, snapshot: snapshot)
  }
}

public extension PhoneWorkbench {
  private var branchTarget: BranchTarget? {
    guard let selection, let id = selection.session else { return nil }
    return BranchTarget(hostId: selection.host, sessionId: id)
  }

  var branchHistory: BranchHistory? {
    guard let target = branchTarget else { return nil }
    return branches.history(for: target)
  }

  func refreshBranches() async {
    guard let target = branchTarget, link == .connected else { return }
    let navigation = navigationRevision
    let credential = agentDiscoveryRevision
    do {
      let snapshot = try await feed.branches(.list(target))
      guard !Task.isCancelled, credential == agentDiscoveryRevision,
        navigation == navigationRevision, branchTarget == target else { return }
      branches.accept(snapshot, for: target)
    } catch {
      // Ordinary conversations stay readable when the server predates branching.
      if case AxoClientError.serverRejected(code: -32601, message: _) = error { return }
      if !Task.isCancelled, navigation == navigationRevision, branchTarget == target, link == .connected {
        current?.report("Could not load branches. Pull down to refresh.")
      }
    }
  }

  /// Capture this before presenting an action. Never recompute the tip from a later reply.
  var branchSource: BranchSource? {
    guard let history = branchHistory, history.current?.version == nil,
      let session = current?.selectedSession, session.hostId == history.target.hostId,
      session.sessionId == history.target.sessionId, session.agent == nil || session.agent == .pi,
      let chat = current?.chat(history.target.sessionId), let epoch = chat.epoch, let transcript = chat.transcript,
      transcript.lastCursor > 0 else { return nil }
    switch chat.history {
    case .loaded, .loadingOlder:
      return BranchSource(target: history.target, revision: history.snapshot.revision, epoch: epoch, head: transcript.lastCursor)
    default: return nil
    }
  }

  func followBranch(_ entry: BranchEntry, at cursor: Int64? = nil) {
    guard entry.version == nil, let host = hosts.hosts.first(where: { $0.hostId == entry.hostId }),
      sessions(of: host).contains(where: { $0.sessionId == entry.sessionId }) else {
      current?.report("This branch is unavailable. Refresh the session and try again.")
      return
    }
    select(host: entry.hostId, session: entry.sessionId)
    branches.split = (cursor ?? entry.parent?.cursor).map { (navigationRevision, entry.id, $0) }
  }

  /// A split link is one-shot and applies only to the selection that followed it.
  var pendingBranchCursor: Int64? {
    guard let split = branches.split, split.navigation == navigationRevision, split.target == branchTarget else { return nil }
    return split.cursor
  }

  /// Read older pages only until the split is present. One record can produce several
  /// visible rows, and the branch links are attached to the last of those rows.
  func resolveBranchSplit() async -> String? {
    guard let cursor = pendingBranchCursor, let session = selection?.session, let current else { return nil }
    let chat = current.chat(session)
    guard case .loaded = chat.history else { return nil }
    let navigation = navigationRevision
    branches.split = nil
    while case .loaded(_, true) = chat.history, let first = chat.transcript?.firstCursor, first > cursor {
      await current.loadOlderHistory(of: session)
      guard !Task.isCancelled, navigation == navigationRevision,
        let older = chat.transcript?.firstCursor, older < first else { return nil }
    }
    return chat.transcript?.messages.last(where: { $0.checkpoint?.cursor == cursor })?.key
  }

  /// All cuts and resends are performed once, atomically, by Axo. The composer stays untouched.
  func changeBranch(_ source: BranchSource, requestID: UUID, change: BranchRequest.Change) async throws {
    let stale = AxoClientError.invalidResponse("The conversation changed. Choose the message again.")
    guard link == .connected, !branches.changing, let history = branchHistory,
      history.snapshot.revision == source.revision else { throw stale }
    let replacing: Bool
    if case .fork = change { replacing = false } else { replacing = true }
    if source.target != history.target {
      guard let version = history.snapshot.entries.first(where: { $0.id == source.target && $0.version != nil }),
        version.saved?.epoch == source.epoch, version.saved?.cursor == source.head else { throw stale }
      switch change {
      case .restore:
        guard history.versions.contains(where: { $0.id == version.id }) else { throw stale }
      case .fork(let at, _, _, _, _):
        guard at.cursor <= source.head else { throw stale }
      case .backtrack, .edit: throw stale
      }
    } else {
      if case .restore = change { throw stale }
      guard let live = branchSource, live.target == source.target, live.epoch == source.epoch,
        replacing ? live.head == source.head : live.head >= source.head else { throw stale }
    }
    let navigation = navigationRevision
    let credential = agentDiscoveryRevision
    branches.changing = true
    defer { branches.changing = false }
    let result: BranchSnapshot
    do {
      result = try await feed.branches(.change(source, requestId: requestID, change))
    } catch {
      if navigationRevision == navigation { await refreshBranches() }
      throw error
    }
    guard credential == agentDiscoveryRevision else { return }
    guard let target = result.opened, let opened = result.entries.first(where: { $0.id == target && $0.version == nil }),
      let host = hosts.hosts.first(where: { $0.hostId == target.hostId }) else {
      throw AxoClientError.invalidResponse(result.warning ?? "Could not open the new session.")
    }
    hosts.registerFork(RemoteSession(
      hostId: target.hostId, sessionId: target.sessionId, name: opened.name, status: .starting, hasAgent: true,
      agent: host.hostKind == "windows" ? .codex : .pi, createdAt: opened.createdAt))
    if current?.reference.hostId == target.hostId, let listed = hosts.hosts.first(where: { $0.hostId == target.hostId }) {
      current?.adopt(listing: listed)
    }
    if replacing {
      let previous = history.target
      transferBranchDraft(
        from: Selection(host: previous.hostId, session: previous.sessionId),
        to: Selection(host: target.hostId, session: target.sessionId))
      branches.replacement = .init(old: previous.sessionId, new: target.sessionId)
    }
    guard navigationRevision == navigation else { return }
    branches.accept(result, for: target)
    select(host: target.hostId, session: target.sessionId)
    if let warning = result.warning { current?.report(warning) }
  }
}

/// A saved version never receives live progress. Verify the saved boundary and discard anything
/// written beyond it, even when the host has continued the old conversation since the cut.
@MainActor @Observable
public final class SavedBranchReader {
  public private(set) var transcript = ChatTranscript()
  public private(set) var loading = false
  public private(set) var failure: String?
  public private(set) var older: Int64?
  public private(set) var source: BranchSource?
  private let entry: BranchEntry
  private let revision: Int64

  public init(_ entry: BranchEntry, revision: Int64) {
    self.entry = entry
    self.revision = revision
  }

  public func load(on phone: PhoneWorkbench) async {
    guard !loading, let saved = entry.saved else { return }
    loading = true
    defer { loading = false }
    let feed = phone.feed
    let id = entry.sessionId
    let stale = AxoClientError.invalidResponse("The saved version has changed. It cannot be restored.")
    do {
      let page: ClientOlderPage
      if let before = older {
        page = try await feed.older(id, before: before, limit: 50)
      } else {
        let first = try await feed.open(id, on: entry.hostId, have: nil, window: 50)
        guard first.epoch == saved.epoch else { throw stale }
        if let cursor = first.records.first?.cursor, cursor > saved.cursor {
          page = try await feed.older(id, before: saved.cursor + 1, limit: 50)
        } else {
          page = ClientOlderPage(epoch: first.epoch, records: first.records, older: first.older)
        }
        guard page.records.first(where: { $0.cursor == saved.cursor })?.hash == saved.hash else { throw stale }
      }
      guard page.epoch == saved.epoch else { throw stale }
      let chunk = await Task.detached(priority: .userInitiated) {
        ChatTranscript(records: page.records.filter { $0.cursor <= saved.cursor })
      }.value
      guard !Task.isCancelled else { return }
      if older == nil { transcript = chunk } else { transcript.prepend(older: chunk) }
      older = page.older
      source = BranchSource(target: entry.id, revision: revision, epoch: saved.epoch, head: saved.cursor)
      failure = nil
    } catch {
      source = nil
      failure = error.localizedDescription
    }
  }

  public func close(on phone: PhoneWorkbench) async {
    await phone.feed.close(entry.sessionId)
  }
}
