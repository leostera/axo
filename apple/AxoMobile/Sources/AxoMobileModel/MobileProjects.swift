import AxoClient
import AxoProtocol
import Foundation
import Observation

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
      let role = "You coordinate the project \(name). Project ID: \(projectID). Track decisions, use available session tools to delegate and collect results when requested, and flag blockers. Ask before taking actions beyond the request.\n\nTo spin up a session in this project via Axo MCP: call hosts_list for online machines, create it with agents_create(projectId: \"\(projectID)\", workspace: \"file://<host>/<path>\", ...), and delegate/collect results with agents_prompt, agents_submission, and agents_history. Use projects_move(projectId: \"\(projectID)\", sessions: [\"<host>:<sessionId>\"]) to file existing sessions into this project, and projects_get(projectId: \"\(projectID)\") to refresh the roster."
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
  public private(set) var revision: Int?
  public private(set) var saving = false
  public private(set) var error: String?
  private var membership: [ProjectSession: UUID] = [:]
  private var byID: [UUID: AccountProject] = [:]
  private var latestRead = UUID()
  // Filing may complete before the account's host listing includes the new chat.
  fileprivate var latestCoordinator: (ref: ProjectSession, created: ContinuousClock.Instant)?

  public init() {}
  public func project(_ id: UUID) -> AccountProject? { byID[id] }
  public func project(of ref: ProjectSession) -> AccountProject? { membership[ref].flatMap { byID[$0] } }
  public func draftProject(for selection: PhoneWorkbench.Selection) -> AccountProject? {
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

  func receive(_ snapshot: ProjectSnapshot) {
    guard snapshot.revision > (revision ?? -1) else { return }
    var index = [ProjectSession: UUID]()
    var records = [UUID: AccountProject]()
    for project in snapshot.projects {
      records[project.id] = project
      for ref in project.sessions { index[ref] = project.id }
    }
    membership = index
    byID = records
    projects = snapshot.projects
    revision = snapshot.revision
  }

  func refresh(using feed: any AccountFeed) async {
    let read = UUID()
    latestRead = read
    do {
      let snapshot = try await feed.projects(.list)
      guard !Task.isCancelled else { return }
      let initial = revision == nil
      receive(snapshot)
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
        receive(try await feed.projects(request))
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
    guard let ref = actual.coordinator else { return !hosts.hosts.isEmpty }
    guard let host = hosts.hosts.first(where: { $0.hostId == ref.hostId }) else { return false }
    if let session = sessions(of: host).first(where: { $0.sessionId == ref.sessionId }) { return session.hasAgent != false }
    guard let latest = projects.latestCoordinator, latest.ref == ref else { return false }
    return latest.created.duration(to: .now) < .seconds(30)
  }

  public func openCoordinator(_ project: AccountProject) {
    guard let actual = projects.project(project.id), canOpenCoordinator(actual) else { return }
    if let ref = actual.coordinator {
      select(host: ref.hostId, session: ref.sessionId)
    } else if let host = newChatHost ?? hosts.hosts.first {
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

  public func refreshProjects() async {
    guard link == .connected, !Task.isCancelled else { return }
    await projects.refresh(using: feed)
  }
  public func updateProjects(_ request: ProjectRequest) async -> Bool {
    await projects.change(request, using: feed)
  }
}
