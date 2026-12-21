import AxoMobileModel
import Foundation
import XCTest

/// SwiftPM cannot import the iOS-only views. Keep their cross-slice wiring under regression
/// coverage here; simulator tests exercise the rendered controls and model tests their behavior.
final class CrossSliceIntegrationTests: XCTestCase {
  private func viewSource(_ name: String) throws -> String {
    let mobile = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    return try String(contentsOf: mobile.appendingPathComponent("Sources/AxoMobile/\(name).swift"), encoding: .utf8)
  }

  func testBothChatInfoPresentationsReceiveMetadataWithoutMaterializingSessions() throws {
    let source = try viewSource("WorkbenchView")
    let callsites = source.components(separatedBy: "\n").filter { $0.contains("SessionInfoPanel(") }
    XCTAssertEqual(callsites.count, 2)
    XCTAssertTrue(callsites.allSatisfy { $0.contains("hosts: workbench.hosts.metadata") })
    XCTAssertFalse(callsites.contains { $0.contains("hosts: workbench.hosts.hosts") })
  }

  func testShelfAndPickerUseTheSharedCustomProjectIcon() throws {
    for name in ["NewSessionShelfView", "ProjectPickerSheet"] {
      let source = try viewSource(name)
      XCTAssertTrue(source.contains("ProjectIcon(project: project)"), name)
      XCTAssertFalse(source.contains("project.icon.symbol"), name)
      XCTAssertFalse(source.contains("selectedProject?.icon.symbol"), name)
    }
  }

  func testSidebarReusesThePendingRequestsBellSemantics() throws {
    let source = try viewSource("WorkbenchView")
    XCTAssertTrue(source.contains("RequestsBell(phone: workbench, open: { showingRequests = true }, showsLabel: true)"))
    XCTAssertFalse(source.contains("navRow(\"Requests\""))
    let bell = try viewSource("ElicitationInbox")
    XCTAssertTrue(bell.contains(".disabled(count == 0)"))
    XCTAssertTrue(bell.contains("Color.orange"))
    XCTAssertTrue(bell.contains(".background(.red"))
    XCTAssertTrue(bell.contains(".accessibilityIdentifier(\"elicitation-bell\")"))
    XCTAssertTrue(bell.contains(#".accessibilityLabel("Requests, \(count) pending")"#))
  }

  func testChatsSettingsUsesSessionsFoldAndPreservesSortStorageKeys() throws {
    let source = try viewSource("SettingsView")
    XCTAssertTrue(source.contains("$preferences.settings.sessionsCollapsed"))
    XCTAssertTrue(source.contains("$preferences.settings.earlierOrder"))
    XCTAssertTrue(source.contains("$preferences.settings.earlierCap"))
    XCTAssertTrue(source.contains("Label(\"Sessions\""))
    XCTAssertFalse(source.contains("$preferences.settings.earlierCollapsed"))
    XCTAssertFalse(source.contains("$preferences.settings.activeOrder"))
    XCTAssertFalse(source.contains("Fold Earlier"))
    var settings = ChatGroupingSettings(storedValue: Data(#"{"earlierCollapsed":true,"earlierOrder":"name","earlierCap":50}"#.utf8))
    XCTAssertFalse(settings.sessionsCollapsed)
    XCTAssertEqual(settings.earlierOrder, .name)
    XCTAssertEqual(settings.earlierCap, 50)
    settings.sessionsCollapsed = true
    XCTAssertTrue(ChatGroupingSettings(storedValue: settings.storedValue).sessionsCollapsed)
  }
}
