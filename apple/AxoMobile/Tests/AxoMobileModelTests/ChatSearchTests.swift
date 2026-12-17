import AxoProtocol
import Foundation
import XCTest
@testable import AxoMobileModel

final class ChatSearchTests: XCTestCase {
  func testFuzzyTitleAndFolderSubsequencesAndActivityTies() {
    let hostID = UUID()
    let sessions = [
      RemoteSession(hostId: hostID, sessionId: .fixture(1), folderName: "axo", name: "database migration", lastMessageAt: 10),
      RemoteSession(hostId: hostID, sessionId: .fixture(2), folderName: "axo", name: "database migration", lastMessageAt: 30),
      RemoteSession(hostId: hostID, sessionId: .fixture(3), folderName: "database migration", name: "Other", lastMessageAt: 100),
      RemoteSession(hostId: hostID, sessionId: .fixture(4), name: "database migration", hasAgent: false, lastMessageAt: 200),
    ]
    let host = RemoteHost(ClientHost(hostId: hostID, hostGeneration: UUID(), label: "Studio", online: true), sessions: sessions)
    let byID = ChatSearch.matches(sessions[2].sessionId.rawValue, hosts: [host], sessionsOf: { _ in sessions })
    XCTAssertEqual(byID.map(\.session.sessionId), [.fixture(3)])
    let matches = ChatSearch.matches("dbmig", hosts: [host], sessionsOf: { _ in sessions })
    XCTAssertEqual(matches.map(\.session.sessionId), [.fixture(2), .fixture(1), .fixture(3)])
    XCTAssertEqual(ChatSearch.matches("", hosts: [host], sessionsOf: { _ in sessions }).map(\.session.sessionId),
                   [.fixture(3), .fixture(2), .fixture(1)])
    XCTAssertTrue(ChatSearch.matches("zzzzzz", hosts: [host], sessionsOf: { _ in sessions }).isEmpty)
  }

  func testRequestsAndRunsShareOneMarkerAndOfflineHostsDoNotKeepSpinning() throws {
    func entry(online: Bool, status: RemoteSessionStatus) throws -> ChatMenuEntry {
      let host = RemoteHost(ClientHost(hostId: UUID(), hostGeneration: UUID(), label: "Studio", online: online), sessions: [])
      return try XCTUnwrap(ChatMenu.recent(hosts: [host]) {
        [RemoteSession(hostId: $0.hostId, sessionId: .fixture(1), status: status)]
      }.first)
    }
    let asked = MobileSessionActivity(entry: try entry(online: true, status: .working), pending: true, running: false)
    XCTAssertTrue(asked.working && asked.needsAttention)
    let offline = MobileSessionActivity(entry: try entry(online: false, status: .working), pending: false, running: true)
    XCTAssertFalse(offline.working || offline.needsAttention)
    let stopped = MobileSessionActivity(entry: try entry(online: true, status: .unavailable), pending: false, running: true)
    XCTAssertTrue(stopped.stopped && !stopped.working)
  }

  func testProjectQualifiersIncludeExactNamesAndCombineWithFuzzyWordsAcrossMachines() {
    let studio = RemoteHost(ClientHost(hostId: UUID(), hostGeneration: UUID(), label: "Studio", online: true), sessions: [])
    let laptop = RemoteHost(ClientHost(hostId: UUID(), hostGeneration: UUID(), label: "Laptop", online: true), sessions: [])
    let project = AccountProject(name: "Spock DST")
    let other = AccountProject(name: "none")
    let hosts = [studio, laptop]
    let entries = ChatMenu.recent(hosts: hosts) { host in
      [RemoteSession(hostId: host.hostId, sessionId: .fixture(1), name: "Timer replay"),
       RemoteSession(hostId: host.hostId, sessionId: .fixture(2), name: "Runtime")]
    }
    func search(_ query: String, loaded: Bool = true, standalone: Bool = false) -> [ChatMenuEntry] {
      SessionQuery(query).matches(in: entries, projectsLoaded: loaded, standalone: standalone) { ref in
        guard ref.hostId == laptop.hostId else { return nil }
        return ref.sessionId == .fixture(1) ? project : other
      }
    }
    XCTAssertEqual(search("project:none").map(\.host.hostId), [studio.hostId, studio.hostId])
    XCTAssertEqual(search("project:\"none\"").map(\.session.sessionId), [.fixture(2)])
    XCTAssertEqual(search("tmrp PROJECT:\"spock dst\"").map(\.host.hostId), [laptop.hostId])
    XCTAssertEqual(search("project:“spock dst”").map(\.host.hostId), [laptop.hostId])
    XCTAssertEqual(search("project:none project:\"Spock DST\"").count, 3)
    XCTAssertEqual(search("project:spock").count, 0)
    XCTAssertEqual(search("project:none", loaded: false).count, 0)
    XCTAssertEqual(search("", loaded: false, standalone: true).count, 0)
    XCTAssertEqual(search("", standalone: true).count, 2)
    XCTAssertEqual(search("project:\"spock dst\"", standalone: true).count, 1)
    XCTAssertEqual(search("").count, 4)
  }
}
