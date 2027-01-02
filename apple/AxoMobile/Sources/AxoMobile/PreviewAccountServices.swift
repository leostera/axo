#if DEBUG && targetEnvironment(simulator)
import AxoMobileModel
import Foundation

/// Preview stand-ins for Settings › Model tokens, Agents, and Timers in the simulator.
actor PreviewModelTokens: ModelTokensService {
  private var tokens: [ModelToken] = [
    ModelToken(
      id: UUID(uuidString: "0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49")!,
      name: "Pi on MacBook",
      prefix: "axo_mp_1a2b3c4d",
      createdAt: "2026-12-25T12:00:00.000Z",
      lastUsedAt: nil),
  ]

  func list() async throws -> [ModelToken] { tokens }

  func create(name: String) async throws -> CreatedModelToken {
    let token = CreatedModelToken(
      id: UUID(uuidString: "5c3d2e1f-0a9b-4c8d-9e7f-6a5b4c3d2e1f")!,
      name: name,
      token: "axo_mp_abcdef01.0123456789abcdef0123456789abcdef.preview-secret",
      prefix: "axo_mp_abcdef01",
      createdAt: "2026-12-25T12:00:00.000Z")
    tokens.insert(ModelToken(
      id: token.id, name: token.name, prefix: token.prefix,
      createdAt: token.createdAt, lastUsedAt: nil), at: 0)
    return token
  }

  func revoke(id: UUID) async throws {
    tokens.removeAll { $0.id == id }
  }
}

actor PreviewManagedAgents: ManagedAgentsService {
  private var agents: [ManagedAgent] = [
    ManagedAgent(
      id: "Studio:\(PreviewFixture.sessionID(1).rawValue)",
      sessionId: "Studio:\(PreviewFixture.sessionID(1).rawValue)",
      name: "Ship the remote Workbench",
      emoji: "🦀",
      purpose: "Bring the iPhone app up to speed",
      statusText: "Running tests",
      harness: "pi",
      model: "anthropic/claude-opus-4-1",
      status: .working,
      workspace: "file://Studio/Users/leo/Developer/axo",
      createdAt: "2026-12-25T11:00:00.000Z",
      updatedAt: "2026-12-25T12:00:00.000Z",
      lastActivityAt: "2026-12-25T12:00:00.000Z"),
    ManagedAgent(
      id: "Studio:\(PreviewFixture.sessionID(2).rawValue)",
      sessionId: "Studio:\(PreviewFixture.sessionID(2).rawValue)",
      name: "Fix the sidebar spacing",
      emoji: "🎨",
      harness: "pi",
      status: .idle,
      workspace: "file://Studio/Users/leo/Developer/axo",
      createdAt: "2026-12-25T10:00:00.000Z",
      updatedAt: "2026-12-25T11:30:00.000Z",
      lastActivityAt: "2026-12-25T11:30:00.000Z"),
  ]
  private var supervisions: [ManagedSupervision] = [
    ManagedSupervision(
      id: "sup_preview_1",
      supervisor: "Studio:\(PreviewFixture.sessionID(1).rawValue)",
      worker: "Studio:\(PreviewFixture.sessionID(2).rawValue)",
      on: ["completed", "blocked", "failed"],
      delivery: "followUp",
      once: false,
      createdAt: "2026-12-25T11:00:00.000Z",
      updatedAt: "2026-12-25T11:00:00.000Z"),
  ]
  private let hosts: [ManagedHostRef] = [
    ManagedHostRef(
      name: "Studio", hostId: PreviewFixture.studio, label: "Studio", kind: "macos", online: true),
  ]

  func snapshot() async throws -> ManagedAgentsSnapshot {
    ManagedAgentsSnapshot(agents: agents, supervisions: supervisions, hosts: hosts)
  }

  func cancel(agentID: String) async throws {
    guard let index = agents.firstIndex(where: { $0.id == agentID }) else { return }
    let agent = agents[index]
    agents[index] = ManagedAgent(
      id: agent.id, sessionId: agent.sessionId, name: agent.name, emoji: agent.emoji,
      purpose: agent.purpose, statusText: "Stopped", harness: agent.harness, model: agent.model,
      status: .idle, workspace: agent.workspace, createdAt: agent.createdAt,
      updatedAt: agent.updatedAt, lastActivityAt: agent.lastActivityAt)
  }

  func archive(agentID: String) async throws {
    agents.removeAll { $0.id == agentID }
    supervisions.removeAll { $0.worker == agentID || $0.supervisor == agentID }
  }

  func unsupervise(supervisionID: String) async throws -> Bool {
    let before = supervisions.count
    supervisions.removeAll { $0.id == supervisionID }
    return supervisions.count != before
  }
}

actor PreviewTimers: TimersService {
  private var timers: [ManagedTimer] = [
    ManagedTimer(
      id: "Studio:timer_preview_1",
      kind: "after",
      status: "scheduled",
      target: "Studio:\(PreviewFixture.sessionID(1).rawValue)",
      delivery: "followUp",
      delayMs: 300_000,
      firedCount: 0,
      createdAt: "2026-12-25T12:00:00.000Z",
      nextFireAt: "2026-12-25T12:05:00.000Z",
      durable: false),
  ]

  func list() async throws -> [ManagedTimer] { timers }

  func cancel(timerID: String) async throws {
    timers.removeAll { $0.id == timerID }
  }
}
#endif
