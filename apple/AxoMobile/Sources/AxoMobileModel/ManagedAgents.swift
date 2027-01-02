import AxoClient
import AxoProtocol
import Foundation
import Observation

public enum ManagedAgentsError: Error, Equatable, LocalizedError, Sendable {
  case unexpectedResponse

  public var errorDescription: String? { "Axo returned an unexpected managed agents response." }
}

/// One managed agent from the account's `dev.leostera.mcp/managed-agents` endpoint.
public struct ManagedAgent: Decodable, Equatable, Identifiable, Sendable {
  public enum Status: Equatable, Sendable {
    case starting, idle, working, inputRequired, unavailable, archived, unknown(String)
  }

  public let id: String
  public let sessionId: String?
  public let name: String
  public let emoji: String?
  public let purpose: String?
  public let statusText: String?
  public let harness: String
  public let model: String?
  public let status: Status
  public let workspace: String?
  public let createdAt: String?
  public let updatedAt: String?
  public let lastActivityAt: String?

  public init(
    id: String, sessionId: String? = nil, name: String, emoji: String? = nil, purpose: String? = nil, statusText: String? = nil,
    harness: String, model: String? = nil, status: Status, workspace: String? = nil,
    createdAt: String? = nil, updatedAt: String? = nil, lastActivityAt: String? = nil
  ) {
    self.id = id; self.sessionId = sessionId; self.name = name; self.emoji = emoji; self.purpose = purpose
    self.statusText = statusText; self.harness = harness; self.model = model; self.status = status
    self.workspace = workspace; self.createdAt = createdAt; self.updatedAt = updatedAt
    self.lastActivityAt = lastActivityAt
  }

  private enum CodingKeys: String, CodingKey {
    case id, sessionId, name, emoji, purpose, statusText, harness, model, status, workspace, createdAt, updatedAt, lastActivityAt
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    guard !id.isEmpty else { throw ManagedAgentsError.unexpectedResponse }
    sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
    name = try c.decode(String.self, forKey: .name)
    emoji = try c.decodeIfPresent(String.self, forKey: .emoji)
    purpose = try c.decodeIfPresent(String.self, forKey: .purpose)
    statusText = try c.decodeIfPresent(String.self, forKey: .statusText)
    harness = try c.decode(String.self, forKey: .harness)
    model = try c.decodeIfPresent(String.self, forKey: .model)
    let rawStatus = try c.decode(String.self, forKey: .status)
    status = switch rawStatus {
    case "starting": .starting
    case "idle": .idle
    case "working": .working
    case "input_required": .inputRequired
    case "unavailable": .unavailable
    case "archived": .archived
    default: .unknown(rawStatus)
    }
    workspace = try c.decodeIfPresent(String.self, forKey: .workspace)
    createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
    updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    lastActivityAt = try c.decodeIfPresent(String.self, forKey: .lastActivityAt)
  }

  public var displayName: String {
    [emoji, name].compactMap { $0 }.joined(separator: " ")
  }

  public var statusTitle: String {
    switch status {
    case .starting: "Starting"
    case .idle: "Idle"
    case .working: "Working"
    case .inputRequired: "Needs input"
    case .unavailable: "Unavailable"
    case .archived: "Archived"
    case .unknown(let raw): raw.isEmpty ? "Unknown" : raw
    }
  }

  public var isActive: Bool {
    switch status {
    case .starting, .working, .inputRequired: true
    default: false
    }
  }

  public var activityDate: Date? {
    AccountWire.parseTimestamp(lastActivityAt) ?? AccountWire.parseTimestamp(updatedAt)
      ?? AccountWire.parseTimestamp(createdAt)
  }

  /// Splits a fleet-qualified `<host>:<id>` identifier.
  public static func fleetParts(_ value: String?) -> (host: String, rawId: String)? {
    guard let value, let separator = value.firstIndex(of: ":"), separator != value.startIndex else { return nil }
    let host = String(value[..<separator])
    let rawId = String(value[value.index(after: separator)...])
    guard !rawId.isEmpty else { return nil }
    return (host, rawId)
  }

  /// The conversation this agent points at, as a fleet host name plus a canonical session UUID.
  public var sessionTarget: (hostName: String, sessionId: SessionID)? {
    guard let parts = Self.fleetParts(sessionId ?? id),
      let session = SessionID(rawValue: parts.rawId)
    else { return nil }
    return (parts.host, session)
  }
}

