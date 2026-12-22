import XCTest

final class AxoMobileMetadataTests: XCTestCase {
  @MainActor
  private func openChatInfo(_ app: XCUIApplication) {
    XCTAssertTrue(app.staticTexts["conversation-title"].waitForExistence(timeout: 10))
    if app.buttons["Chat info"].exists {
      app.buttons["Chat info"].tapWhereItIs()
    } else {
      let readiness = app.descendants(matching: .any)["layer-readiness"].firstMatch
      for _ in 0..<3 where readiness.value as? String != "2:ready" {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.45)).press(
          forDuration: 0.02, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: 0.45)),
          withVelocity: XCUIGestureVelocity(1200), thenHoldForDuration: 0)
      }
      XCTAssertEqual(readiness.value as? String, "2:ready")
    }
  }

  @MainActor
  func testCompactHeaderKeepsMetadataButSidebarRowsStaySingleLine() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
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
    XCTAssertLessThanOrEqual(row.frame.height, 40, "Sidebar descriptions must not add another line")
    row.tapWhereItIs()
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Fix the sidebar spacing")
  }

  @MainActor
  func testWorkingAndIdleRowsShowTheirLifecycleElapsedDuration() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2",
      "AXO_PHONE_PREVIEW_STATUS_CLOCK": "1", "AXO_PHONE_PREVIEW_METADATA": "1"]
    app.launch()
    XCTAssertTrue(app.staticTexts["conversation-title"].waitForExistence(timeout: 10))
    app.buttons["Chats menu"].tapWhereItIs()
    let working = app.buttons["Ship the remote Workbench"]
    let idle = app.buttons["Fix the sidebar spacing"]
    XCTAssertTrue(working.waitForExistence(timeout: 8))
    XCTAssertTrue((working.value as? String)?.contains("Working for 2m") == true, working.value as? String ?? "")
    XCTAssertTrue((idle.value as? String)?.contains("Idle for 2m") == true, idle.value as? String ?? "")
    XCTAssertLessThanOrEqual(working.frame.height, 40)
    XCTAssertLessThanOrEqual(idle.frame.height, 40)
  }

  @MainActor
  func testChatInfoShowsFullContextAndCopyableAgentIdentity() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2",
      "AXO_PHONE_PREVIEW_METADATA": "1"]
    app.launch()
    openChatInfo(app)
    let purpose = app.descendants(matching: .any)["session-info-purpose"].firstMatch
    let progress = app.descendants(matching: .any)["session-info-current-status"].firstMatch
    XCTAssertTrue(purpose.waitForExistence(timeout: 8))
    XCTAssertTrue(purpose.label.contains("Purpose"))
    XCTAssertTrue(purpose.label.contains("Bring iOS up to date"))
    XCTAssertTrue(progress.label.contains("Current status"))
    XCTAssertTrue(progress.label.contains("Checking compact layouts"))
    let agent = app.descendants(matching: .any)["session-info-agent"].firstMatch
    XCTAssertTrue(agent.exists)
    XCTAssertTrue(agent.label.contains("Agent"))
    XCTAssertTrue(agent.label.contains("Pi"))
    let agentScreenshot = XCTAttachment(screenshot: app.screenshot())
    agentScreenshot.name = "chat-info-agent"
    agentScreenshot.lifetime = .keepAlways
    add(agentScreenshot)
    let panel = app.scrollViews["session-info"]
    let copy = app.buttons["copy-agent-id"]
    for _ in 0..<5 where !copy.isHittable { panel.swipeUp() }
    XCTAssertTrue(copy.isHittable)
    let identity = app.staticTexts["session-info-agent-id"]
    XCTAssertTrue(identity.label.contains(":"))
    XCTAssertTrue(identity.label.hasSuffix("00000002-0000-4000-8000-000000000002"))
    XCTAssertEqual(copy.label, "Copy Agent ID")
    copy.tapWhereItIs()
    XCTAssertEqual(copy.label, "Copied Agent ID")
    let screenshot = XCTAttachment(screenshot: app.screenshot())
    screenshot.name = "chat-info-agent-metadata"
    screenshot.lifetime = .keepAlways
    add(screenshot)
  }

  @MainActor
  func testChatInfoHidesAbsentPurposeAndCurrentStatus() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "1"]
    app.launch()
    openChatInfo(app)
    XCTAssertTrue(app.scrollViews["session-info"].waitForExistence(timeout: 8))
    XCTAssertFalse(app.descendants(matching: .any)["session-info-purpose"].firstMatch.exists)
    XCTAssertFalse(app.descendants(matching: .any)["session-info-current-status"].firstMatch.exists)
    let agent = app.descendants(matching: .any)["session-info-agent"].firstMatch
    XCTAssertTrue(agent.exists)
    XCTAssertTrue(agent.label.contains("Unknown"))
  }

  @MainActor
  func testProjectSessionListShowsMetadataBesideCoordinatorIdentity() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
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
