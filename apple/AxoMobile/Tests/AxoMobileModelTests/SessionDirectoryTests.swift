import AxoProtocol
import Foundation
import Observation
import XCTest
@testable import AxoMobileModel

@MainActor
final class SessionDirectoryTests: XCTestCase {
  private final class Change: @unchecked Sendable { var value = false }
  private func invalidates(_ read: () -> Void, change: () -> Void) -> Bool {
    let flag = Change()
    withObservationTracking(read) { flag.value = true }
    change()
    return flag.value
  }
  private let hostA = UUID()
  private let hostB = UUID()
  private func host(_ id: UUID, online: Bool = true) -> RemoteHost {
    RemoteHost(hostId: id, hostGeneration: id, label: "Development Mac", status: online ? .online : .offline, sessions: [])
  }
  private func session(_ id: UInt32, on host: UUID, name: String = "Session", at: Int64 = 100,
                       status: RemoteSessionStatus = .ready) -> RemoteSession {
    RemoteSession(hostId: host, sessionId: .fixture(id), name: name, status: status, hasAgent: true,
                  lastMessageAt: at, createdAt: 1)
  }
  private func ref(_ id: UInt32, on host: UUID) -> ProjectSession { ProjectSession(hostId: host, sessionId: .fixture(id)) }

  func testHostQualifiedMembershipCountersMovesArchiveAndOffline() {
    let directory = SessionDirectory()
    let first = AccountProject(name: "First", sessions: [ref(1, on: hostA)])
    let second = AccountProject(name: "Second", sessions: [ref(1, on: hostB)])
    directory.setProjects([first, second])
    directory.upsert(session(1, on: hostA, status: .working), host: host(hostA))
    directory.upsert(session(1, on: hostB, status: .needsAttention), host: host(hostB))
    XCTAssertEqual(directory.summary(first.id).working, 1)
    XCTAssertEqual(directory.summary(second.id).waiting, 1)
    XCTAssertEqual(directory.entries(in: first.id).map(\.projectRef), first.sessions)
    let unrelated = directory.summary(second.id)
    let oldRow = directory.entry(ref(1, on: hostA))!
    XCTAssertFalse(invalidates({ _ = (unrelated.count, unrelated.working, unrelated.waiting, unrelated.latest) }) {
      directory.upsert(session(1, on: hostA, name: "Changed", at: 200, status: .ready), host: host(hostA))
    })
    XCTAssertEqual(oldRow.session.displayName, "Session", "A value snapshot cannot mutate under a SwiftUI diff")
    XCTAssertTrue(oldRow.host.sessions.isEmpty)
    XCTAssertEqual(directory.summary(first.id).working, 0)
    var moved = first
    moved.sessions.append(ref(1, on: hostB))
    directory.setProject(moved)
    XCTAssertEqual(directory.summary(first.id).count, 2)
    XCTAssertEqual(directory.summary(second.id).count, 0)
    XCTAssertEqual(directory.summary(first.id).waiting, 1)
    directory.updateHost(host(hostB, online: false))
    XCTAssertEqual(directory.summary(first.id).waiting, 0)
    directory.setAsking([ref(1, on: hostB)])
    XCTAssertEqual(directory.summary(first.id).waiting, 1, "A durable request is independent of host presence")
    directory.remove(ref(1, on: hostB))
    XCTAssertEqual(directory.summary(first.id).count, 1)
    XCTAssertEqual(directory.summary(first.id).waiting, 0)
  }

  func testStatusOnlyTickDoesNotInvalidateProjectOrderOrAnotherRow() {
    let directory = SessionDirectory()
    let project = AccountProject(sessions: [ref(1, on: hostA), ref(2, on: hostA)])
    directory.setProjects([project])
    directory.upsert(session(1, on: hostA, at: 200), host: host(hostA))
    directory.upsert(session(2, on: hostA), host: host(hostA))
    let summary = directory.summary(project.id)
    let other = directory.row(ref(2, on: hostA))!
    XCTAssertFalse(invalidates({ _ = (summary.activity, other.entry) }) {
      directory.upsert(session(1, on: hostA, at: 200, status: .working), host: host(hostA))
    })
    XCTAssertEqual(summary.working, 1)
    directory.upsert(session(1, on: hostA, at: 200, status: .starting), host: host(hostA))
    XCTAssertEqual(summary.working, 1)
  }

