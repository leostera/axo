import AxoClient
import AxoProtocol
import Foundation
import Observation

extension AccountFeed {
  public func projectUsage(_ request: ProjectUsageRequest) async throws -> ProjectUsageResult {
    throw AxoClientError.invalidResponse("Project usage is unavailable on this connection.")
  }
}

extension SessionUsage {
  // Providers may emit a cumulative total separately from the assistant replies.
  public var reportsTokens: Bool { totalTokens > 0 || meteredMessages > 0 || (assistantMessages == 0 && complete) }
  public var reportsCost: Bool { costUSD > 0 || pricedMessages > 0 }
}

/// Counts are additive across sessions, never across snapshots of the same session.
public struct UsageSummary {
  public enum Coverage { case unknown, partial, complete }
  public private(set) var available = 0
  public private(set) var unfinished = 0
  public private(set) var inherited = 0
  public private(set) var messages = 0
  public private(set) var toolCalls = 0
  public private(set) var assistantMessages = 0
  public private(set) var meteredMessages = 0
  public private(set) var pricedMessages = 0
  public private(set) var input = 0
  public private(set) var output = 0
  public private(set) var cacheRead = 0
  public private(set) var cacheWrite = 0
  public private(set) var totalTokens = 0
  public private(set) var costUSD = 0.0
  public let expected: Int
  private var tokenSessions = 0
  private var costSessions = 0
  private var hasPartialPrices = false

  public init(rows: some Sequence<ProjectUsageRow>, expected: Int) {
    self.expected = expected
    for row in rows {
      guard let usage = row.usage else { continue }
      available += 1
      if usage.reportsTokens { tokenSessions += 1 }
      if usage.reportsCost { costSessions += 1 }
      if usage.pricedMessages > 0 && usage.pricedMessages < usage.assistantMessages { hasPartialPrices = true }
      if !usage.complete { unfinished += 1 }
      inherited += row.inherited
      messages += usage.messages
      toolCalls += usage.toolCalls
      assistantMessages += usage.assistantMessages
      meteredMessages += usage.meteredMessages
      pricedMessages += usage.pricedMessages
      input += usage.input
      output += usage.output
      cacheRead += usage.cacheRead
      cacheWrite += usage.cacheWrite
      totalTokens += usage.totalTokens
      costUSD += usage.costUSD
    }
  }

  public var partial: Bool { available < expected || unfinished > 0 }
  public var tokens: Coverage { coverage(tokenSessions) }
  public var cost: Coverage { hasPartialPrices ? .partial : coverage(costSessions) }

  private func coverage(_ sessions: Int) -> Coverage {
    if sessions == 0 { return .unknown }
    return partial || sessions < expected ? .partial : .complete
  }
}

@MainActor @Observable
public final class MobileProjectUsage {
  private(set) var rows = [ProjectSession: ProjectUsageRow]()
  private var loadedRevision: Int?
  public private(set) var loading = false
  public private(set) var updatedAt: Date?
  public private(set) var error: String?
  private var read = UUID()

  public init() {}

  /// A new project snapshot can render before SwiftUI schedules its replacement task.
  public func rows(at revision: Int?) -> [ProjectSession: ProjectUsageRow] {
    revision == loadedRevision ? rows : [:]
  }

  public func refresh(projectID: UUID, on workbench: PhoneWorkbench) async {
    guard workbench.link == .connected, !Task.isCancelled else { return }
    // The pull-to-refresh closure can outlive the directory snapshot that created it.
    // Resolve the members and their revision together on the main actor.
    guard let revision = workbench.projects.revision, let project = workbench.projects.project(projectID) else {
      read = UUID()
      loading = false
      loadedRevision = nil
      updatedAt = nil
      rows = [:]
      error = "Project unavailable."
      return
    }
    await load(project: project, revision: revision, current: {
      workbench.link == .connected && workbench.projects.revision == revision
    }) { request in
      do {
        return try await workbench.feed.projectUsage(request)
      } catch AxoClientError.serverRejected(-32009, let message) {
        await workbench.refreshProjects()
        throw AxoClientError.serverRejected(code: -32009, message: message)
      }
    }
  }

  /// Scan all sessions once before revisiting incomplete logs. A new refresh supersedes any
  /// in-flight work, even when the old transport finishes after cancellation.
  func load(project: AccountProject, revision: Int, current: () -> Bool = { true },
    fetch: (ProjectUsageRequest) async throws -> ProjectUsageResult
  ) async {
    let token = UUID()
    read = token
    loading = true
    error = nil
    rows = [:]
    loadedRevision = revision
    updatedAt = nil
    defer {
      if token == read {
        loading = false
        if !current() { rows = [:]; error = nil; updatedAt = nil }
      }
    }
    var pending = project.sessions
    do {
      for _ in 0..<32 {
        if pending.isEmpty { break }
        var next = [ProjectSession]()
        for offset in stride(from: 0, to: pending.count, by: ProjectUsageRequest.batchSize) {
          guard read == token, current(), !Task.isCancelled else { return }
          let batch = Array(pending[offset...].prefix(ProjectUsageRequest.batchSize))
          guard let request = ProjectUsageRequest(id: project.id, revision: revision, sessions: batch) else {
            throw AxoClientError.invalidResponse("Invalid session selection.")
          }
          // Leave room for interactive requests on the shared account connection.
          let resume = ContinuousClock.now + .milliseconds(45)
          let result = try await fetch(request)
          guard read == token, current(), !Task.isCancelled else { return }
          guard result.revision == revision else {
            error = "The project changed. Refresh usage to see the current sessions."
            return
          }
          guard result.rows.count == batch.count, Set(result.rows.map(\.session)) == Set(batch) else {
            throw AxoClientError.invalidResponse("The usage response did not match this project.")
          }
          for row in result.rows {
            let previous = rows[row.session]?.usage
            if let usage = row.usage, !usage.complete, usage.through > (previous?.through ?? -1) {
              next.append(row.session)
            }
            rows[row.session] = row
          }
          updatedAt = .now
          if offset + batch.count < pending.count || !next.isEmpty {
            try await Task.sleep(until: resume, clock: .continuous)
          }
        }
        pending = next
      }
    } catch {
      guard read == token, current(), !Task.isCancelled else { return }
      self.error = "Couldn’t load all usage. Refresh to try again."
    }
  }
}
