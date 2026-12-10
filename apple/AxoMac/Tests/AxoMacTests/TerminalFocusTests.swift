import XCTest

@testable import AxoMac

@MainActor
final class TerminalFocusTests: XCTestCase {
  // axo (400) ← login shell (300) ← Ghostty (200) ← launchd (1)
  private let parents: [pid_t: pid_t] = [400: 300, 300: 200, 200: 1]

  func testTheWindowBelongsToTheNearestAncestorThatIsAnApplication() {
    let app = TerminalFocus.application(
      owning: 400, parent: { self.parents[$0] }, application: { $0 == 200 ? "Ghostty" : nil })
    XCTAssertEqual(app, "Ghostty")
  }

  func testNoApplicationBeforeLaunchdMeansNoWindowToFocus() {
    XCTAssertNil(
      TerminalFocus.application(
        owning: 400, parent: { self.parents[$0] }, application: { $0 == 1 ? "launchd" : nil }))
    XCTAssertNil(
      TerminalFocus.application(owning: 400, parent: { _ in nil }, application: { _ in nil as String? }))
  }

  func testALoopingOrEndlessAncestryStops() {
    XCTAssertNil(
      TerminalFocus.application(owning: 400, parent: { $0 }, application: { _ in nil as String? }))
    var asked = 0
    XCTAssertNil(
      TerminalFocus.application(
        owning: 9_000, parent: { asked += 1; return $0 + 1 }, application: { _ in nil as String? }))
    XCTAssertLessThanOrEqual(asked, TerminalFocus.maxAncestry)
  }

  func testThisProcessHasARealParent() {
    XCTAssertEqual(TerminalFocus.parent(of: getpid()), getppid())
  }
}
