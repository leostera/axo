import AxoProtocol
import XCTest

@testable import AxoMac

@MainActor
final class SessionsModelTests: XCTestCase {
  private nonisolated func session(_ id: SessionID, lastMessageAt: Int64? = nil, createdAt: Int64? = nil)
    -> TerminalSession
  {
    TerminalSession(
      id: id, folder: "/tmp", shells: [], lastMessageAt: lastMessageAt, createdAt: createdAt)
  }

  func testRecentFirstOrdersByLatestActivityThenCreation() {
    let ordered = SessionsModel.recentFirst([
      session(1, createdAt: 10),
      session(2, lastMessageAt: 50, createdAt: 1),
      session(3, createdAt: 40),
      session(4, lastMessageAt: 20, createdAt: 30),
    ])
    XCTAssertEqual(ordered.map(\.id), [2, 3, 4, 1])
  }

  func testEventsUpsertAndRemoveSessionsAndLagAsksForAResync() async {
    let model = SessionsModel(client: nil)
    var applied = await model.apply(.sessionSnapshot(session(1, createdAt: 1)))
    XCTAssertTrue(applied)
    applied = await model.apply(.sessionSnapshot(session(2, lastMessageAt: 9)))
    XCTAssertTrue(applied)
    XCTAssertEqual(model.sessions.map(\.id), [2, 1])
    applied = await model.apply(.sessionRemoved(sessionID: 1))
    XCTAssertTrue(applied)
    applied = await model.apply(.sessionRemoved(sessionID: 7))
    XCTAssertTrue(applied, "an unknown Session is ignored")
    XCTAssertEqual(model.sessions.map(\.id), [2])
    applied = await model.apply(.sessionFocus(sessionID: 2))
    XCTAssertTrue(applied, "focus never moves anything here")
    applied = await model.apply(.subscriptionLagged)
    XCTAssertFalse(applied, "a lagged stream asks for a resubscription")
  }

  func testResynchronizingWithoutADaemonReportsWhy() async {
    let model = SessionsModel(client: nil, clientError: "no socket")
    do {
      try await model.resynchronize()
      XCTFail("expected an error")
    } catch {
      XCTAssertEqual(error.localizedDescription, "no socket")
    }
  }
}