  func testReadCountersAndSummaryIdentitySurviveSnapshotReplacement() {
    let directory = SessionDirectory()
    let suite = "directory-read-test-\(UUID())"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let prefs = ChatListPreferences(defaults: defaults, now: Date(timeIntervalSince1970: 1))
    directory.bind(prefs)
    let project = AccountProject(sessions: [ref(1, on: hostA)])
    directory.setProjects([project])
    directory.upsert(session(1, on: hostA), host: host(hostA))
    let summary = directory.summary(project.id)
    XCTAssertEqual(summary.unread, 1)
    prefs.markSeen(session(1, on: hostA), now: Date(timeIntervalSince1970: 200))
    XCTAssertEqual(summary.unread, 0)
    XCTAssertEqual(directory.unreadCount, 0)
    directory.upsert(session(1, on: hostA, at: 300), host: host(hostA))
    XCTAssertEqual(summary.unread, 1)
    directory.reset(hosts: [host(hostA)], sessions: [])
    XCTAssertTrue(summary === directory.summary(project.id))
    XCTAssertEqual(summary.count, 0)
    XCTAssertEqual(summary.unread, 0)
    XCTAssertEqual(directory.entries(in: project.id).count, 0)
  }

  func testReadMarkCapacityEvictionUpdatesOnlyAffectedCounters() {
    let suite = "directory-capacity-test-\\(UUID())"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    defaults.set(1, forKey: ChatListPreferences.Key.seenBaseline)
    defaults.set(Dictionary(uniqueKeysWithValues: (1...ChatSeen.capacity).map {
      (SessionID.fixture(UInt32($0)).rawValue, 200)
    }), forKey: ChatListPreferences.Key.seen)
    let prefs = ChatListPreferences(defaults: defaults)
    let directory = SessionDirectory()
    directory.bind(prefs)
    let ids = (1...(ChatSeen.capacity + 1)).map { ref(UInt32($0), on: hostA) }
    let project = AccountProject(sessions: ids)
    directory.setProjects([project])
    for id in 1...(ChatSeen.capacity + 1) { directory.upsert(session(UInt32(id), on: hostA), host: host(hostA)) }
    XCTAssertEqual(directory.unreadCount, 1)
    prefs.markSeen(session(UInt32(ChatSeen.capacity + 1), on: hostA), now: Date(timeIntervalSince1970: 300))
    XCTAssertEqual(directory.unreadCount, 1, "One old mark was evicted as the new chat became read")
    XCTAssertEqual(directory.summary(project.id).unread, 1)
    let expected = directory.entries(limit: 2000).filter { prefs.seen.isUnseen($0.session) }.count
    XCTAssertEqual(directory.unreadCount, expected)
  }

  func testSearchIndexesProjectRenameMoveRemovalAndTopK() async throws {
    let directory = SessionDirectory()
    var project = AccountProject(name: "Deployment", sessions: [ref(1, on: hostA)])
    directory.setProjects([project])
    directory.upsert(session(1, on: hostA, name: "Café Provider"), host: host(hostA))
    for id in UInt32(2)...300 { directory.upsert(session(id, on: hostA, name: "Provider \(id)", at: Int64(id)), host: host(hostA)) }
    directory.publishSearchChanges()
    let folded = try await directory.searchResults("cafe project:deployment")
    XCTAssertEqual(folded.map(\.projectRef), [ref(1, on: hostA)])
    let top = try await directory.searchResults("provider", limit: 20)
    XCTAssertEqual(top.count, 20)
    XCTAssertEqual(Set(top.map(\.projectRef)).count, 20)
    project.name = "Release"
    directory.setProject(project); directory.publishSearchChanges()
    let oldName = try await directory.searchResults("project:deployment")
    XCTAssertTrue(oldName.isEmpty)
    let renamed = try await directory.searchResults("project:release")
    XCTAssertEqual(renamed.count, 1)
    directory.remove(ref(1, on: hostA)); directory.publishSearchChanges()
    let removed = try await directory.searchResults("project:release")
    XCTAssertTrue(removed.isEmpty)
    let cancelled = Task { try await directory.searchResults("provider") }
    cancelled.cancel()
    do { _ = try await cancelled.value; XCTFail("Cancelled queries must not publish results") }
    catch is CancellationError { XCTAssertTrue(cancelled.isCancelled) } catch { XCTFail("Unexpected \(error)") }
  }

  func testBackgroundSearchPreservesSharedFuzzyRanking() async throws {
    let directory = SessionDirectory()
    let titles = ["Review CloudProvider", "Fix workspace", "Café résumé", "README cloud", "getUserProfile", "Project 2"]
    for id in UInt32(1)...40 {
      let value = RemoteSession(hostId: hostA, sessionId: .fixture(id), folderName: "workspace-7",
        name: titles[Int(id) % titles.count], agent: .pi, lastMessageAt: 200, createdAt: Int64(id % 7 + 1))
      directory.upsert(value, host: host(hostA))
    }
    directory.publishSearchChanges()
    let entries = directory.entries(limit: 100)
    for text in ["cloud", "cp", "cafe", "résumé", "workspace-7", "review", "Development", "project:none", "review pi", "getuser"] {
      let expected = SessionQuery(text).matches(in: entries, projectsLoaded: true, project: { _ in nil })
      let actual = try await directory.searchResults(text)
      XCTAssertEqual(actual.map(\.key), expected.map(\.key), text)
    }
  }

