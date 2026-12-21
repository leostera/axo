import UIKit
import XCTest

/// The first preview chat is working. Axo follow-ups remain editable above the
/// composer, alongside read-only messages already accepted by the host.
final class AxoMobileSessionControlsTests: XCTestCase {
  override func setUp() {
    continueAfterFailure = false
  }

  @MainActor
  private func launch(chat: Int, appearance: String = "light", queueWhenBusy: Bool = false) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "\(chat)"]
    app.launchArguments = ["-appearance", appearance,
      "-axo.queueWhenBusy.6b0f0e0e-2c43-4b8e-9d0a-0d8f7b2b9c11", queueWhenBusy ? "YES" : "NO"]
    app.launch()
    let title = app.staticTexts["conversation-title"]
    XCTAssertTrue(title.waitForExistence(timeout: 15))
    _ = XCTWaiter().wait(
      for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "label != %@", "New chat"), object: title)], timeout: 10)
    return app
  }

  private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
  }

  private func waitUntil(_ timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if condition() { return true }
      RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    return false
  }

  @MainActor
  private func capture(_ app: XCUIApplication, named name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
    Snapshots.save(app.screenshot().pngRepresentation, named: name)
  }

  @MainActor
  private func type(_ text: String, in app: XCUIApplication) -> XCUIElement {
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    composer.tap()
    composer.typeText(text)
    return composer
  }

  @MainActor
  func testComposerSelectorsShareOneRowAndDoNotSendTheDraft() {
    let app = launch(chat: 2)
    let composer = type("Keep this unsent", in: app)
    let selectors = ["host-picker", "agent-badge", "model-picker", "thinking-picker"].map { element(app, $0) }
    XCTAssertTrue(app.buttons["host-picker"].exists, "Existing sessions can fork to another host")
    XCTAssertFalse(app.buttons["agent-picker"].exists)
    for item in selectors {
      XCTAssertTrue(item.waitForExistence(timeout: 5))
      XCTAssertTrue(item.isHittable)
    }
    let compact = UIDevice.current.userInterfaceIdiom == .phone
    XCTAssertEqual(selectors[0].frame.midY, selectors[1].frame.midY, accuracy: 2)
    if compact {
      XCTAssertLessThan(selectors[1].frame.maxY, composer.frame.minY, "Session badges live above the transcript")
    } else {
      XCTAssertEqual(selectors[1].frame.midY, selectors[2].frame.midY, accuracy: 2)
    }
    let add = app.buttons["attach"]
    let mic = app.buttons["voice-start"]
    XCTAssertGreaterThan(selectors[2].frame.minX, add.frame.maxX, "Only Add belongs on the left")
    XCTAssertEqual(selectors[2].frame.midY, selectors[3].frame.midY, accuracy: 2)
    let beforeSwipe = selectors[2].frame
    selectors[2].swipeLeft()
    XCTAssertEqual(selectors[2].frame.minX, beforeSwipe.minX, accuracy: 2, "The controls do not scroll")
    XCTAssertEqual(selectors[3].frame.maxX, mic.frame.minX - 8, accuracy: 2, "Thinking is next to Mic, not floating on the left")
    XCTAssertTrue(selectors[3].isHittable)
    XCTAssertEqual(composer.value as? String, "Keep this unsent")
    capture(app, named: "composer-four-selectors")
  }

  @MainActor
  func testTappingEmptyComposerSpaceStartsTypingAndPillsFitTheirContent() {
    let app = launch(chat: 2)
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    XCTAssertFalse(app.keyboards.firstMatch.exists)
    let model = element(app, "model-picker")
    XCTAssertTrue(model.waitForExistence(timeout: 5))
    // Empty space in the controls row, between Add and the selectors.
    let add = app.buttons["attach"]
    let gapX = (add.frame.maxX + model.frame.minX) / 2
    app.coordinate(withNormalizedOffset: .zero)
      .withOffset(CGVector(dx: gapX, dy: model.frame.midY)).tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the whole card starts typing")
    composer.typeText("x")
    XCTAssertEqual(composer.value as? String, "x")
    if UIDevice.current.userInterfaceIdiom == .pad {
      let host = element(app, "host-picker")
      XCTAssertLessThan(host.frame.width, 100, "Studio's pill fits its icon and name")
    }
    capture(app, named: "composer-tap-anywhere")
  }

  // MARK: - The model

  @MainActor
  func testTheBoxNamesTheModelAndPickingAnotherOrALevelChangesIt() {
    let app = launch(chat: 2)
    app.textViews["composer"].tapWhereItIs()
    let model = element(app, "model-picker")
    XCTAssertTrue(model.waitForExistence(timeout: 5))
    XCTAssertEqual(model.label, "Model: Opus 4.1")
    let thinking = element(app, "thinking-picker")
    XCTAssertEqual(thinking.label, "Thinking: High")
    model.tap()
    let gpt = element(app, "model-openai/gpt-5")
    XCTAssertTrue(gpt.waitForExistence(timeout: 5), "the models are read as the menu opens")
    XCTAssertTrue(app.staticTexts["Anthropic"].exists && app.staticTexts["OpenAI"].exists, "grouped by provider")
    XCTAssertTrue(element(app, "model-anthropic/claude-opus-4-1").isSelected, "the one Pi runs is checked")
    XCTAssertFalse(element(app, "thinking-xhigh").exists, "thinking has its own independent picker")
    capture(app, named: "model-menu-light")
    gpt.tap()
    XCTAssertTrue(waitUntil(5) { model.label == "Model: GPT-5" }, model.label)

    thinking.tap()
    let medium = element(app, "thinking-medium")
    XCTAssertTrue(medium.waitForExistence(timeout: 5))
    XCTAssertFalse(element(app, "thinking-xhigh").exists, "GPT-5 has no Extra High")
    medium.tap()
    XCTAssertTrue(waitUntil(5) { thinking.label == "Thinking: Medium" }, thinking.label)
    XCTAssertEqual(model.label, "Model: GPT-5")
  }

  @MainActor
  func testModelSearchFiltersByProviderAndIdentifierAndKeepsTheDraft() {
    let app = launch(chat: 2)
    let composer = type("Hold my draft", in: app)
    element(app, "model-picker").tapWhereItIs()
    let search = app.textFields["model-search"]
    XCTAssertTrue(search.waitForExistence(timeout: 5))
    search.tapWhereItIs()
    search.typeText("OpenAI gpt")
    let choice = element(app, "model-openai/gpt-5")
    XCTAssertTrue(choice.waitForExistence(timeout: 5))
    XCTAssertFalse(element(app, "model-anthropic/claude-opus-4-1").exists)
    search.typeText(" unknown")
    XCTAssertTrue(app.staticTexts["No matching models."].waitForExistence(timeout: 5))
    app.buttons["Clear model search"].tapWhereItIs()
    let original = element(app, "model-anthropic/claude-opus-4-1")
    XCTAssertTrue(original.waitForExistence(timeout: 5))
    original.tapWhereItIs()
    XCTAssertTrue(search.waitForNonExistence(timeout: 5))
    XCTAssertEqual(composer.value as? String, "Hold my draft")
  }

  // MARK: - Slash commands

  @MainActor
  func testASlashListsTheChatsCommandsNarrowsAsTypedAndPutsOneInTheBox() {
    let app = launch(chat: 2)
    let composer = type("/", in: app)
    let list = element(app, "slash-commands")
    XCTAssertTrue(element(app, "slash-review").waitForExistence(timeout: 5), "read from the chat's Pi")
    XCTAssertTrue(app.staticTexts["Share this conversation"].exists, "each with what it does")
    capture(app, named: "slash-commands-light")
    composer.typeText("re")
    XCTAssertTrue(waitUntil(5) { !self.element(app, "slash-hivemind").exists })
    XCTAssertTrue(element(app, "slash-review").exists && element(app, "slash-release").exists)
    element(app, "slash-review").tap()
    XCTAssertEqual(composer.value as? String, "/review ", "ready for arguments")
    XCTAssertTrue(waitUntil(5) { !list.exists }, "the list goes once arguments start")
  }

  @MainActor
  func testDollarSkillCompletesOnlyTheTokenAndClearingTheSkillKeepsTheText() {
    let app = launch(chat: 2)
    let composer = type("Try $hiv", in: app)
    let skill = element(app, "skill-hivemind")
    XCTAssertTrue(skill.waitForExistence(timeout: 5))
    skill.tapWhereItIs()
    let chosen = element(app, "selected-skill")
    XCTAssertTrue(chosen.waitForExistence(timeout: 5))
    XCTAssertEqual(composer.value as? String, "Try $hivemind ")
    chosen.tapWhereItIs()
    XCTAssertTrue(chosen.waitForNonExistence(timeout: 5))
    XCTAssertEqual(composer.value as? String, "Try $hivemind ")
    XCTAssertFalse(element(app, "pendingPrompt").exists)
  }

  // MARK: - Interrupt, steer or follow up

  private func rows(_ app: XCUIApplication, _ identifier: String, saying words: String) -> XCUIElementQuery {
    app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ AND label CONTAINS %@", identifier, words))
  }

  @MainActor
  func testATapOnSendInterruptsTheWorkingAgent() {
    let app = launch(chat: 1)
    _ = type("Stop and look at main", in: app)
    app.buttons["send-message"].tap()
    let interrupting = rows(app, "queuedPrompt", saying: "Interrupting").firstMatch
    XCTAssertTrue(interrupting.waitForExistence(timeout: 10), "the log holds it as an interrupt")
    XCTAssertTrue(interrupting.label.contains("Stop and look at main"), interrupting.label)
    XCTAssertFalse(element(app, "send-steer").exists, "a tap offers nothing")
  }

  @MainActor
  func testHoldingSendSendsNothingAndOffersSteerOrFollowUp() {
    let app = launch(chat: 1)
    let composer = type("Look at main instead", in: app)
    let send = app.buttons["send-message"]
    XCTAssertTrue(send.isEnabled)
    send.press(forDuration: 1.0)
    let steer = element(app, "send-steer")
    XCTAssertTrue(steer.waitForExistence(timeout: 5), "holding Send offers Steer")
    XCTAssertTrue(element(app, "send-followUp").exists, "and Follow up")
    XCTAssertTrue(app.staticTexts["At the agent's next step"].exists && app.staticTexts["After the current reply"].exists)
    // Held and let go: nothing has gone yet.
    RunLoop.current.run(until: Date().addingTimeInterval(1.5))
    XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "queuedPrompt").count, 0, "nothing sent by the hold")
    XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "pendingPrompt").count, 0)
    XCTAssertEqual(composer.value as? String, "Look at main instead")
    capture(app, named: "send-menu-light")
    steer.tap()
    let steering = rows(app, "queuedPrompt", saying: "Steering").firstMatch
    XCTAssertTrue(steering.waitForExistence(timeout: 10), "sent once chosen, as a steer")
    XCTAssertTrue(steering.label.contains("Look at main instead"), steering.label)

    _ = type("Then update the docs", in: app)
    send.press(forDuration: 1.0)
    let followUp = element(app, "send-followUp")
    XCTAssertTrue(followUp.waitForExistence(timeout: 5))
    followUp.tap()
    let queue = app.scrollViews["message-queue"]
    XCTAssertTrue(queue.waitForExistence(timeout: 10))
    let queued = rows(app, "queuedPrompt", saying: "Then update the docs").firstMatch
    XCTAssertTrue(queued.waitForExistence(timeout: 5))
    XCTAssertTrue(queue.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Steering")).firstMatch.exists)
    XCTAssertTrue(queue.buttons["Delete queued message"].exists)
    XCTAssertLessThanOrEqual(queue.frame.maxY, composer.frame.minY)
    XCTAssertTrue(queue.buttons["Steer"].exists)
    XCTAssertTrue(queue.buttons["Queued message actions"].exists)
    XCTAssertEqual(rows(app, "queuedPrompt", saying: "Then update the docs").count, 1)
    capture(app, named: "queued-light")
    queue.buttons["Delete queued message"].tapWhereItIs()
    XCTAssertTrue(queued.waitForNonExistence(timeout: 5))
    XCTAssertTrue(steering.exists, "the command already on the host remains visible")
    XCTAssertFalse(queue.buttons["Delete queued message"].exists)
  }

  @MainActor
  func testQueueWhenBusyKeepsFollowUpsAboveTheComposerUntilSteered() {
    let app = launch(chat: 1, queueWhenBusy: true)
    let composer = type("Review the failing test", in: app)
    app.buttons["send-message"].tapWhereItIs()
    let queue = app.scrollViews["message-queue"]
    XCTAssertTrue(queue.waitForExistence(timeout: 10))
    XCTAssertTrue(queue.buttons["queuedPrompt"].label.contains("Review the failing test"))
    XCTAssertLessThanOrEqual(queue.frame.maxY, composer.frame.minY)
    queue.buttons["Steer"].tapWhereItIs()
    XCTAssertTrue(queue.waitForNonExistence(timeout: 5))
    XCTAssertTrue(rows(app, "queuedPrompt", saying: "Interrupting").count == 0)
  }

  @MainActor
  func testQueuedMessagesCanBeEditedReorderedAndDeleted() {
    let app = launch(chat: 1, queueWhenBusy: true)
    let queue = app.scrollViews["message-queue"]
    let send = app.buttons["send-message"]
    for word in ["First", "Second"] {
      _ = type(word, in: app)
      send.tapWhereItIs()
      XCTAssertTrue(rows(app, "queuedPrompt", saying: word).firstMatch.waitForExistence(timeout: 5))
    }
    let first = rows(app, "queuedPrompt", saying: "First").firstMatch
    let second = rows(app, "queuedPrompt", saying: "Second").firstMatch
    XCTAssertLessThan(first.frame.midY, second.frame.midY)
    let drag = queue.descendants(matching: .any).matching(identifier: "queue-drag").firstMatch
    XCTAssertTrue(drag.waitForExistence(timeout: 5))
    drag.press(forDuration: 0.9, thenDragTo: second)
    XCTAssertTrue(waitUntil(5) { second.frame.midY < first.frame.midY })
    queue.buttons.matching(identifier: "Queued message actions").firstMatch.tapWhereItIs()
    app.buttons["Edit message"].tapWhereItIs()
    let editor = element(app, "queue-editor")
    XCTAssertTrue(editor.waitForExistence(timeout: 5))
    editor.tapWhereItIs()
    editor.typeText(" revised")
    queue.buttons["Save"].tapWhereItIs()
    let revised = rows(app, "queuedPrompt", saying: "revised").firstMatch
    XCTAssertTrue(revised.waitForExistence(timeout: 5))
    XCTAssertLessThan(revised.frame.midY, first.frame.midY)
    queue.buttons.matching(identifier: "Delete queued message").firstMatch.tapWhereItIs()
    XCTAssertTrue(revised.waitForNonExistence(timeout: 5))
    XCTAssertTrue(first.exists)
  }

  // MARK: - The box's look (compared against apple/AxoMobile/Snapshots/Phone)

  @MainActor
  func testComposerControlLayoutInBothAppearances() {
    for appearance in ["light", "dark"] {
      let app = launch(chat: 2, appearance: appearance)
      let composer = type("Check the Send button", in: app)
      XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
      let selectors = ["host-picker", "agent-badge", "model-picker", "thinking-picker"].map { element(app, $0) }
      for selector in selectors { XCTAssertTrue(selector.isHittable) }
      XCTAssertEqual(composer.value as? String, "Check the Send button")
      let suffix = UIDevice.current.userInterfaceIdiom == .pad ? "-ipad" : ""
      capture(app, named: "composer-text-\(appearance)\(suffix)")
    }
  }

  @MainActor
  func testVisualSnapshotComposerWithTextLight() {
    let app = launch(chat: 2, appearance: "light")
    _ = type("Check the Send button", in: app)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    Snapshots.check(app, named: UIDevice.current.userInterfaceIdiom == .pad ? "composer-text-light-ipad" : "composer-text-light", in: self)
  }

  @MainActor
  func testVisualSnapshotComposerWithTextDark() {
    let app = launch(chat: 2, appearance: "dark")
    _ = type("Check the Send button", in: app)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    Snapshots.check(app, named: UIDevice.current.userInterfaceIdiom == .pad ? "composer-text-dark-ipad" : "composer-text-dark", in: self)
  }

  // MARK: - Restart

  @MainActor
  func testRestartAsksFirstAndSaysRestartingUntilPiIsReady() {
    let app = launch(chat: 2)
    let restart = element(app, "restart-pi")
    if UIDevice.current.userInterfaceIdiom == .pad {
      app.buttons["Chat info"].tapWhereItIs()
    } else {
      // Phone layers need an intentional full swipe; a short flick can settle back.
      let readiness = app.descendants(matching: .any).matching(identifier: "layer-readiness").firstMatch
      for _ in 0..<3 where readiness.value as? String != "2:ready" {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.45)).press(
          forDuration: 0.02, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: 0.45)),
          withVelocity: XCUIGestureVelocity(1200), thenHoldForDuration: 0)
      }
      XCTAssertTrue(waitUntil(8) { readiness.value as? String == "2:ready" }, "the info layer is actually visible")
    }
    XCTAssertTrue(restart.waitForExistence(timeout: 5))
    let panel = app.scrollViews.containing(.button, identifier: "restart-pi").firstMatch
    for _ in 0..<4 where !restart.isHittable {
      if panel.exists { panel.swipeUp() } else { app.swipeUp() }
    }
    XCTAssertEqual(restart.label, "Restart Pi")
    restart.tap()
    XCTAssertTrue(app.staticTexts["A reply it is writing stops. The conversation is kept."].waitForExistence(timeout: 5), "it asks first")
    app.buttons.matching(NSPredicate(format: "label == 'Restart Pi'")).allElementsBoundByIndex
      .first { $0.identifier != "restart-pi" }?.tap()
    XCTAssertTrue(waitUntil(5) { restart.label == "Restarting…" }, restart.label)
    XCTAssertTrue(waitUntil(15) { restart.label == "Restart Pi" }, "done once Pi is ready again: \(restart.label)")
  }
}
