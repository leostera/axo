import AxoClient
import AxoProtocol
import Foundation
import Observation

/// Matches Web's width breakpoint and adjustable rail bounds.
public enum ProjectWorkspaceLayout {
  public static let defaultFraction = 0.43
  public static func fraction(_ value: Double) -> Double { min(0.60, max(0.32, value)) }
  public static func canSplit(width: Double) -> Bool { width >= 766 }
}

/// Web's extended project symbols, kept separate from its six legacy wire icons.
public enum ProjectPresentation {
  public static let symbols = [
    "terminal", "code", "branch", "database", "cpu", "network", "globe", "plug",
    "wrench", "flask", "shield", "chart", "checklist", "book", "mail", "chat",
    "waveform", "camera", "video", "pencil", "rocket", "star", "moon", "sparkles",
  ]
  public static func systemSymbol(_ symbol: String) -> String? {
    switch symbol {
    case "terminal": "terminal"
    case "code": "chevron.left.forwardslash.chevron.right"
    case "branch": "arrow.triangle.branch"
    case "database": "cylinder.split.1x2"
    case "cpu": "cpu"
    case "network": "network"
    case "globe": "globe"
    case "plug": "powerplug"
    case "wrench": "wrench"
    case "flask": "flask"
    case "shield": "shield"
    case "chart": "chart.bar"
    case "checklist": "checklist"
    case "book": "book"
    case "mail": "envelope"
    case "chat": "bubble.left"
    case "waveform": "waveform"
    case "camera": "camera"
    case "video": "video"
    case "pencil": "pencil"
    case "rocket": "paperplane"
    case "star": "star"
    case "moon": "moon"
    case "sparkles": "sparkles"
    default: nil
    }
  }
  public static func isEmoji(_ value: String) -> Bool {
    value.utf16.count <= 64 && value.count == 1
      && value.unicodeScalars.contains { $0.properties.isEmoji }
      && (value.unicodeScalars.count > 1 || value.unicodeScalars.first!.value > 127)
  }
}

extension AccountFeed {
  public func projects(_ request: ProjectRequest) async throws -> ProjectSnapshot {
    throw AxoClientError.invalidResponse("Projects are unavailable on this connection.")
  }
}

extension ChatMenuEntry {
  public var projectRef: ProjectSession { ProjectSession(hostId: host.hostId, sessionId: session.sessionId) }
}

extension AccountProject {
  public func firstMessage(_ text: String, coordinator: Bool = false) -> String {
    let guidance = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
    if coordinator {
      let projectID = id.uuidString.lowercased()
      let role = "You coordinate the project \(name). Project ID: \(projectID). Track decisions, delegate requested work, and flag blockers. Ask before taking actions beyond the request.\n\nUse Axo MCP: call hosts_list and projects_get(projectId: \"\(projectID)\") for your host-qualified ID, then spawn workers with agents_create(projectId: \"\(projectID)\", supervisor: \"<your host>:<sessionId>\", workspace: \"file://<host>/<path>\") (or agents_supervise) to receive automatic [Supervision: completed|blocked|failed] follow-ups without polling. Use agents_prompt, agents_history, and projects_move(projectId: \"\(projectID)\", sessions: [\"<host>:<sessionId>\"])."
      var brief = [text, role, guidance.isEmpty ? "" : "Project instructions\n" + guidance]
        .filter { !$0.isEmpty }.joined(separator: "\n\n")
      // Preserve the full instructions and never split a session address to fit the prompt.
      var heading = self.coordinator == nil ? "\n\nExisting sessions at project start (host/session)" : "\n\nOther project sessions (host/session)"
      for peer in sessions.lazy.filter({ $0 != self.coordinator }).prefix(100) {
        let line = "\(heading)\n\(peer.hostId.uuidString.lowercased())/\(peer.sessionId.rawValue)"
        guard brief.utf8.count + line.utf8.count <= 16_000 else { break }
        brief += line
        heading = ""
      }
      return brief
    }
    guard !guidance.isEmpty else { return text }
    return "Request\n\(text.trimmingCharacters(in: .whitespacesAndNewlines))\n\nProject instructions (\(name))\n\(guidance)"
  }
}

