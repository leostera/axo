import Foundation
import XCTest

@testable import AxoProtocol

final class ActivityTests: XCTestCase {
  func testCallRecordKeepsInputAndFractionalTime() throws {
    let data = Data(#"{"callId":"c1","at":"2026-12-22T10:00:00.123Z","service":"mcpfs:linear","tool":"search_issues","durationMs":120,"outcome":"ok","error":null,"input":{"query":"sidebar"}}"#.utf8)
    let record = try JSONDecoder().decode(CallRecord.self, from: data)
    XCTAssertEqual(record.input["query"]?.stringValue, "sidebar")
    XCTAssertNotNil(record.date)
    XCTAssertEqual(record.durationMs, 120)
    XCTAssertEqual(record.outcome, .ok)
    XCTAssertEqual(record.id, "c1")
  }

  func testNewOutcomesRemainVisibleWithSafeDefaults() throws {
    let data = Data(#"{"callId":"c2","at":"2026-12-22T10:00:00Z","service":"notify","tool":"send","outcome":"future"}"#.utf8)
    let record = try JSONDecoder().decode(CallRecord.self, from: data)
    XCTAssertEqual(record.outcome, .unknown)
    XCTAssertEqual(record.input, .null)
    XCTAssertEqual(record.durationMs, 0)
    XCTAssertNotNil(record.date)
  }

  func testIntegrityReportKeepsServerVerdict() throws {
    let data = Data(#"{"verified":false,"events":2,"head":null,"reason":"record missing"}"#.utf8)
    XCTAssertEqual(try JSONDecoder().decode(CallLogIntegrity.self, from: data),
      CallLogIntegrity(verified: false, events: 2, reason: "record missing"))
  }
}