/// A durable supervision link between a supervisor and a worker agent.
public struct ManagedSupervision: Decodable, Equatable, Identifiable, Sendable {
  public let id: String
  public let supervisor: String
  public let worker: String
  public let on: [String]
  public let delivery: String
  public let once: Bool
  public let createdAt: String?
  public let updatedAt: String?

  public init(
    id: String, supervisor: String, worker: String, on: [String] = [], delivery: String = "followUp",
    once: Bool = false, createdAt: String? = nil, updatedAt: String? = nil
  ) {
    self.id = id; self.supervisor = supervisor; self.worker = worker; self.on = on
    self.delivery = delivery; self.once = once; self.createdAt = createdAt; self.updatedAt = updatedAt
  }

  private enum CodingKeys: String, CodingKey {
    case id, supervisionId, supervisor, worker, on, delivery, once, createdAt, updatedAt
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let id = try c.decodeIfPresent(String.self, forKey: .id)
      ?? c.decode(String.self, forKey: .supervisionId)
    guard !id.isEmpty else { throw ManagedAgentsError.unexpectedResponse }
    self.id = id
    supervisor = try c.decode(String.self, forKey: .supervisor)
    worker = try c.decode(String.self, forKey: .worker)
    on = try c.decodeIfPresent([String].self, forKey: .on) ?? []
    delivery = try c.decodeIfPresent(String.self, forKey: .delivery) ?? "followUp"
    once = try c.decodeIfPresent(Bool.self, forKey: .once) ?? false
    createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
    updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
  }

  public var eventsTitle: String {
    on.isEmpty ? "completed, blocked, failed" : on.joined(separator: ", ")
  }
}

/// A machine in the account's `hosts_list`, used to map fleet IDs back to local host UUIDs.
public struct ManagedHostRef: Decodable, Equatable, Sendable {
  public let name: String
  public let hostId: UUID
  public let label: String
  public let kind: String
  public let online: Bool

  public init(name: String, hostId: UUID, label: String, kind: String, online: Bool) {
    self.name = name; self.hostId = hostId; self.label = label; self.kind = kind; self.online = online
  }
}

public struct ManagedAgentsSnapshot: Equatable, Sendable {
  public let agents: [ManagedAgent]
  public let supervisions: [ManagedSupervision]
  public let hosts: [ManagedHostRef]
  public init(agents: [ManagedAgent], supervisions: [ManagedSupervision], hosts: [ManagedHostRef]) {
    self.agents = agents; self.supervisions = supervisions; self.hosts = hosts
  }
}

public protocol ManagedAgentsService: Sendable {
  func snapshot() async throws -> ManagedAgentsSnapshot
  func cancel(agentID: String) async throws
  func archive(agentID: String) async throws
  func unsupervise(supervisionID: String) async throws -> Bool
}

/// Calls the focused `/mcp/managed-agents` profile with the phone's account session token.
public struct ManagedAgentsClient: ManagedAgentsService, Sendable {
  private let mcp: AccountMcpClient

  public init(endpoint: RelayEndpoint = .production, tokens: any SessionTokenProvider,
    loader: any HTTPDataLoading = RelayCredentials.makeURLSession()) {
    mcp = AccountMcpClient(endpoint: endpoint, tokens: tokens, loader: loader, profile: "managed-agents")
  }

  public init(mcp: AccountMcpClient) { self.mcp = mcp }

  public func snapshot() async throws -> ManagedAgentsSnapshot {
    struct AgentList: Decodable { let agents: [ManagedAgent]; let nextCursor: String? }
    struct SupervisionList: Decodable { let supervisions: [ManagedSupervision]; let nextCursor: String? }
    struct HostList: Decodable { let hosts: [ManagedHostRef] }

    async let supervisionsTask = listSupervisions()
    async let hostsTask: [ManagedHostRef] = {
      let value = try await mcp.callTool("hosts_list")
      return try AccountWire.decode(HostList.self, from: value).hosts
    }()
    let agents = try await listAgents()
    return ManagedAgentsSnapshot(agents: agents, supervisions: try await supervisionsTask, hosts: try await hostsTask)
  }

  /// Pages through the account fleet up to a bounded number of agents so a busy account is not
  /// silently truncated to the first page.
  private func listAgents() async throws -> [ManagedAgent] {
    struct AgentList: Decodable { let agents: [ManagedAgent]; let nextCursor: String? }
    var agents: [ManagedAgent] = []
    var cursor: String?
    for _ in 0..<5 {
      var arguments: [String: JSONValue] = ["limit": .number(100)]
      if let cursor { arguments["cursor"] = .string(cursor) }
      let value = try await mcp.callTool("agents_list", arguments: .object(arguments))
      let page = try AccountWire.decode(AgentList.self, from: value)
      agents.append(contentsOf: page.agents)
      guard let next = page.nextCursor, !next.isEmpty, next != cursor else { break }
      cursor = next
    }
    return agents
  }

