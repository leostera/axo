import XCTest

final class AxoMobileProjectsTests: XCTestCase {
  @MainActor
  func testCreateProjectAndOpenCoordinator() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2", "AXO_PHONE_PREVIEW_PROJECTS": "1"]
    app.launch()
    func tap(_ id: String) {
      let button = app.buttons[id]
      XCTAssertTrue(button.waitForExistence(timeout: 10), "Missing button \(id)")
      button.tapWhereItIs()
    }
    // The tablet already displays the sidebar next to the conversation.
    let projects = app.buttons["Projects"]
    if !projects.waitForExistence(timeout: 2) || !projects.isHittable { tap("Chats menu") }
    tap("Projects")
    tap("new-project")
    let name = app.textFields["project-name"]
    XCTAssertTrue(name.waitForExistence(timeout: 5))
    name.tapWhereItIs()
    name.typeText("Spock")
    tap("save-project")
    XCTAssertTrue(app.navigationBars["Spock"].waitForExistence(timeout: 8))
    Snapshots.save(app.screenshot().pngRepresentation, named: "project-sessions")
    tap("Coordinator")
    XCTAssertTrue(app.buttons["Sessions in Spock"].waitForExistence(timeout: 8))
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 8))
    composer.tapWhereItIs()
    composer.typeText("Track the benchmark")
    tap("send-message")
    let title = app.staticTexts["conversation-title"]
    let first = NSPredicate(format: "label == %@", "Project chat 1")
    XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: first, object: title)], timeout: 10), .completed)
    tap("Sessions in Spock")
    XCTAssertTrue(app.navigationBars["Spock"].waitForExistence(timeout: 8))
    XCTAssertTrue(app.buttons["Add sessions"].exists)
    tap("Coordinator")
    XCTAssertTrue(app.buttons["Sessions in Spock"].waitForExistence(timeout: 8))
    XCTAssertEqual(title.label, "Project chat 1")
    XCTAssertTrue(app.buttons["conversation-project-usage"].exists)
    XCTAssertTrue(app.buttons["Switch project session"].exists)
    tap("Sessions in Spock")
    tap("project-usage")
    XCTAssertTrue(app.navigationBars["Usage"].waitForExistence(timeout: 8))
    let coverage = app.staticTexts["usage-coverage"].firstMatch
    XCTAssertTrue(coverage.waitForExistence(timeout: 8))
    XCTAssertEqual(coverage.label, "Per-reply reporting · 2 of 2 metered · 2 priced")
    tap("refresh-usage")
    XCTAssertTrue(coverage.waitForExistence(timeout: 8))
    Snapshots.save(app.screenshot().pngRepresentation, named: "project-usage")
    let search = app.searchFields["Find a session"].firstMatch
    XCTAssertTrue(search.waitForExistence(timeout: 5))
    search.tapWhereItIs()
    search.typeText("nonexistent")
    XCTAssertTrue(app.staticTexts["No matching sessions"].waitForExistence(timeout: 5))
  }

  @MainActor
  func testReplaceCoordinatorAndArchiveThenRestore() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2", "AXO_PHONE_PREVIEW_COORDINATOR": "1"]
    app.launch()
    func tap(_ id: String) {
      let button = app.buttons[id]
      XCTAssertTrue(button.waitForExistence(timeout: 8), "Missing button \(id)")
      button.tapWhereItIs()
    }
    tap("Sessions in Axo")
    let rows = app.buttons.matching(identifier: "directory-session-row")
    let next = rows.element(boundBy: 1)
    XCTAssertTrue(next.waitForExistence(timeout: 8))
    XCTAssertTrue(next.label.contains("Explain the relay"))
    Snapshots.save(app.screenshot().pngRepresentation, named: "project-actions")
    tap("Change coordinator")
    XCTAssertFalse(rows.element(boundBy: 0).isEnabled)
    next.tapWhereItIs()
    XCTAssertTrue(app.buttons["Make coordinator"].waitForExistence(timeout: 8))
    Snapshots.save(app.screenshot().pngRepresentation, named: "change-coordinator")
    tap("Promote and draft brief")
    let title = app.staticTexts["conversation-title"]
    let promoted = NSPredicate(format: "label CONTAINS %@", "Explain the relay")
    XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: promoted, object: title)], timeout: 10), .completed)
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 8))
    XCTAssertTrue((composer.value as? String)?.contains("Review the sidebar on iPad.") == true)
    tap("Sessions in Axo")
    XCTAssertTrue(next.waitForExistence(timeout: 8))
    XCTAssertTrue(next.label.contains("Coordinator"))
    XCTAssertEqual(rows.count, 2)
    tap("Archive project")
    tap("Restore project")
    tap("Coordinator")
    XCTAssertTrue(title.waitForExistence(timeout: 8))
    XCTAssertTrue(title.label.contains("Explain the relay"))
  }

  @MainActor
  func testMoveSessionsThenFindThemByProject() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2"]
    app.launch()
    func tap(_ id: String) {
      let button = app.buttons[id]
      XCTAssertTrue(button.waitForExistence(timeout: 10), "Missing button \(id)")
      button.tapWhereItIs()
    }
    let sessions = app.buttons["Sessions"]
    if !sessions.waitForExistence(timeout: 2) || !sessions.isHittable { tap("Chats menu") }
    tap("Sessions")
    tap("Select")
    let rows = app.buttons.matching(identifier: "directory-session-row")
    let initial = rows.count
    XCTAssertGreaterThanOrEqual(initial, 2)
    rows.element(boundBy: 0).tapWhereItIs()
    rows.element(boundBy: 1).tapWhereItIs()
    tap("Move to project")
    tap("New project")
    let name = app.textFields["project-name"]
    XCTAssertTrue(name.waitForExistence(timeout: 8))
    name.tapWhereItIs()
    name.typeText("Spock")
    tap("save-project")
    XCTAssertTrue(app.navigationBars["Sessions"].waitForExistence(timeout: 8))
    XCTAssertTrue(app.buttons["Select"].waitForExistence(timeout: 8))
    XCTAssertEqual(rows.count, initial - 2)
    let search = app.searchFields.firstMatch
    XCTAssertTrue(search.waitForExistence(timeout: 8))
    search.tapWhereItIs()
    search.typeText("project:spock")
    XCTAssertEqual(rows.count, 2)
    Snapshots.save(app.screenshot().pngRepresentation, named: "sessions-project-filter")
  }
}
