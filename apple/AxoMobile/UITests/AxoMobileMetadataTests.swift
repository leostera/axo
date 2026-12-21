import XCTest

final class AxoMobileMetadataTests: XCTestCase {
  @MainActor
  func testCompactHeaderAndSidebarExposePurposeAndProgressWithoutReplacingTitle() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2",
      "AXO_PHONE_PREVIEW_METADATA": "1"]
    app.launch()
    XCTAssertTrue(app.staticTexts["conversation-title"].waitForExistence(timeout: 10))
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Fix the sidebar spacing")
    XCTAssertEqual(app.staticTexts["session-purpose"].firstMatch.label, "Purpose: Bring iOS up to date")
    XCTAssertEqual(app.staticTexts["session-status-text"].firstMatch.label, "Progress: Checking compact layouts")
    let purpose = app.staticTexts["session-purpose"].firstMatch.frame
    let progress = app.staticTexts["session-status-text"].firstMatch.frame
    XCTAssertEqual(purpose.midY, progress.midY, accuracy: 1, "Purpose and progress share one compact line")
    XCTAssertLessThan(purpose.height, 25)
    XCTAssertLessThan(progress.height, 25)
    XCTAssertLessThan(progress.maxY, app.textViews["composer"].frame.minY)

    let sidebar = app.buttons["Chats menu"]
    if sidebar.exists { sidebar.tapWhereItIs() }
    let row = app.buttons["Fix the sidebar spacing"]
    XCTAssertTrue(row.waitForExistence(timeout: 8))
    XCTAssertTrue((row.value as? String)?.contains("Purpose: Bring iOS up to date") == true)
    XCTAssertTrue((row.value as? String)?.contains("Progress: Checking compact layouts") == true)
    XCTAssertLessThan(row.frame.height, 100, "Metadata stays compact")
    row.tapWhereItIs()
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Fix the sidebar spacing")
  }

  @MainActor
  func testProjectSessionListShowsMetadataBesideCoordinatorIdentity() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2",
      "AXO_PHONE_PREVIEW_COORDINATOR": "1", "AXO_PHONE_PREVIEW_METADATA": "1"]
    app.launch()
    let sessions = app.buttons["Sessions in Axo"]
    XCTAssertTrue(sessions.waitForExistence(timeout: 10))
    sessions.tapWhereItIs()
    let coordinator = app.buttons.matching(identifier: "directory-session-row").element(boundBy: 0)
    XCTAssertTrue(coordinator.waitForExistence(timeout: 8))
    XCTAssertTrue(coordinator.label.contains("Fix the sidebar spacing"))
    XCTAssertTrue(coordinator.label.contains("Bring iOS up to date"))
    XCTAssertTrue(coordinator.label.contains("Checking compact layouts"))
    XCTAssertTrue(coordinator.label.contains("Coordinator"))
  }
}
