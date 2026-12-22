import AxoProtocol
import XCTest

@testable import AxoMobileModel

final class ActivityPresentationTests: XCTestCase {
  func testTitlesMatchMcpfsAndAccountServices() {
    XCTAssertEqual(ActivityPresentation.title(record(service: "mcpfs:linear", tool: "search_issues")), "mcpfs (linear) · Search issues")
    for (service, title) in ["bash": "Terminal", "computer": "Computer use", "hosts": "Macs",
      "assets": "Assets", "notify": "Notifications", "ai": "Local AI", "mcpfs": "mcpfs"] {
      XCTAssertEqual(ActivityPresentation.title(record(service: service)), "\(title) · Run")
    }
    XCTAssertEqual(ActivityPresentation.title(record(service: "future")), "future · Run")
  }

  func testSummaryShowsCommandOrAccountThenValues() {
    let search = record(input: .object(["account": .string("work"), "query": .string("sidebar"), "limit": .number(10)]))
    XCTAssertEqual(ActivityPresentation.summary(search), "work · 10 · sidebar")
    let command = record(error: "exit 1", input: .object(["command": .string("git  status\n --short")]))
    XCTAssertEqual(ActivityPresentation.summary(command), "git status --short · exit 1")
  }

  func testSummaryBoundsInputAndErrorAndEncodesNestedValues() {
    XCTAssertEqual(ActivityPresentation.summary(record(input: .string(String(repeating: "a", count: 200)))).count, 100)
    XCTAssertEqual(ActivityPresentation.summary(record(error: String(repeating: "e", count: 200))).count, 80)
    XCTAssertEqual(ActivityPresentation.summary(record(input: .object(["nested": .object(["text": .string("a\"b")])]))), #"{"text":"a\"b"}"#)
    XCTAssertEqual(ActivityPresentation.summary(record()), "")
  }

  func testIntegrityEntryCounts() {
    XCTAssertEqual(ActivityPresentation.count(0, "entry", "entries"), "No entries")
    XCTAssertEqual(ActivityPresentation.count(1, "entry", "entries"), "1 entry")
    XCTAssertEqual(ActivityPresentation.count(2, "entry", "entries"), "2 entries")
  }

  private func record(service: String = "bash", tool: String = "run", error: String? = nil, input: JSONValue = .null) -> CallRecord {
    CallRecord(callId: "call", at: "", service: service, tool: tool, error: error, input: input)
  }
}
