import XCTest

final class AxoMobileIntegrationsTests: XCTestCase {
  @MainActor
  func testIntegrationsSettingsShowsMcpfsStatusServersAndLegacyApps() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_SETTINGS": "1"]
    app.launch()
    let row = app.buttons["settings-integrations"]
    XCTAssertTrue(row.waitForExistence(timeout: 20))
    XCTAssertTrue(app.buttons["settings-apps"].exists, "Legacy Apps stays reachable until Phase 3")
    row.tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Integrations"].waitForExistence(timeout: 5))
    let state = app.staticTexts["integrations-state"].firstMatch
    if !state.waitForExistence(timeout: 5) {
      XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 5))
    }
    XCTAssertTrue(app.images["checkmark.circle"].firstMatch.exists || app.staticTexts["Connected"].exists)
    XCTAssertTrue(app.staticTexts["linear"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.images["exclamationmark.triangle"].firstMatch.exists || app.staticTexts["shotkit"].exists)
    XCTAssertTrue(app.buttons["integrations-legacy"].waitForExistence(timeout: 5))
    app.buttons["integrations-legacy"].tapWhereItIs()
    XCTAssertTrue(app.staticTexts["integrations-legacy-note"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.images["square.grid.2x2"].firstMatch.exists || app.buttons["integrations-legacy-open"].exists)
    XCTAssertTrue(app.images["powerplug"].firstMatch.exists || app.staticTexts["mcpfs"].exists)
  }
}
