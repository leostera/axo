import Foundation
import XCTest

/// axod's LaunchAgent: its children are the user's shells and Pi, so launchd must not run them
/// at background priority.
final class LaunchAgentPlistTests: XCTestCase {
  private func launchAgent() throws -> [String: Any] {
    let path: String
    if let configured = ProcessInfo.processInfo.environment["AXO_LAUNCH_AGENT_PLIST"], !configured.isEmpty {
      path = configured
    } else {
      path = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .appendingPathComponent("Resources/dev.leostera.axo.axod.plist").path
    }
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    return try XCTUnwrap(
      PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
  }

  func testShellsAndPiRunWithInteractivePriority() throws {
    XCTAssertEqual(try launchAgent()["ProcessType"] as? String, "Interactive")
  }
}