  private func listSupervisions() async throws -> [ManagedSupervision] {
    struct SupervisionList: Decodable { let supervisions: [ManagedSupervision]; let nextCursor: String? }
    var supervisions: [ManagedSupervision] = []
    var cursor: String?
    for _ in 0..<5 {
      var arguments: [String: JSONValue] = ["limit": .number(200)]
      if let cursor { arguments["cursor"] = .string(cursor) }
      let value = try await mcp.callTool("agents_supervisions", arguments: .object(arguments))
      let page = try AccountWire.decode(SupervisionList.self, from: value)
      supervisions.append(contentsOf: page.supervisions)
      guard let next = page.nextCursor, !next.isEmpty, next != cursor else { break }
      cursor = next
    }
    return supervisions
  }

  public func cancel(agentID: String) async throws {
    _ = try await mcp.callTool("agents_cancel", arguments: .object(["agentId": .string(agentID)]))
  }

  public func archive(agentID: String) async throws {
    _ = try await mcp.callTool("agents_delete", arguments: .object([
      "agentId": .string(agentID), "mode": .string("archive"),
    ]))
  }

  public func unsupervise(supervisionID: String) async throws -> Bool {
    let value = try await mcp.callTool("agents_unsupervise", arguments: .object([
      "supervisionId": .string(supervisionID),
    ]))
    return value["removed"]?.boolValue ?? true
  }
}

@MainActor @Observable
public final class ManagedAgentsModel {
  public private(set) var agents: [ManagedAgent] = []
  public private(set) var supervisions: [ManagedSupervision] = []
  public private(set) var hosts: [ManagedHostRef] = []
  public private(set) var loading = false
  public private(set) var loaded = false
  public private(set) var busyID: String?
  public private(set) var error: String?
  public private(set) var notice: String?

  private let service: any ManagedAgentsService

  public init(service: any ManagedAgentsService) {
    self.service = service
  }

  public var busy: Bool { busyID != nil }

  public func refresh() async {
    guard !loading, !busy else { return }
    loading = true
    defer { loading = false }
    do {
      let snapshot = try await service.snapshot()
      agents = snapshot.agents
      supervisions = snapshot.supervisions
      hosts = snapshot.hosts
      loaded = true
      error = nil
    } catch is CancellationError {
      return
    } catch let failure {
      error = AccountWire.describe(failure)
    }
  }

  public func cancel(_ agent: ManagedAgent) async {
    await act(id: agent.id, success: "Stopped \(agent.name).") {
      try await service.cancel(agentID: agent.id)
    }
  }

  public func archive(_ agent: ManagedAgent) async {
    await act(id: agent.id, success: "Archived \(agent.name).") {
      try await service.archive(agentID: agent.id)
    }
  }

  public func unsupervise(_ supervision: ManagedSupervision) async {
    guard !busy else { return }
    busyID = supervision.id
    error = nil
    notice = nil
    defer { busyID = nil }
    do {
      let removed = try await service.unsupervise(supervisionID: supervision.id)
      await refreshAfterAction()
      notice = removed ? "Removed supervision." : "Supervision was already gone."
    } catch is CancellationError {
      return
    } catch let failure {
      error = AccountWire.describe(failure)
    }
  }

  private func act(id: String, success: String, _ operation: () async throws -> Void) async {
    guard !busy else { return }
    busyID = id
    error = nil
    notice = nil
    defer { busyID = nil }
    do {
      try await operation()
      await refreshAfterAction()
      notice = success
    } catch is CancellationError {
      return
    } catch let failure {
      error = AccountWire.describe(failure)
    }
  }

  private func refreshAfterAction() async {
    do {
      let snapshot = try await service.snapshot()
      agents = snapshot.agents
      supervisions = snapshot.supervisions
      hosts = snapshot.hosts
      loaded = true
    } catch {
      // The action itself succeeded; leave the old rows until the next refresh.
    }
  }

  /// Maps an agent's fleet host name to the account's host UUID, when the host is listed.
  public func openTarget(for agent: ManagedAgent) -> (host: UUID, session: SessionID)? {
    guard let target = agent.sessionTarget,
      let host = hosts.first(where: { $0.name.caseInsensitiveCompare(target.hostName) == .orderedSame })
    else { return nil }
    return (host.hostId, target.sessionId)
  }
}
