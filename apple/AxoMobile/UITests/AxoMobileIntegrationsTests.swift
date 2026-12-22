import XCTest

final class AxoMobileIntegrationsTests: XCTestCase {
  @MainActor
  private func launch() -> XCUIApplication {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_SETTINGS": "1"]
    app.launch()
    let row = app.buttons["settings-integrations"]
    XCTAssertTrue(row.waitForExistence(timeout: 20))
    XCTAssertFalse(app.buttons["settings-apps"].exists)
    row.tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Integrations"].waitForExistence(timeout: 5))
    return app
  }

  @MainActor
  func testIntegrationsShowsMcpfsStatusAndServersWithoutLegacyApps() {
    let app = launch()
    XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["linear"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["shotkit"].exists)
    XCTAssertFalse(app.buttons["integrations-legacy"].exists)
    XCTAssertFalse(app.buttons["integrations-legacy-open"].exists)
    XCTAssertFalse(app.staticTexts["Legacy Apps"].exists)
    XCTAssertTrue(app.buttons["integrations-activity"].exists)
  }

  @MainActor
  func testActivityLogOpensWithoutLegacyCatalogOrProviderSignIn() {
    let app = launch()
    let activity = app.buttons["integrations-activity"]
    XCTAssertTrue(activity.waitForExistence(timeout: 5))
    if !activity.isHittable { app.scrollViews["integrations-page"].swipeUp() }
    activity.tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Activity Log"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["mcpfs (linear) · Search issues"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["git status --short"].exists)
    XCTAssertTrue(app.otherElements["log-integrity"].exists || app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Log intact")).firstMatch.exists)
    XCTAssertFalse(app.buttons["integrations-legacy"].exists)
  }
}
