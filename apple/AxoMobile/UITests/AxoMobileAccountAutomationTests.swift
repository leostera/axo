import XCTest

final class AxoMobileAccountAutomationTests: XCTestCase {
  @MainActor
  private func launch() -> XCUIApplication {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_SETTINGS": "1"]
    app.launch()
    XCTAssertTrue(app.scrollViews["settings-home"].waitForExistence(timeout: 20))
    return app
  }

  @MainActor
  private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
  }

  @MainActor
  private func open(_ identifier: String, in app: XCUIApplication) {
    let row = app.buttons[identifier]
    XCTAssertTrue(row.waitForExistence(timeout: 10), "missing \(identifier)")
    let home = app.scrollViews["settings-home"].firstMatch
    for _ in 0..<4 where !row.isHittable { home.swipeUp() }
    row.tapWhereItIs()
  }

  @MainActor
  func testSettingsHomeListsModelTokensAgentsAndTimers() {
    let app = launch()
    for name in ["tokens", "agents", "timers"] {
      XCTAssertTrue(app.buttons["settings-\(name)"].exists, "missing settings-\(name)")
    }
  }

  @MainActor
  func testModelTokensCreatesRevealsOnceCopiesAndRevokes() {
    let app = launch()
    open("settings-tokens", in: app)
    XCTAssertTrue(app.scrollViews["model-tokens-page"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["Pi on MacBook"].waitForExistence(timeout: 10))
    XCTAssertEqual(element(app, "model-token-gateway").label, "https://axo.leostera.dev/inference/v1")
    XCTAssertTrue(element(app, "model-token-provider-url").label.contains("/inference/providers/<provider>/v1"))

    let field = app.textFields["model-token-name"]
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    field.tapWhereItIs()
    field.typeText("Work laptop\n")
    let secret = element(app, "model-token-secret")
    XCTAssertTrue(secret.waitForExistence(timeout: 10))
    XCTAssertTrue(secret.label.hasPrefix("axo_mp_"))
    XCTAssertTrue(app.buttons["model-token-copy"].exists)
    app.buttons["model-token-copy"].tapWhereItIs()
    app.buttons["model-token-done"].tapWhereItIs()
    XCTAssertFalse(element(app, "model-token-secret").waitForExistence(timeout: 2))
    XCTAssertTrue(app.staticTexts["Work laptop"].waitForExistence(timeout: 5))

    let revoke = app.buttons["model-token-revoke-Work laptop"]
    if !revoke.isHittable { app.scrollViews["model-tokens-page"].swipeUp() }
    revoke.tapWhereItIs()
    let confirm = app.buttons["Revoke"].firstMatch
    XCTAssertTrue(confirm.waitForExistence(timeout: 5))
    confirm.tapWhereItIs()
    XCTAssertFalse(app.staticTexts["Work laptop"].waitForExistence(timeout: 3))
    XCTAssertTrue(app.staticTexts["Pi on MacBook"].exists)
  }

  @MainActor
  func testManagedAgentsShowsStatusStopsAndRemovesSupervision() {
    let app = launch()
    open("settings-agents", in: app)
    XCTAssertTrue(app.scrollViews["managed-agents-page"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["managed-agent-name-Ship the remote Workbench"].waitForExistence(timeout: 10))
    XCTAssertEqual(app.staticTexts["managed-agent-status-Ship the remote Workbench"].label, "Working")
    XCTAssertTrue(app.staticTexts["Running tests"].exists)
    XCTAssertTrue(app.staticTexts["Bring the iPhone app up to speed"].exists)
    XCTAssertTrue(app.buttons["managed-agent-open-Ship the remote Workbench"].exists)

    app.buttons["managed-agent-stop-Ship the remote Workbench"].tapWhereItIs()
    XCTAssertTrue(app.staticTexts["managed-agents-notice"].waitForExistence(timeout: 10))
    XCTAssertEqual(app.staticTexts["managed-agents-notice"].label, "Stopped Ship the remote Workbench.")
    XCTAssertEqual(app.staticTexts["managed-agent-status-Ship the remote Workbench"].label, "Idle")

    let remove = app.buttons["supervision-remove"].firstMatch
    XCTAssertTrue(remove.waitForExistence(timeout: 10))
    XCTAssertTrue(remove.isEnabled)
    let page = app.scrollViews["managed-agents-page"].firstMatch
    for _ in 0..<4 where !remove.isHittable { page.swipeUp() }
    remove.tapWhereItIs()
    XCTAssertTrue(app.staticTexts["managed-agents-notice"].waitForExistence(timeout: 10))
    XCTAssertEqual(app.staticTexts["managed-agents-notice"].label, "Removed supervision.")
    XCTAssertTrue(element(app, "supervisions-empty").waitForExistence(timeout: 10))
  }

  @MainActor
  func testManagedAgentOpensItsConversation() {
    let app = launch()
    open("settings-agents", in: app)
    let open = app.buttons["managed-agent-open-Fix the sidebar spacing"]
    XCTAssertTrue(open.waitForExistence(timeout: 10))
    if !open.isHittable { app.scrollViews["managed-agents-page"].swipeUp() }
    open.tapWhereItIs()
    XCTAssertTrue(app.staticTexts["conversation-title"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.textViews["composer"].waitForExistence(timeout: 5))
  }

  @MainActor
  func testTimersListsAndCancels() {
    let app = launch()
    open("settings-timers", in: app)
    XCTAssertTrue(app.scrollViews["timers-page"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["After 5m"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["Target Studio · 00000001 · followUp"].exists)
    app.buttons["timer-cancel"].firstMatch.tapWhereItIs()
    let confirm = app.buttons["Cancel timer"].firstMatch
    XCTAssertTrue(confirm.waitForExistence(timeout: 5))
    confirm.tapWhereItIs()
    XCTAssertTrue(app.staticTexts["timers-empty"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["timers-notice"].exists)
  }
}
