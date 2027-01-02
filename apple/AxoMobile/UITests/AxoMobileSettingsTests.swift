import XCTest

final class AxoMobileSettingsTests: XCTestCase {
  @MainActor private func launch(_ appearance: String) -> XCUIApplication {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_SETTINGS": "1"]
    app.launchArguments = ["-appearance", appearance]
    app.launch()
    XCTAssertTrue(app.scrollViews["settings-home"].waitForExistence(timeout: 20))
    return app
  }

  @MainActor
  func testSignedInProfileDoesNotRequireDeviceEnrollment() {
    let app = launch("light")
    app.buttons["settings-account"].tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Profile"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["link-device"].exists)
    XCTAssertFalse(app.buttons["show-link-code"].exists)
    XCTAssertFalse(app.staticTexts["Waiting for approval on your existing phone"].exists)
    Snapshots.save(XCUIScreen.main.screenshot().pngRepresentation, named: "profile-without-enrollment")
  }

  @MainActor
  func testMachinesShowsCurrentStatusAndNamingForOfflineHosts() {
    let app = launch("light")
    app.buttons["settings-machines"].tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Machines"].waitForExistence(timeout: 5))
    let list = app.scrollViews["settings-machines-list"]
    XCTAssertTrue(list.buttons["Studio"].waitForExistence(timeout: 5))
    XCTAssertTrue(list.buttons["Studio"].isEnabled)
    XCTAssertTrue((list.buttons["Studio"].value as? String)?.contains("Online") == true)
    XCTAssertFalse(list.buttons["Old iMac"].isEnabled)
    XCTAssertTrue(list.buttons["Rename Old iMac"].isEnabled)
    XCTAssertTrue(list.buttons["pair-machine"].isHittable)
    Snapshots.save(XCUIScreen.main.screenshot().pngRepresentation, named: "settings-machines")
  }

  @MainActor
  func testRichNotificationPreviewsAreAnExplicitPreference() {
    let app = launch("light")
    app.buttons["settings-notifications"].tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Notifications"].waitForExistence(timeout: 5))
    let toggle = app.switches["notification-rich-previews"]
    XCTAssertTrue(toggle.waitForExistence(timeout: 5))
    let before = toggle.value as? String
    Snapshots.save(XCUIScreen.main.screenshot().pngRepresentation, named: "settings-notifications")
    toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap()
    XCTAssertTrue(NSPredicate(format: "value != %@", before ?? "0").evaluate(with: toggle))
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Sensitive input always opens Axo")).firstMatch.exists)
    toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap()
    XCTAssertEqual(toggle.value as? String, before)
  }

  @MainActor
  func testAppearanceHasVisibleLabelsAndTrailingPickers() {
    let app = launch("light")
    app.buttons["settings-appearance"].tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Appearance"].waitForExistence(timeout: 5))
    let label = app.staticTexts["Accent color"]
    let picker = app.buttons["accent-picker"]
    XCTAssertTrue(label.exists)
    XCTAssertTrue(picker.exists)
    XCTAssertLessThan(label.frame.maxX, picker.frame.minX)
    XCTAssertTrue(app.buttons["appearance-picker"].exists)
    Snapshots.save(XCUIScreen.main.screenshot().pngRepresentation, named: "settings-appearance")
  }

  @MainActor
  func testDarkSettingsKeepsRealDestinationsAndSignOutNeedsConfirmation() {
    let app = launch("dark")
    for name in ["account", "machines", "integrations", "appearance", "chats", "notifications"] {
      XCTAssertTrue(app.buttons["settings-\(name)"].exists)
    }
    Snapshots.save(XCUIScreen.main.screenshot().pngRepresentation, named: "settings-home-dark")
    let signOut = app.buttons["Sign out"]
    let home = app.scrollViews["settings-home"].firstMatch
    for _ in 0..<4 where !signOut.isHittable { home.swipeUp() }
    signOut.tapWhereItIs()
    let cancel = app.buttons["Cancel"].firstMatch
    XCTAssertTrue(cancel.waitForExistence(timeout: 5))
    cancel.tapWhereItIs()
    XCTAssertTrue(app.scrollViews["settings-home"].exists, "Cancel retains this device's sign-in")
    app.buttons["Close settings"].tapWhereItIs()
    XCTAssertTrue(app.textViews["composer"].waitForExistence(timeout: 5))
  }
}
