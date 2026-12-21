import XCTest

final class AxoMobileNewSessionShelfTests: XCTestCase {
  @MainActor
  private func launch(existing: Bool = false) -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_COORDINATOR": "1",
      "AXO_PHONE_PREVIEW_PROJECTS": "1"]
    if existing { app.launchEnvironment["AXO_PHONE_PREVIEW_CHAT"] = "2" }
    app.launch()
    XCTAssertTrue(app.textViews["composer"].waitForExistence(timeout: 15))
    return app
  }

  @MainActor
  func testShelfIsAboveEditorAndProjectSearchKeepsDraft() {
    let app = launch()
    let editor = app.textViews["composer"]
    let projectPicker = app.buttons["draft-project-picker"]
    XCTAssertTrue(projectPicker.waitForExistence(timeout: 8))
    XCTAssertLessThan(projectPicker.frame.midY, editor.frame.midY)
    XCTAssertTrue(app.buttons["host-picker"].exists)
    editor.tapWhereItIs()
    editor.typeText("Keep this first message")
    projectPicker.tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Choose project"].waitForExistence(timeout: 5))
    let search = app.searchFields["Search projects"]
    XCTAssertTrue(search.waitForExistence(timeout: 5))
    search.tapWhereItIs()
    search.typeText("not-a-project")
    XCTAssertTrue(app.staticTexts["No projects found"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["draft-new-project"].exists)
    app.buttons["draft-no-project"].tapWhereItIs()
    XCTAssertEqual(editor.value as? String, "Keep this first message")
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "New chat")
  }

  @MainActor
  func testChoosingAndRemovingProjectPreservesEditor() {
    let app = launch()
    let picker = app.buttons["draft-project-picker"]
    XCTAssertTrue(picker.waitForExistence(timeout: 8))
    picker.tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Choose project"].waitForExistence(timeout: 5))
    let project = app.buttons["Axo"]
    XCTAssertTrue(project.waitForExistence(timeout: 5))
    project.tapWhereItIs()
    XCTAssertTrue(app.buttons["Project: Axo"].waitForExistence(timeout: 5))
    picker.tapWhereItIs()
    app.buttons["draft-no-project"].tapWhereItIs()
    XCTAssertTrue(app.buttons["Project: Choose project"].waitForExistence(timeout: 5))
  }

  @MainActor
  func testCreatingProjectSelectsItWithoutSendingDraft() {
    let app = launch()
    let editor = app.textViews["composer"]
    editor.tapWhereItIs()
    editor.typeText("Keep while creating")
    app.buttons["draft-project-picker"].tapWhereItIs()
    app.buttons["draft-new-project"].tapWhereItIs()
    let name = app.textFields["project-name"]
    XCTAssertTrue(name.waitForExistence(timeout: 5))
    name.tapWhereItIs()
    name.typeText("Composer project")
    app.buttons["save-project"].tapWhereItIs()
    XCTAssertTrue(app.buttons["Project: Composer project"].waitForExistence(timeout: 8))
    XCTAssertEqual(editor.value as? String, "Keep while creating")
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "New chat")
  }

  @MainActor
  func testCreatedSessionsHaveNoDestinationShelf() {
    let app = launch(existing: true)
    XCTAssertFalse(app.buttons["draft-project-picker"].exists)
    XCTAssertFalse(app.descendants(matching: .any)["new-session-shelf"].exists)
  }
}
