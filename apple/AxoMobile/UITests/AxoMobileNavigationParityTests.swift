import XCTest

/// The navigation slice uses its own simulator and preview account, never an owned physical device.
final class AxoMobileNavigationParityTests: XCTestCase {
  @MainActor
  func testSidebarHasOneAskAxoAndOneSessionsGroup() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_MENU": "1", "AXO_PHONE_PREVIEW_METADATA": "1"]
    app.launch()
    XCTAssertTrue(app.buttons["Ask Axo"].waitForExistence(timeout: 20))
    XCTAssertEqual(app.buttons.matching(identifier: "Ask Axo").count, 1)
    XCTAssertTrue(app.buttons["chat-group-sessions"].exists)
    XCTAssertEqual(app.buttons.matching(identifier: "Sessions").count, 1, "The directory action must not collide with its foldable group")
    XCTAssertFalse(app.buttons["chat-group-active"].exists)
    XCTAssertFalse(app.buttons["chat-group-earlier"].exists)
    XCTAssertFalse(app.buttons["Cloud session"].exists)
    let described = app.buttons["Fix the sidebar spacing"]
    XCTAssertTrue(described.exists)
    XCTAssertTrue((described.value as? String)?.contains("Bring iOS up to date") == true)
  }

  @MainActor
  func testWorkspaceCloseAndReopenPreserveDraftAndConversation() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .landscapeLeft
    defer { XCUIDevice.shared.orientation = .portrait }
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2", "AXO_PHONE_PREVIEW_COORDINATOR": "1"]
    app.launch()
    let close = app.buttons["project-workspace-close"]
    XCTAssertTrue(close.waitForExistence(timeout: 20), "Wide iPad project detail opens its workspace rail")
    let title = app.staticTexts["conversation-title"]
    XCTAssertEqual(title.label, "Fix the sidebar spacing")
    let editor = app.textViews["composer"]
    XCTAssertTrue(editor.exists)
    editor.tapWhereItIs()
    editor.typeText("Preserve the project draft")
    close.tapWhereItIs()
    XCTAssertTrue(close.waitForNonExistence(timeout: 5))
    XCTAssertEqual(editor.value as? String, "Preserve the project draft")
    app.buttons["project-workspace-toggle"].tapWhereItIs()
    XCTAssertTrue(close.waitForExistence(timeout: 5))
    XCTAssertEqual(editor.value as? String, "Preserve the project draft")
    XCTAssertEqual(title.label, "Fix the sidebar spacing")
    XCTAssertEqual(app.sheets.count, 0)
    XCTAssertTrue(app.buttons["Project settings"].exists)
    XCTAssertTrue(app.textFields["Search workspace sessions"].exists)
  }

  @MainActor
  func testProjectEditorOffersExtendedIconsEmojiAndRoleDefaults() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_MENU": "1"]
    app.launch()
    let projects = app.buttons["Projects"]
    XCTAssertTrue(projects.waitForExistence(timeout: 20))
    projects.tapWhereItIs()
    let newProject = app.buttons["new-project"]
    XCTAssertTrue(newProject.waitForExistence(timeout: 10))
    newProject.tapWhereItIs()
    XCTAssertTrue(app.textFields["project-name"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.textFields["project-emoji"].exists)
    XCTAssertTrue(app.buttons["project-symbol-picker"].exists)
    XCTAssertTrue(app.buttons["project-coordinator-harness"].exists)
    XCTAssertTrue(app.buttons["project-sessions-harness"].exists)
    XCTAssertTrue(app.staticTexts["Applies when starting a new session. Existing sessions keep their settings."].exists)
  }
}
