import AppKit
import XCTest

/// Use Axo's real packaged icon in snapshots, not XCTest's generic document icon. No running
/// application's icon, Dock state or settings are changed to render a fixture.
enum AppFixtureArtwork {
  static func icon() throws -> NSImage {
    let environment = ProcessInfo.processInfo.environment
    var paths: [String] = []
    if let configured = environment["AXO_TEST_APP_ICON"], !configured.isEmpty {
      paths.append(configured)
    }
    let repoRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    paths.append(repoRoot.appendingPathComponent("assets/macos/AppIcon.icns").path)
    let path = try XCTUnwrap(paths.first { FileManager.default.fileExists(atPath: $0) })
    return try XCTUnwrap(NSImage(contentsOfFile: path))
  }
}
