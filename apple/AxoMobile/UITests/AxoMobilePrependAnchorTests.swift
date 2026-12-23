import XCTest

final class AxoMobilePrependAnchorTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  @MainActor
  private func launch(gate: String) -> XCUIApplication {
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2",
      "AXO_PHONE_PREVIEW_HISTORY": "1", "AXO_PHONE_PREVIEW_HISTORY_GATE": gate]
    app.launchArguments = ["-appearance", "light"]
    app.launch()
    let list = app.collectionViews["conversation-list"]
    XCTAssertTrue(list.waitForExistence(timeout: 20))
    XCTAssertTrue(wait { metric("rows", in: list) == 12 && metric("older", in: list) == 1 },
      "The initial open must finish before exercising an available-history gesture")
    return app
  }

  private func metric(_ key: String, in list: XCUIElement) -> Double {
    let value = list.value as? String ?? ""
    return value.split(separator: " ").first { $0.hasPrefix(key + "=") }
      .flatMap { Double($0.dropFirst(key.count + 1)) } ?? .nan
  }

  private func requests(_ gate: String) -> Int {
    (try? String(contentsOfFile: gate + "-requests", encoding: .utf8)).flatMap(Int.init) ?? 0
  }

  private func wait(_ condition: () -> Bool) -> Bool {
    let end = Date().addingTimeInterval(10)
    while Date() < end {
      if condition() { return true }
      RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
    return false
  }

  /// Reach the actual leading edge without arming pull-to-refresh. The pending page is gated,
  /// so its arrival cannot race the test's measurement of the message the person is reading.
  @MainActor
  private func reachTop(_ list: XCUIElement) {
    for _ in 0..<20 {
      let top = metric("top", in: list)
      if top <= 0.5 { return }
      XCTAssertTrue(top.isFinite)
      let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
      let finish = start.withOffset(CGVector(dx: 0, dy: min(top + 15, list.frame.height * 0.4)))
      start.press(forDuration: 0.05, thenDragTo: finish, withVelocity: .fast, thenHoldForDuration: 0.1)
    }
    XCTFail("Never reached the loading edge: \(list.value ?? "nil")")
  }

  @MainActor
  func testThreeEarlierPagesKeepThePreviouslyVisibleMessageAtTheSamePixel() throws {
    let gate = NSTemporaryDirectory() + "axo-history-" + UUID().uuidString
    let app = launch(gate: gate)
    let list = app.collectionViews["conversation-list"]
    XCTAssertTrue(wait { metric("rows", in: list) == 12 })
    for (index, first) in [37, 25, 13].enumerated() {
      reachTop(list)
      XCTAssertTrue(wait { requests(gate) == index + 1 })
      let reading = app.cells["conversation-row-e\(first)"]
      XCTAssertTrue(reading.exists)
      let before = reading.frame.minY
      try Data().write(to: URL(fileURLWithPath: gate + "-\(index + 1)"))
      XCTAssertTrue(wait { metric("rows", in: list) == Double((index + 2) * 12) })
      for _ in 0..<8 {
        XCTAssertTrue(reading.exists, "Prepending must not replace the visible message with the oldest incoming row")
        XCTAssertEqual(reading.frame.minY, before, accuracy: 2, "Page \(index + 1) preserves the message's pixel offset")
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
      }
      XCTAssertEqual(requests(gate), index + 1, "Layout/sizing must not cascade into the next page")
    }
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "three-prepends-preserve-reader"
    shot.lifetime = .keepAlways
    add(shot)
  }

  @MainActor
  func testPageArrivingDuringADragPreservesTheReadersActualMovement() throws {
    let gate = NSTemporaryDirectory() + "axo-history-drag-" + UUID().uuidString
    let app = launch(gate: gate)
    let list = app.collectionViews["conversation-list"]
    XCTAssertTrue(wait { metric("rows", in: list) == 12 })
    reachTop(list)
    XCTAssertTrue(wait { requests(gate) == 1 })
    let reading = app.cells["conversation-row-e39"]
    XCTAssertTrue(reading.exists)
    let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.7))
    let finish = start.withOffset(CGVector(dx: 0, dy: -80))
    let beforeControl = reading.frame.minY
    start.press(forDuration: 0.05, thenDragTo: finish, withVelocity: .slow, thenHoldForDuration: 0.3)
    let movement = reading.frame.minY - beforeControl
    XCTAssertLessThan(movement, -40, "The control gesture really scrolled the transcript")
    let beforeArrival = reading.frame.minY
    // The next identical gesture is still tracking when the real page response arrives.
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) {
      try? Data().write(to: URL(fileURLWithPath: gate + "-1"))
    }
    start.press(forDuration: 0.05, thenDragTo: finish, withVelocity: .slow, thenHoldForDuration: 0.3)
    let loaded = wait { metric("rows", in: list) == 24 }
    print("DRAG ARRIVAL:", list.value ?? "nil", "requests:", requests(gate), "reading:", reading.exists,
      "control movement:", movement, "arrival movement:", reading.exists ? reading.frame.minY - beforeArrival : .nan)
    XCTAssertTrue(loaded)
    XCTAssertTrue(reading.exists)
    // Separate synthesized drags vary by a display tick or two at 250 pt/s. This catches a
    // swallowed/rebased pan; the stationary three-page test above holds the strict 2 pt budget.
    XCTAssertEqual(reading.frame.minY - beforeArrival, movement, accuracy: 8,
      "A prepend changes content coordinates, not the drag's on-screen movement")
    XCTAssertEqual(requests(gate), 1)
  }

  @MainActor
  func testAnImmediatelyReturningPageDoesNotCascadeDuringOneFling() throws {
    let gate = NSTemporaryDirectory() + "axo-history-fling-" + UUID().uuidString
    let app = launch(gate: gate)
    let list = app.collectionViews["conversation-list"]
    // Start just outside the prefetch band. A fling from the very end can stop short on a
    // compact phone as variable-height cells replace estimates, never exercising pagination.
    for _ in 0..<8 {
      let gap = metric("top", in: list) - metric("viewport", in: list)
      if gap <= 400 { break }
      let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
      let finish = start.withOffset(CGVector(dx: 0, dy: min(gap - 350 + 15, list.frame.height * 0.4)))
      start.press(forDuration: 0.05, thenDragTo: finish, withVelocity: .fast, thenHoldForDuration: 0.1)
    }
    XCTAssertEqual(requests(gate), 0, "Positioning must stay outside the prefetch band")
    for page in 1...3 { try Data().write(to: URL(fileURLWithPath: gate + "-\(page)")) }
    list.swipeDown(velocity: .fast)
    let requested = wait { requests(gate) > 0 }
    print("FLING ARRIVAL:", list.value ?? "nil", "requests:", requests(gate))
    XCTAssertTrue(requested)
    RunLoop.current.run(until: Date().addingTimeInterval(2))
    XCTAssertEqual(requests(gate), 1, "One gesture authorizes one earlier page, not the entire transcript")
    XCTAssertEqual(metric("rows", in: list), 24)
  }
}
