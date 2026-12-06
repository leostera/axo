import XCTest
@testable import AxoMobileModel

final class AgentPageTests: XCTestCase {
  func testAStoredPageKeepsItsBoundsAndRejectsANonHttpsLink() {
    let hex = String(repeating: "ab", count: 32)
    let page = AgentPage.parse(.object([
      "webview": .number(1),
      "asset": .string("sha256:\(hex)"),
      "title": .string("Traffic"),
      "alt": .string("A graph"),
      "height": .number(320),
      "size": .number(42),
    ]))
    XCTAssertEqual(page?.hex, hex)
    XCTAssertEqual(page?.openURL.path, "/w/\(hex)")
    XCTAssertEqual(AgentPage.shownHeight(.greatestFiniteMagnitude, reserved: 320), 4_000)
    XCTAssertEqual(AgentPage.shownHeight(9_000, reserved: 320), 4_000)
    XCTAssertEqual(AgentPage.shownHeight(.nan, reserved: 320), 320)
    XCTAssertNil(AgentPage.openLink("javascript:alert(1)"))
    XCTAssertEqual(AgentPage.openLink("https://example.com/a")?.host, "example.com")
    XCTAssertNil(AgentPage.parse(.object(["webview": .number(1), "asset": .string("sha256:\(hex)")])))
  }
}
