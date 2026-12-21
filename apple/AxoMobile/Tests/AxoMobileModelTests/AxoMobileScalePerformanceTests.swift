import AxoClient
import AxoProtocol
import Foundation
import XCTest
@testable import AxoMobileModel

/// Run with `swift test -c release --filter AxoMobileScalePerformanceTests`.
/// Fixture generation is excluded; samples include the actual model and directory operations.
@MainActor
final class AxoMobileScalePerformanceTests: XCTestCase {
  struct Profile: SignedInAccountLoading {
    func signedInAccount() async -> SignedInAccount? { nil }
  }
  struct Fixture {
    let hello: ClientHello
    let snapshot: ProjectSnapshot
    init() {
      let hosts = (0..<4).map { i in
        ClientHost(hostId: UUID(uuidString: String(format: "00000000-0000-0000-0000-%012d", i + 1))!,
          hostGeneration: UUID(), label: "Development Mac \(i)", online: i != 3)
      }
      let titles = ["Investigate latency", "Build project sidebar", "Review cloud provider", "Deploy workspace"]
      let statuses: [RemoteSessionStatus] = [.ready, .working, .needsAttention, .unavailable]
      let sessions: [ClientSession] = (0..<10_000).map { i in
        let metadata = SessionMetadata(name: "\(titles[i % 4]) \(i)", folderName: "workspace-\(i % 80)",
          agent: .pi, createdAt: 1_800_000_000 + Int64(i), lastMessageAt: 1_800_100_000 + Int64(i % 3700))
        return ClientSession(hostId: hosts[i % 4].hostId, sessionId: .fixture(UInt32(i + 1)),
          metadata: metadata, epoch: 1, head: Int64(i % 120), status: statuses[i % 4])
      }
      hello = ClientHello(hosts: hosts, sessions: sessions)
      // First project has 50 sessions, the rest have a realistic sparse distribution.
      var members = [[ProjectSession]](repeating: [], count: 1000)
      for (i, s) in sessions.enumerated() {
        let group = i < 50 ? 0 : 1 + (i - 50) % 999
        members[group].append(ProjectSession(hostId: s.hostId, sessionId: s.sessionId))
      }
      snapshot = ProjectSnapshot(revision: 1, projects: members.enumerated().map { i, refs in
        AccountProject(id: UUID(uuidString: String(format: "10000000-0000-0000-0000-%012d", i + 1))!,
          name: "Project \(i)", pinned: i % 20 == 0, sessions: refs)
      })
    }
  }

  func testScaleOperations() async throws {
    let fixture = Fixture()
    let hosts = HostsModel(profile: Profile())
    let projects = MobileProjects()
    var points: [String: [Double]] = [:]
    func sample(_ name: String, _ operation: () -> Void) {
      let start = ContinuousClock.now
      operation()
      let elapsed = start.duration(to: .now).components
      points[name, default: []].append(Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)
    }
    sample("hydration") { hosts.adopt(fixture.hello); projects.receive(fixture.snapshot) }
    let transport = ScriptedTransport()
    let feed = AccountConnection(transport: transport, clientID: ClientID(rawValue: "scale-test")!)
    let account = AccountSession(store: MemoryTokenStore(SessionToken.fixture()))
    let host = hosts.hosts[0]
    let model = HostWorkbenchModel(host: host, connection: HostConnection(account: feed, host: host.reference), feed: feed, account: account)
    var entries: [ChatMenuEntry] = []
    for iteration in 0..<5 {
      let original = fixture.hello.sessions[9996]
      let tick = ClientSession(hostId: original.hostId, sessionId: original.sessionId,
        metadata: SessionMetadata(name: "Review cloud provider tick \(iteration)", createdAt: original.metadata.createdAt,
          lastMessageAt: 1_800_200_000 + Int64(iteration)), epoch: 1, head: 200, status: iteration % 2 == 0 ? .working : .ready)
      let beforeRows = ChatMenu.recent(hosts: hosts.hosts, sessionsOf: { $0.sessions })
      sample("single_session_tick") {
        hosts.update(sessions: [tick], of: tick.hostId)
        model.adopt(listing: hosts.hosts.first { $0.hostId == tick.hostId }!)
      }
      sample("sidebar_badges") {
        entries = ChatMenu.recent(hosts: hosts.hosts, sessionsOf: { $0.sessions })
        var counts: [UUID: Int] = [:]
        for entry in entries {
          if let id = projects.project(of: entry.projectRef)?.id { counts[id, default: 0] += 1 }
        }
        XCTAssertEqual(counts.count, 1000)
      }
      sample("row_snapshot_equality") {
        let old = Dictionary(uniqueKeysWithValues: beforeRows.map { ($0.key, $0) })
        let unchanged = entries.reduce(0) { count, row in count + (old[row.key] == row ? 1 : 0) }
        XCTAssertGreaterThan(unchanged, 7000)
      }
      sample("project_workspace_50") {
        let target = fixture.snapshot.projects[0].id
        let rows = ChatMenu.recent(hosts: hosts.hosts, sessionsOf: { $0.sessions }).filter { projects.project(of: $0.projectRef)?.id == target }
        XCTAssertEqual(rows.count, 50)
      }
      sample("project_snapshot_update") {
        projects.receive(ProjectSnapshot(revision: iteration + 2, projects: fixture.snapshot.projects))
      }
      sample("search") {
        let rows = ChatSearch.matches("cloud", hosts: hosts.hosts, sessionsOf: { $0.sessions }, project: projects.project(of:))
        XCTAssertFalse(rows.isEmpty)
      }
    }
    // The actual persistence hot path: mark one of 10k read sessions.
    let suite = "scale-test-\(UUID())"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let prefs = ChatListPreferences(defaults: defaults, now: Date(timeIntervalSince1970: 1))
    prefs.markAllSeen(entries.map(\.session))
    for entry in entries.suffix(5) {
      sample("mark_seen_persistence") { prefs.markSeen(entry.session, now: Date(timeIntervalSince1970: 2_000_000_000)) }
    }
    let result: [String: Any] = ["schemaVersion": 1, "generatedAt": ISO8601DateFormatter().string(from: .now),
      "implementationCommit": ProcessInfo.processInfo.environment["AXO_SCALE_COMMIT"] ?? "unspecified",
      "machine": "Mac13,2 arm64", "configuration": "SwiftPM release; Swift 6.3.3; macOS 26",
      "sessions": 10_000, "projects": 1000, "hosts": 4, "samplesMS": points,
      "notes": "Release SwiftPM model timings on host Mac, not iOS frame timings. Fixture generation excluded. UI virtualization requires simulator/device profiling."]
    let data = try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
    print("SCALE_RESULT " + String(decoding: data, as: UTF8.self))
    if let output = ProcessInfo.processInfo.environment["AXO_SCALE_OUTPUT"] { try data.write(to: URL(fileURLWithPath: output)) }
    XCTAssertEqual(hosts.hosts.reduce(0) { $0 + $1.sessions.count }, 10_000)
  }
}
