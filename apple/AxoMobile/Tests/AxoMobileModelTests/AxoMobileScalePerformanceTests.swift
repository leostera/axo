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
        let metadata = SessionMetadata(name: "\(titles[i % 4]) \(i)",
          purpose: "Improve workspace \(i % 80) with a focused implementation and regression tests.",
          statusText: i % 4 == 1 ? "Implementing and testing the next change" : nil, folderName: "workspace-\(i % 80)",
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
    projects.directory = hosts.directory
    var points: [String: [Double]] = [:]
    func sample(_ name: String, _ operation: () -> Void) {
      let start = ContinuousClock.now
      operation()
      let elapsed = start.duration(to: .now).components
      points[name, default: []].append(Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)
    }
    sample("hydration") {
      sample("session_snapshot_ingestion") { hosts.adopt(fixture.hello) }
      sample("project_snapshot_ingestion") { projects.receive(fixture.snapshot) }
    }
    let transport = ScriptedTransport()
    let feed = AccountConnection(transport: transport, clientID: ClientID(rawValue: "scale-test")!)
    let account = AccountSession(store: MemoryTokenStore(SessionToken.fixture()))
    let host = hosts.hosts[0]
    let model = HostWorkbenchModel(host: host, connection: HostConnection(account: feed, host: host.reference), feed: feed, account: account)
    model.bind(to: hosts)
    let prepareStart = ContinuousClock.now
    _ = try await hosts.directory.searchResults("cloud")
    let prepareElapsed = prepareStart.duration(to: .now).components
    points["first_search_with_corpus_ingestion"] = [
      Double(prepareElapsed.seconds) * 1000 + Double(prepareElapsed.attoseconds) / 1e15
    ]
    var entries: [ChatMenuEntry] = []
    for iteration in 0..<5 {
      let original = fixture.hello.sessions[9996]
      let tick = ClientSession(hostId: original.hostId, sessionId: original.sessionId,
        metadata: SessionMetadata(name: "Review cloud provider tick \(iteration)", purpose: original.metadata.purpose,
          statusText: "Reviewing provider metadata", createdAt: original.metadata.createdAt,
          lastMessageAt: 1_800_200_000 + Int64(iteration)), epoch: 1, head: 200, status: iteration % 2 == 0 ? .working : .ready)
      let beforeRows = hosts.directory.entries(limit: 10_000)
      sample("single_session_tick") {
        model.sessionsChanged([tick])
        hosts.update(sessions: [tick], of: tick.hostId)
      }
      sample("sidebar_badges") {
        let window = hosts.directory.navigationEntries(limit: 200)
        let total = projects.projects.reduce(0) { $0 + hosts.directory.summary($1.id).count }
        XCTAssertEqual(window.count, 200)
        XCTAssertEqual(total, 10_000)
      }
      entries = hosts.directory.entries(limit: 10_000)
      sample("row_snapshot_equality") {
        let old = Dictionary(uniqueKeysWithValues: beforeRows.map { ($0.key, $0) })
        let unchanged = entries.reduce(0) { count, row in count + (old[row.key] == row ? 1 : 0) }
        XCTAssertGreaterThan(unchanged, 7000)
      }
      sample("visible_row_equality_200") {
        let old = Dictionary(uniqueKeysWithValues: beforeRows.prefix(200).map { ($0.key, $0) })
        let unchanged = entries.prefix(200).reduce(0) { count, row in count + (old[row.key] == row ? 1 : 0) }
        XCTAssertGreaterThan(unchanged, 150)
      }
      sample("project_workspace_50") {
        let target = fixture.snapshot.projects[0].id
        let rows = SessionDirectory.WorkspaceGroup.allCases.flatMap {
          hosts.directory.workspaceEntries(in: target, group: $0, limit: 50)
        }
        XCTAssertEqual(rows.count, 50)
      }
      let projectStart = ContinuousClock.now
      await projects.receiveInBackground(ProjectSnapshot(revision: iteration + 2, projects: fixture.snapshot.projects))
      let projectElapsed = projectStart.duration(to: .now).components
      points["project_snapshot_update", default: []].append(
        Double(projectElapsed.seconds) * 1000 + Double(projectElapsed.attoseconds) / 1e15)
      let applyElapsed = projects.lastSnapshotApplyDuration.components
      points["project_snapshot_main_apply", default: []].append(
        Double(applyElapsed.seconds) * 1000 + Double(applyElapsed.attoseconds) / 1e15)
      var updated = fixture.snapshot.projects[0]
      updated.name = "Project zero tick \(iteration)"
      sample("single_project_index_update") {
        hosts.directory.setProject(updated)
        hosts.directory.publishSearchChanges()
      }
      let searchStart = ContinuousClock.now
      let results = try await hosts.directory.searchResults("cloud")
      let elapsed = searchStart.duration(to: .now).components
      points["search", default: []].append(Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)
      XCTAssertEqual(results.count, 200)
    }
    // A real metadata update and filing response, not just the directory's primitive API.
    func sampleSnapshot(_ name: String, _ snapshot: ProjectSnapshot) async {
      let start = ContinuousClock.now
      await projects.receiveInBackground(snapshot)
      let elapsed = start.duration(to: .now).components
      points[name, default: []].append(Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)
      let apply = projects.lastSnapshotApplyDuration.components
      points[name + "_main_apply", default: []].append(Double(apply.seconds) * 1000 + Double(apply.attoseconds) / 1e15)
    }
    for iteration in 0..<5 {
      let revision = 10 + iteration * 3
      await projects.receiveInBackground(ProjectSnapshot(revision: revision, projects: fixture.snapshot.projects))
      var metadata = fixture.snapshot.projects
      metadata[0].name = "Metadata tick \(iteration)"
      await sampleSnapshot("single_project_snapshot_update", ProjectSnapshot(revision: revision + 1, projects: metadata))
      let moved = metadata[1].sessions.removeFirst()
      metadata[0].sessions.append(moved)
      await sampleSnapshot("session_filing_snapshot_update", ProjectSnapshot(revision: revision + 2, projects: metadata))
      XCTAssertEqual(projects.project(of: moved)?.id, metadata[0].id)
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
      "machine": "Mac13,2 arm64", "configuration": _isDebugAssertConfiguration() ? "SwiftPM debug; Swift 6.3.3; macOS 26" : "SwiftPM release; Swift 6.3.3; macOS 26",
      "sessions": 10_000, "projects": 1000, "hosts": 4, "samplesMS": points,
      "notes": "Release SwiftPM model timings on host Mac, not iOS frame timings. Fixture generation excluded. UI virtualization requires simulator/device profiling."]
    let data = try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
    print("SCALE_RESULT " + String(decoding: data, as: UTF8.self))
    if let output = ProcessInfo.processInfo.environment["AXO_SCALE_OUTPUT"] { try data.write(to: URL(fileURLWithPath: output)) }
    XCTAssertEqual(hosts.directory.count, 10_000)
    // Generous debug/CI headroom; these still catch full-list scans and quadratic reconciliation.
    let multiplier = _isDebugAssertConfiguration() ? 15.0 : 1.0
    for name in ["single_session_tick", "project_workspace_50", "sidebar_badges", "single_project_index_update"] {
      XCTAssertLessThan(points[name]!.max()!, 12 * multiplier, name)
    }
    for name in ["project_snapshot_main_apply", "single_project_snapshot_update_main_apply", "session_filing_snapshot_update_main_apply", "visible_row_equality_200"] {
      XCTAssertLessThan(points[name]!.max()!, 12 * multiplier, name)
    }
    XCTAssertLessThan(points["row_snapshot_equality"]!.max()!, 100 * multiplier)
    XCTAssertLessThan(points["hydration"]!.max()!, 250 * multiplier)
    XCTAssertLessThan(points["search"]!.max()!, 40 * multiplier)
  }
}
