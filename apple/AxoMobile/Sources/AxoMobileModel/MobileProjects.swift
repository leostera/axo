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
      let roster = sessions.prefix(100).map { "\($0.hostId.uuidString.lowercased())/\($0.sessionId.rawValue)" }.joined(separator: "\n")
      let role = "You coordinate the project \(name). Track decisions, use available session tools to delegate and collect results when requested, and flag blockers. Ask before taking actions beyond the request."
      return [text, role, guidance.isEmpty ? "" : "Project instructions\n" + guidance,
              roster.isEmpty ? "" : "Existing sessions at project start (host/session)\n" + roster]
        .filter { !$0.isEmpty }.joined(separator: "\n\n")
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

  public init() {}
  public func project(_ id: UUID) -> AccountProject? { byID[id] }
  public func project(of ref: ProjectSession) -> AccountProject? { membership[ref].flatMap { byID[$0] } }
  public func draftProject(for selection: PhoneWorkbench.Selection) -> AccountProject? {
    guard let id = selection.projectID, let project = byID[id], !project.archived else { return nil }
    return project
  }
  public func sidebar(_ entries: [ChatMenuEntry], pins: ChatPins) -> [ChatMenuEntry] {
    entries.filter { pins.contains($0.session.sessionId) || membership[$0.projectRef] == nil }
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
      receive(try await feed.projects(.list))
      if read == latestRead && !saving { error = nil }
    } catch {
      if read == latestRead && !saving { self.error = "Couldn’t load projects. Try again." }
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
    return true
  }
}

extension PhoneWorkbench {
  public func openCoordinator(_ project: AccountProject) {
    guard let actual = projects.project(project.id), !actual.archived else { return }
    if let ref = actual.coordinator {
      select(host: ref.hostId, session: ref.sessionId)
    } else if let host = newChatHost ?? hosts.hosts.first {
      select(host: host.hostId, session: nil, projectID: actual.id, coordinator: true)
    }
  }

  public var selectedProject: AccountProject? {
    guard let selection else { return nil }
    guard let session = selection.session else { return selection.projectID.flatMap { projects.project($0) } }
    return projects.project(of: ProjectSession(hostId: selection.host, sessionId: session))
  }

  public func refreshProjects() async { await projects.refresh(using: feed) }
  public func updateProjects(_ request: ProjectRequest) async -> Bool {
    await projects.change(request, using: feed)
  }
}