@Observable @MainActor
public final class MobileProjects {
  public private(set) var projects: [AccountProject] = []
  public private(set) var pinnedProjects: [AccountProject] = []
  @ObservationIgnored weak var directory: SessionDirectory?
  public private(set) var revision: Int?
  public private(set) var saving = false
  public private(set) var error: String?
  @ObservationIgnored private var membership: [ProjectSession: UUID] = [:]
  @ObservationIgnored private var byID: [UUID: AccountProject] = [:]
  @ObservationIgnored private var byName: [String: Set<UUID>] = [:]
  @ObservationIgnored private let snapshotIndex = ProjectSnapshotIndex()
  @ObservationIgnored private var snapshotWarmup: Task<Void, Never>?
  @ObservationIgnored private let pinnedIndex = DirectoryOrder<ProjectNameOrder>()
  @ObservationIgnored private(set) var lastSnapshotApplyDuration: Duration = .zero
  private struct ProjectNameOrder: Comparable {
    let name: String
    let id: UUID
    init(_ project: AccountProject) { name = project.name; id = project.id }
    static func < (a: Self, b: Self) -> Bool {
      let order = a.name.localizedStandardCompare(b.name)
      return order == .orderedSame ? a.id.uuidString < b.id.uuidString : order == .orderedAscending
    }
  }
  private var latestRead = UUID()
  // Filing may complete before the account's host listing includes the new chat.
  fileprivate var latestCoordinator: (ref: ProjectSession, created: ContinuousClock.Instant)?

  public init() {}
  public func project(_ id: UUID) -> AccountProject? { _ = revision; return byID[id] }
  public func nameIsTaken(_ name: String, except id: UUID) -> Bool {
    _ = revision
    guard let ids = byName[name.lowercased()] else { return false }
    return ids.count > 1 || !ids.contains(id)
  }
  public func movable(_ selection: Set<ProjectSession>, directory: SessionDirectory) -> [ProjectSession] {
    guard revision != nil else { return [] }
    return selection.filter { directory.entry($0) != nil && project(of: $0)?.coordinator != $0 }
  }
  public func project(of ref: ProjectSession) -> AccountProject? { _ = revision; return membership[ref].flatMap { byID[$0] } }
  public func draftProject(for selection: PhoneWorkbench.Selection) -> AccountProject? {
    _ = revision
    guard let id = selection.projectID, let project = byID[id], !project.archived else { return nil }
    return project
  }
  public func sidebar(_ entries: [ChatMenuEntry], pins: ChatPins) -> [ChatMenuEntry] {
    // Unknown membership is not standalone. Keep pins usable while the first listing
    // loads, and fall back to all chats if that listing fails.
    if revision == nil {
      return error == nil ? entries.filter { pins.contains($0.session.sessionId) } : entries
    }
    return entries.filter { pins.contains($0.session.sessionId) || membership[$0.projectRef] == nil }
  }

  /// Resolve bulk selections against the current results at the moment the person acts.
  public func movable(_ selection: Set<ProjectSession>, in entries: [ChatMenuEntry]) -> [ProjectSession] {
    guard revision != nil, !selection.isEmpty else { return [] }
    return entries.compactMap { entry in
      let ref = entry.projectRef
      return selection.contains(ref) && project(of: ref)?.coordinator != ref ? ref : nil
    }
  }

  /// Synchronous cold ingestion for previews/tests. Network responses use the actor below.
  func receive(_ snapshot: ProjectSnapshot) {
    guard snapshot.revision > (revision ?? -1) else { return }
    apply(ProjectSnapshotChanges(snapshot, previous: byID, baseRevision: revision))
    let index = snapshotIndex
    snapshotWarmup = Task { _ = await index.prepare(snapshot) }
  }