  func testBulkSnapshotsPreserveCountersOrderAndSummaryIdentity() async throws {
    let directory = SessionDirectory()
    let projects = (0..<3).map { group in
      AccountProject(name: "Project \\(group)", sessions: (1...100).map { ref(UInt32(group * 100 + $0), on: hostA) })
    }
    let summary = directory.summary(projects[0].id)
    let sessions = (1...300).map { id in
      ClientSession(hostId: hostA, sessionId: .fixture(UInt32(id)),
        metadata: SessionMetadata(name: "Session \\(id)", agent: .pi, createdAt: 1, lastMessageAt: Int64(id)),
        status: id % 2 == 0 ? .working : .ready)
    }
    directory.reset(hosts: [host(hostA)], sessions: sessions)
    directory.setProjects(projects)
    XCTAssertTrue(summary === directory.summary(projects[0].id))
    XCTAssertEqual(directory.count, 300)
    XCTAssertEqual(directory.standaloneCount, 0)
    for project in projects {
      XCTAssertEqual(directory.summary(project.id).count, 100)
      XCTAssertEqual(directory.summary(project.id).working, 50)
      XCTAssertEqual(Set(directory.entries(in: project.id).map(\.projectRef)), Set(project.sessions))
    }
    let search = try await directory.projectSearchResults("")
    XCTAssertEqual(search.total, 3)
    directory.reset(hosts: [host(hostA)], sessions: sessions)
    XCTAssertTrue(summary === directory.summary(projects[0].id))
    XCTAssertEqual(summary.count, 100)
    XCTAssertEqual(summary.working, 50)
    directory.applyProjects(changed: [], removed: [projects[0].id])
    XCTAssertEqual(summary.count, 0)
    XCTAssertEqual(directory.standaloneCount, 100)
    let remaining = try await directory.projectSearchResults("")
    XCTAssertEqual(remaining.total, 2)
  }

  func testProjectSnapshotDeltasHandleMovesDeletesAndOutOfOrderResumption() async {
    let directory = SessionDirectory()
    directory.upsert(session(1, on: hostA), host: host(hostA))
    directory.upsert(session(2, on: hostA), host: host(hostA))
    let model = MobileProjects()
    model.directory = directory
    var first = AccountProject(name: "First", sessions: [ref(1, on: hostA)])
    var second = AccountProject(name: "Second", sessions: [ref(2, on: hostA)])
    let initial = ProjectSnapshot(revision: 1, projects: [first, second])
    await model.receiveInBackground(initial)
    XCTAssertEqual(model.project(of: ref(1, on: hostA))?.id, first.id)
    first.sessions = []
    second.sessions.append(ref(1, on: hostA))
    second.name = "Renamed"
    await model.receiveInBackground(ProjectSnapshot(revision: 2, projects: [first, second]))
    XCTAssertEqual(model.project(of: ref(1, on: hostA))?.id, second.id)
    XCTAssertFalse(model.nameIsTaken("Second", except: UUID()))
    XCTAssertTrue(model.nameIsTaken("Renamed", except: UUID()))
    XCTAssertEqual(directory.summary(first.id).count, 0)
    XCTAssertEqual(directory.summary(second.id).count, 2)
    let index = ProjectSnapshotIndex()
    _ = await index.prepare(ProjectSnapshot(revision: 2, projects: [first, second]))
    first.name = "Third"
    let third = await index.prepare(ProjectSnapshot(revision: 3, projects: [first, second]))!
    second.archived = true
    let fourth = await index.prepare(ProjectSnapshot(revision: 4, projects: [second]))!
    model.apply(fourth) // Its base is 3, but this UI only installed revision 2.
    model.apply(third)  // A late continuation must not roll the UI back.
    XCTAssertEqual(model.revision, 4)
    XCTAssertNil(model.project(first.id))
    XCTAssertEqual(model.project(second.id)?.archived, true)
    XCTAssertTrue(model.pinnedProjects.isEmpty)
    XCTAssertEqual(directory.standaloneCount, 0)
  }

  func testAVLWindowsMatchReferenceThroughMixedMutations() {
    let order = DirectoryOrder<Int>()
    order.replace(with: Array(0..<1000).reversed())
    var reference = Set(0..<1000)
    var seed: UInt64 = 42
    for iteration in 0..<3000 {
      seed = seed &* 6364136223846793005 &+ 1
      let value = Int(seed % 1500)
      if seed & 4 == 0 { order.remove(value); reference.remove(value) }
      else { order.insert(value); reference.insert(value) }
      if iteration % 31 == 0 {
        let sorted = reference.sorted()
        XCTAssertEqual(order.count, sorted.count)
        XCTAssertEqual(order.first, sorted.first)
        for offset in [0, 1, 20, 200, 1400] {
          XCTAssertEqual(order.window(offset: offset, limit: 17), Array(sorted.dropFirst(offset).prefix(17)))
        }
      }
    }
    for value in reference { order.remove(value) }
    XCTAssertEqual(order.count, 0)
    XCTAssertNil(order.first)
  }
}
