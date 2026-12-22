import XCTest

/// A small branch family with real checkpoints and a saved read-only conversation.
@MainActor
final class AxoMobileBranchTests: XCTestCase {
  private func launch() -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = [
      "AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "6", "AXO_PHONE_PREVIEW_BRANCHES": "1",
    ]
    app.launch()
    XCTAssertTrue(app.staticTexts["Plan the next release"].waitForExistence(timeout: 15))
    return app
  }

  private func button(_ app: XCUIApplication, _ label: String) -> XCUIElement {
    let control = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label)).firstMatch
    XCTAssertTrue(control.waitForExistence(timeout: 5), label)
    return control
  }

  private func pick(_ label: String, from menu: String, in app: XCUIApplication) {
    button(app, menu).tapWhereItIs()
    // The sidebar and transcript also expose the same titles behind the open menu.
    let options = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label))
    guard let choice = options.allElementsBoundByIndex.first(where: { $0.isHittable }) else {
      return XCTFail("Missing visible \(menu) menu item \(label)")
    }
    choice.tapWhereItIs()
  }

  func testFollowBranchAndReadASavedVersionWithoutReplacingTheLiveSession() {
    let app = launch()
    pick("Draft the release notes", from: "Branches", in: app)
    let split = button(app, "Forked from Plan the week")
    XCTAssertTrue(split.isHittable, "Branch selection should reveal the split, not the newest turn")
    XCTAssertTrue(app.staticTexts["Start with the release notes."].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["Versions"].exists)
    split.tapWhereItIs()
    pick("Before edit", from: "Versions", in: app)
    XCTAssertTrue(app.staticTexts["Earlier release plan"].waitForExistence(timeout: 5))
    XCTAssertTrue(button(app, "Restore").isEnabled)
    button(app, "Close").tapWhereItIs()
    XCTAssertTrue(app.staticTexts["Earlier release plan"].waitForNonExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Plan the week")
  }

  func testSavedMessageHasCopyAndForkButNoMutatingActionsOrMenu() {
    let app = launch()
    pick("Before edit", from: "Versions", in: app)
    let saved = app.staticTexts["Earlier release plan"]
    XCTAssertTrue(saved.waitForExistence(timeout: 5))
    saved.tapWhereItIs()
    let footer = app.otherElements["message-footer"].firstMatch
    XCTAssertTrue(footer.waitForExistence(timeout: 5))
    XCTAssertTrue(footer.buttons["Copy response"].isHittable)
    XCTAssertTrue(footer.buttons["Fork from here"].isHittable)
    XCTAssertFalse(footer.buttons["Edit & resend"].exists)
    XCTAssertFalse(footer.buttons["Backtrack to here"].exists)
    XCTAssertFalse(app.buttons["Message actions"].exists)
  }

  func testHeadAssistantMessageHasCopyAndForkButNoEditOrBacktrack() {
    let app = launch()
    app.staticTexts["Check the app on a phone first."].tapWhereItIs()
    let footer = app.otherElements["message-footer"].firstMatch
    XCTAssertTrue(footer.waitForExistence(timeout: 5))
    XCTAssertTrue(footer.buttons["Copy response"].isHittable)
    XCTAssertTrue(footer.buttons["Fork from here"].isHittable)
    XCTAssertFalse(footer.buttons["Edit & resend"].exists)
    XCTAssertFalse(footer.buttons["Backtrack to here"].exists)
    XCTAssertFalse(app.buttons["Message actions"].exists)
  }

  func testMessageLongPressStillOffersAccessibleActions() {
    let app = launch()
    app.staticTexts["Plan the next release"].press(forDuration: 1)
    XCTAssertTrue(app.buttons["Copy message"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Fork from here"].exists)
    XCTAssertTrue(app.buttons["Edit & resend"].exists)
  }

  func testForkAtUserMessageOpensOnlyThePrefixAndLinksBack() {
    let app = launch()
    _ = button(app, "Branches")
    app.staticTexts["Plan the next release"].tapWhereItIs()
    XCTAssertFalse(app.buttons["Message actions"].exists, "Message footers must not hide actions in a menu")
    let footer = app.otherElements["message-footer"].firstMatch
    XCTAssertTrue(footer.waitForExistence(timeout: 5))
    let controls = ["Copy response", "Edit & resend", "Fork from here", "Backtrack to here"].map { footer.buttons[$0] }
    for control in controls { XCTAssertTrue(control.isHittable, control.label) }
    for (left, right) in zip(controls, controls.dropFirst()) {
      XCTAssertLessThan(left.frame.midX, right.frame.midX)
      XCTAssertEqual(left.frame.midY, right.frame.midY, accuracy: 1)
    }
    XCTAssertFalse(footer.buttons["ellipsis"].exists)
    XCTAssertFalse(footer.buttons["Instructions"].exists)
    let screenshot = XCTAttachment(screenshot: app.screenshot())
    screenshot.name = "inline-message-footer"
    screenshot.lifetime = .keepAlways
    add(screenshot)
    footer.buttons["Copy response"].tapWhereItIs()
    XCTAssertTrue(footer.buttons["Copied response"].waitForExistence(timeout: 2))
    button(app, "Fork from here").tapWhereItIs()
    button(app, "Create fork").tapWhereItIs()
    let origin = button(app, "Forked from Plan the week")
    XCTAssertTrue(app.staticTexts["Plan the next release"].exists)
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Plan the week · Fork")
    XCTAssertFalse(app.staticTexts["Check the app on a phone first."].exists)
    origin.tapWhereItIs()
    XCTAssertTrue(app.staticTexts["Check the app on a phone first."].waitForExistence(timeout: 5))
  }
}