  func receiveInBackground(_ snapshot: ProjectSnapshot) async {
    await snapshotWarmup?.value
    guard let changes = await snapshotIndex.prepare(snapshot) else { return }
    let start = ContinuousClock.now
    apply(changes)
    lastSnapshotApplyDuration = start.duration(to: .now)
  }

  func apply(_ changes: ProjectSnapshotChanges) {
    let snapshot = changes.snapshot
    guard snapshot.revision > (revision ?? -1) else { return }
    // Concurrent refreshes can resume out of order. A delta whose base was never installed
    // must be reconciled against the actually installed state, never applied blindly.
    guard changes.baseRevision == revision else { receive(snapshot); return }
    let initial = revision == nil
    let affected = changes.removed + changes.changed.map(\.id)
    for id in affected {
      guard let old = byID[id] else { continue }
      for ref in old.sessions where membership[ref] == id { membership[ref] = nil }
      let name = old.name.lowercased()
      byName[name]?.remove(id)
      if byName[name]?.isEmpty == true { byName[name] = nil }
      if old.pinned && !old.archived { pinnedIndex.remove(ProjectNameOrder(old)) }
      byID[id] = nil
    }
    for project in changes.changed {
      byID[project.id] = project
      for ref in project.sessions { membership[ref] = project.id }
      byName[project.name.lowercased(), default: []].insert(project.id)
      if project.pinned && !project.archived { pinnedIndex.insert(ProjectNameOrder(project)) }
    }
    if initial || !affected.isEmpty {
      projects = snapshot.projects
      // The sidebar is a projection, not the complete project directory.
      pinnedProjects = pinnedIndex.window(limit: 200).compactMap { byID[$0.id] }
      if initial { directory?.setProjects(snapshot.projects) }
      else { directory?.applyProjects(changed: changes.changed, removed: changes.removed) }
    }
    revision = snapshot.revision
  }

  func refresh(using feed: any AccountFeed) async {
    let read = UUID()
    latestRead = read
    do {
      let snapshot = try await feed.projects(.list)
      guard !Task.isCancelled else { return }
      let initial = revision == nil
      await receiveInBackground(snapshot)
      if !saving, initial || read == latestRead { error = nil }
    } catch {
      // An overlapping pull may have been dismissed. Never hide the standalone
      // list indefinitely if the account's initial read also fails.
      if !Task.isCancelled, !saving, revision == nil || read == latestRead {
        self.error = "Couldn’t load projects. Try again."
      }
    }
  }

  func change(_ request: ProjectRequest, using feed: any AccountFeed, filing: Bool = false) async -> Bool {
    guard !saving else { return false }
    saving = true
    error = nil
    defer { saving = false; latestRead = UUID() }
    var retries = 0
    while true {
      do {
        await receiveInBackground(try await feed.projects(request))
        return true
      } catch AxoClientError.serverRejected(let code, let message) {
        if code == -32010 && filing && retries < 4 {
          retries += 1
          do { try await Task.sleep(for: .milliseconds(150 * retries)) } catch { return false }
          continue
        }
        if code == -32009 { await refresh(using: feed) }
        self.error = message
      } catch {
        self.error = "Couldn’t confirm this change. Check the project before trying again."
        await refresh(using: feed)
      }
      return false
    }
  }

