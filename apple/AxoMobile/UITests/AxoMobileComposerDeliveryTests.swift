import XCTest

final class AxoMobileComposerDeliveryTests: XCTestCase {
  @MainActor
  private func launch(chat: Int? = nil, projects: Bool = false) -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1"]
    if let chat { app.launchEnvironment["AXO_PHONE_PREVIEW_CHAT"] = String(chat) }
    if projects { app.launchEnvironment["AXO_PHONE_PREVIEW_PROJECTS"] = "1" }
    app.launch()
    XCTAssertTrue(app.textViews["composer"].waitForExistence(timeout: 15))
    return app
  }

  @MainActor
  func testOfflineEditorAlwaysAcceptsTypingWhileSendRemainsDisabled() {
    let app = launch(chat: 5)
    let editor = app.textViews["composer"]
    editor.tapWhereItIs()
    editor.typeText("Keep writing offline")
    XCTAssertEqual(editor.value as? String, "Keep writing offline")
    XCTAssertFalse(app.buttons["send-message"].isEnabled)
    editor.typeText(" without losing focus")
    XCTAssertEqual(editor.value as? String, "Keep writing offline without losing focus")
    XCTAssertTrue(app.keyboards.firstMatch.exists)
  }

  @MainActor
  func testSendingAnExistingMessageKeepsTheKeyboardForTheNextDraft() {
    let app = launch(chat: 1)
    let editor = app.textViews["composer"]
    editor.tapWhereItIs()
    editor.typeText("First message")
    let send = app.buttons["send-message"]
    XCTAssertTrue(send.isEnabled)
    send.tapWhereItIs()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    // No second tap: Send must not resign first responder.
    editor.typeText("Second message")
    XCTAssertEqual(editor.value as? String, "Second message")
  }

  @MainActor
  func testBindingCreatedSessionKeepsKeyboardAndNextDraft() {
    let app = launch(projects: true)
    let editor = app.textViews["composer"]
    editor.tapWhereItIs()
    editor.typeText("Create with the first message")
    app.buttons["send-message"].tapWhereItIs()
    let title = app.staticTexts["conversation-title"]
    let created = NSPredicate(format: "label == %@", "Project chat 1")
    XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: created, object: title)], timeout: 10), .completed)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    editor.typeText("Keep typing in the created session")
    XCTAssertEqual(editor.value as? String, "Keep typing in the created session")
  }
}
