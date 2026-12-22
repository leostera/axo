import AxoProtocol
import Foundation
import XCTest
@testable import AxoMobileModel

final class PolishSliceTests: XCTestCase {
  private let host = UUID()

  func testStatusClockDecodesAbsentNullSecondsAndFractionalSecondsThroughBothAPIs() throws {
    let prefix = #""hostId":"\#(host)","sessionId":"\#((1 as SessionID).rawValue)","status":"working""#
    for value in [nil, "null", #""2026-12-22T01:00:00Z""#, #""2026-12-22T01:00:00.125Z""#] as [String?] {
      let clock = value.map { #", "statusChangedAt":\#($0)"# } ?? ""
      let remote = try JSONDecoder().decode(RemoteSession.self, from: Data(
        #"{\#(prefix),"shells":[],"updatedAt":"2026-12-22T02:00:00Z"\#(clock)}"#.utf8))
      let listed = try JSONDecoder().decode(ClientSession.self, from: Data(
        #"{\#(prefix),"head":0,"metadata":{"hasAgent":true,"archived":false}\#(clock)}"#.utf8))
      XCTAssertEqual(remote.statusChangedAt, RemoteSession(listed).statusChangedAt)
      if value == nil || value == "null" { XCTAssertNil(remote.statusChangedAt) }
      else {
        let expected = try Date("2026-12-22T01:00:00Z", strategy: .iso8601)
        XCTAssertEqual(try XCTUnwrap(remote.statusChangedAt).timeIntervalSince(expected),
          value?.contains(".125") == true ? 0.125 : 0, accuracy: 0.001)
      }
    }
    XCTAssertNil(RemoteSession(hostId: host, sessionId: 1).statusChangedAt)
  }

  func testWorkingAndIdleUseStatusClockNotLastMessageAndFallBackToSnapshotClock() throws {
    let changed = try Date("2026-12-22T01:00:00Z", strategy: .iso8601)
    for status in [RemoteSessionStatus.working, .starting, .ready] {
      let session = RemoteSession(hostId: host, sessionId: 1, status: status,
        updatedAt: "2026-12-22T02:00:00Z", lastMessageAt: 1, statusChangedAt: changed)
      XCTAssertEqual(SessionStatusDuration.since(session), changed)
      XCTAssertEqual(SessionStatusDuration.text(since: try XCTUnwrap(SessionStatusDuration.since(session)),
        now: changed.addingTimeInterval(125)), "2m")
      let legacy = RemoteSession(hostId: host, sessionId: 1, status: status, updatedAt: "2026-12-22T01:00:00.000Z")
      XCTAssertEqual(SessionStatusDuration.since(legacy), changed)
    }
    for status in [RemoteSessionStatus.needsAttention, .unavailable] {
      XCTAssertNil(SessionStatusDuration.since(RemoteSession(hostId: host, sessionId: 1,
        status: status, statusChangedAt: changed)))
    }
    XCTAssertNil(SessionStatusDuration.since(RemoteSession(hostId: host, sessionId: 1, updatedAt: "not a date")))
    XCTAssertEqual(SessionStatusDuration.description(since: changed, now: changed, working: true), "Working for <1m")
    XCTAssertEqual(SessionStatusDuration.description(since: changed, now: changed.addingTimeInterval(125), working: false), "Idle for 2m")
    for (seconds, expected) in [(-1, "now"), (0, "now"), (59, "now"), (60, "1m"), (3_661, "1h"), (90_000, "1d"), (604_800, "1w")] {
      XCTAssertEqual(SessionStatusDuration.text(since: changed, now: changed.addingTimeInterval(Double(seconds))), expected)
    }
  }

  func testSemanticToolSymbolsAcrossLocalFunctionsAndMCPNamespaces() {
    let samples = [
      "projects_get": "folder", "agents_create": "square.and.pencil", "start_agent": "square.and.pencil",
      "agents_prompt": "list.bullet.rectangle", "sessions_read": "list.bullet.rectangle",
      "apps_tools_call": "square.grid.2x2", "hosts_list": "desktopcomputer", "windows_list": "laptopcomputer",
      "computer_act": "laptopcomputer", "screen_capture": "laptopcomputer", "elicitation_create": "questionmark.bubble",
      "timers_create": "clock.arrow.circlepath", "schedule_list": "clock.arrow.circlepath", "files_upload_prepare": "doc.text",
      "read": "doc.text", "write": "doc.text", "web_search": "magnifyingglass", "search": "magnifyingglass",
      "grep": "magnifyingglass", "find": "magnifyingglass", "mail": "envelope", "clankmail": "envelope",
      "terminals_write": "terminal", "bash": "terminal", "shell": "terminal", "codemode": "chevron.left.forwardslash.chevron.right",
      "mcpScript": "chevron.left.forwardslash.chevron.right", "edit": "pencil", "unknown_tool": "wrench",
    ]
    for (name, symbol) in samples {
      for raw in [name, "functions." + name, "mcp__axo__" + name, "functions.mcp__axo__" + name] {
        XCTAssertEqual(ToolSymbol.name(for: raw), symbol, raw)
      }
    }
    XCTAssertEqual(ToolSymbol.name(for: "mcp__clankmail__replyAll"), "envelope")
    XCTAssertEqual(ToolSymbol.name(for: "functions.mcp__clankmail__sendMail"), "envelope")
    XCTAssertEqual(ToolSymbol.name(for: "apps_tools_search"), "square.grid.2x2", "Family identity takes precedence, as on Web")
  }

  func testOnlyLeftSidebarRowsDropRenderedDescriptionsAndKeepFixedSingleLineGeometry() throws {
    let mobile = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    func source(_ name: String) throws -> String {
      try String(contentsOf: mobile.appendingPathComponent("Sources/AxoMobile/\(name).swift"), encoding: .utf8)
    }
    let sidebar = try source("WorkbenchView")
    let row = try XCTUnwrap(sidebar.components(separatedBy: "private struct SessionRow: View {").last)
      .components(separatedBy: "extension ClientID")[0]
    XCTAssertFalse(row.contains("SessionDetails("))
    XCTAssertFalse(row.contains("entry.session.purpose != nil"))
    XCTAssertTrue(row.contains(".frame(minHeight: MenuLayout.rowHeight)"))
    XCTAssertTrue(row.contains(".lineLimit(1)"))
    XCTAssertTrue(row.contains("SessionStatusDuration.since(entry.session)"))
    XCTAssertTrue(row.contains("SessionMarker("))
    for file in ["MobileSessionDirectory", "MobileProjectBreadcrumb"] {
      XCTAssertTrue(try source(file).contains("wrap: true"), file)
    }
    XCTAssertTrue(try source("SessionInfoPanel").contains("session-info-purpose"))
    for file in ["WorkbenchView", "MobileSessionDirectory", "MobileProjectBreadcrumb", "SessionSearchView", "SessionInfoPanel"] {
      XCTAssertTrue(try source(file).contains("SessionElapsedTime(session:"), file)
    }
    XCTAssertTrue(try source("SessionElapsedTime").contains("by: 30"))
    XCTAssertTrue(try source("ConversationList").contains("feed.visibleItems"))
    XCTAssertTrue(try source("ToolTranscriptView").contains("ToolSymbol.name(for: tool.name)"))
  }
}