  func fileNew(_ ref: ProjectSession, in expected: AccountProject, using feed: any AccountFeed, coordinator: Bool = false) async -> Bool {
    guard let revision, let current = project(expected.id), !current.archived,
      current.instructions == expected.instructions, current.name == expected.name,
      !coordinator || current.coordinator == nil || current.coordinator == ref else {
      error = "The project changed. Check the draft before sending."
      return false
    }
    if coordinator && current.coordinator == nil {
      guard await change(.coordinate(ref, in: expected.id, revision: revision), using: feed, filing: true) else { return false }
    } else if membership[ref] == nil && !coordinator {
      guard await change(.move([ref], to: expected.id, revision: revision), using: feed, filing: true) else { return false }
    }
    guard let owner = project(of: ref), owner.id == expected.id, !owner.archived,
      !coordinator || owner.coordinator == ref,
      owner.instructions == expected.instructions, owner.name == expected.name else {
      error = "The project changed. Check the draft before sending."
      return false
    }
    if coordinator { latestCoordinator = (ref, .now) }
    return true
  }
}

extension PhoneWorkbench {
  public func canOpenCoordinator(_ project: AccountProject) -> Bool {
    guard let actual = projects.project(project.id), !actual.archived else { return false }
    guard let ref = actual.coordinator else { return !hosts.metadata.isEmpty }
    guard hosts.host(ref.hostId) != nil else { return false }
    if let session = session(ref.sessionId, on: ref.hostId) { return session.hasAgent != false }
    guard let latest = projects.latestCoordinator, latest.ref == ref else { return false }
    return latest.created.duration(to: .now) < .seconds(30)
  }

  public func openCoordinator(_ project: AccountProject) {
    guard let actual = projects.project(project.id), canOpenCoordinator(actual) else { return }
    if let ref = actual.coordinator {
      select(host: ref.hostId, session: ref.sessionId)
    } else if let host = newChatHost ?? hosts.metadata.first {
      select(host: host.hostId, session: nil, projectID: actual.id, coordinator: true)
    }
  }

  public func coordinatorBriefError(for ref: ProjectSession) -> String? {
    guard let project = projects.project(of: ref), !project.archived else { return "This project is unavailable." }
    if isSending { return "Wait for sending to finish before drafting a brief." }
    let target = Selection(host: ref.hostId, session: ref.sessionId)
    if !draft(for: target).isEmpty || !attachments(for: target).isEmpty || composer.skill(for: target) != nil {
      return "This session already has a draft. Clear it first to draft a coordinator brief."
    }
    if project.firstMessage("", coordinator: true).utf8.count > 16_000 {
      return "Shorten the project instructions to fit a coordinator brief within 16,000 bytes."
    }
    return nil
  }

  /// The role may have changed again, or a draft arrived while the update was in flight.
  /// Never send a message or replace somebody's work as part of a promotion.
  public func draftCoordinatorBrief(for ref: ProjectSession, in id: UUID) -> Bool {
    guard let project = projects.project(id), project.coordinator == ref, canOpenCoordinator(project),
      coordinatorBriefError(for: ref) == nil else { return false }
    setDraft(project.firstMessage("", coordinator: true), for: Selection(host: ref.hostId, session: ref.sessionId))
    openCoordinator(project)
    return true
  }

  public var selectedProject: AccountProject? {
    guard let selection else { return nil }
    guard let session = selection.session else { return selection.projectID.flatMap { projects.project($0) } }
    return projects.project(of: ProjectSession(hostId: selection.host, sessionId: session))
  }

  /// Read catalogs without navigating, creating a session or changing the active composer's model.
  public func projectModels(on target: RemoteHostRef, agent: CodingAgent) async throws -> [PiModel] {
    guard let connection = feed as? AccountConnection, link == .connected,
      hosts.host(target.hostId)?.reference == target else { throw CancellationError() }
    let models = try await HostConnection(account: connection, host: target).availableModels(for: agent)
    guard link == .connected, hosts.host(target.hostId)?.reference == target else { throw CancellationError() }
    return models
  }

  public func refreshProjects() async {
    guard link == .connected, !Task.isCancelled else { return }
    await projects.refresh(using: feed)
  }
  public func updateProjects(_ request: ProjectRequest) async -> Bool {
    await projects.change(request, using: feed)
  }
}
