#if canImport(UIKit)
  import UIKit
#endif
import XCTest

/// The phone app driven as a person would, against its simulator preview (sample Macs and chats,
/// a relay that answers just enough). Nothing here signs in or reaches a real Mac.
final class AxoMobileUITests: XCTestCase {
  override func setUp() {
    continueAfterFailure = false
  }

  @MainActor
  private func launch(
    _ environment: [String: String] = [:], appearance: String = "light"
  ) -> XCUIApplication {
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1"].merging(environment) { $1 }
    app.launchArguments = ["-appearance", appearance]
    app.launch()
    if environment["AXO_PHONE_PREVIEW_HOSTS"] != nil { return app }
    let title = app.staticTexts["conversation-title"]
    XCTAssertTrue(title.waitForExistence(timeout: 15))
    // A preview opens its chat a moment after launch; a tap before that is lost. One asked for
    // is open once the title is no longer the blank chat's.
    if app.launchEnvironment["AXO_PHONE_PREVIEW_CHAT"] != nil {
      let opened = NSPredicate(format: "label != %@", "New chat")
      _ = XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: opened, object: title)], timeout: 10)
    }
    var label = title.label
    for _ in 0..<20 {
      RunLoop.current.run(until: Date().addingTimeInterval(0.25))
      if title.label == label { break }
      label = title.label
    }
    return app
  }

  @MainActor
  private func capture(_ app: XCUIApplication, named name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
    Snapshots.save(app.screenshot().pngRepresentation, named: name)
  }

  // Every layer stays in the accessibility tree UI tests read (VoiceOver reads only the one
  // showing), so these go by where things lie rather than by what exists.

  /// Waits for the conversation to cover the other layers again (it takes a moment to slide back).
  private func menuClosed(_ app: XCUIApplication, timeout: TimeInterval = 5) -> Bool {
    let menu = app.buttons["Chats menu"]
    return waitUntil(timeout) { settled(menu) && menu.frame.minX < 60 }
  }

  @MainActor
  private func machinesShowing(_ app: XCUIApplication) -> Bool {
    app.navigationBars["Machines"].waitForExistence(timeout: 15) && hittable(app.scrollViews["settings-machines-list"].buttons["Studio"])
  }

  /// Waits until `element` is on the screen and has stopped moving, so a tap lands on it.
  private func hittable(_ element: XCUIElement, timeout: TimeInterval = 5) -> Bool {
    waitUntil(timeout) {
      settled(element) && element.frame.minX >= 0
        && element.frame.maxX <= XCUIApplication().windows.firstMatch.frame.width
    }
  }

  /// Whether `element` is where it was a moment ago.
  private func settled(_ element: XCUIElement) -> Bool {
    guard element.exists else { return false }
    let before = element.frame
    RunLoop.current.run(until: Date().addingTimeInterval(0.15))
    return element.exists && element.frame == before
  }

  private func waitUntil(_ timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if condition() { return true }
      RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    return false
  }

  private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
  }

  @MainActor
  private func swipe(_ app: XCUIApplication, from: CGFloat, to: CGFloat) {
    let start = app.coordinate(withNormalizedOffset: CGVector(dx: from, dy: 0.5))
    let end = app.coordinate(withNormalizedOffset: CGVector(dx: to, dy: 0.5))
    start.press(forDuration: 0.05, thenDragTo: end)
  }

  // MARK: - Navigation

  @MainActor
  func testItOpensOnABlankNewChat() {
    let app = launch()
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "New chat")
    XCTAssertTrue(app.staticTexts["What are we working on?"].exists)
    XCTAssertTrue(app.textViews["composer"].exists)
  }

  @MainActor
  func testAnEdgeSwipeOpensTheChatsAndASecondSwipeStopsThere() {
    let app = launch()
    swipe(app, from: 0.01, to: 0.7)
    XCTAssertTrue(hittable(app.buttons["Ship the remote Workbench"]))
    XCTAssertTrue(hittable(app.buttons["New chat"]))

    swipe(app, from: 0.2, to: 0.75)
    XCTAssertTrue(hittable(app.buttons["Machines"]))
    XCTAssertTrue(hittable(app.buttons["Ship the remote Workbench"]))
    swipe(app, from: 0.7, to: 0.1)
    XCTAssertTrue(menuClosed(app))
  }

  @MainActor
  func testMachinesOpenInSettingsAndClosingReturnsToChats() {
    let app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["Machines"]))
    app.buttons["Machines"].tapWhereItIs()
    XCTAssertTrue(machinesShowing(app))
    app.buttons["Close settings"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["Ship the remote Workbench"]))
  }

  @MainActor
  func testTappingTheConversationBesideTheMenuClosesIt() {
    let app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["New chat"]))
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
    XCTAssertTrue(menuClosed(app))
  }

  @MainActor
  func testAnOfflineMacCannotStartAChatAndAnOnlineOneDoes() {
    let app = launch(["AXO_PHONE_PREVIEW_HOSTS": "1"])
    XCTAssertTrue(machinesShowing(app))
    XCTAssertFalse(app.scrollViews["settings-machines-list"].buttons["Old iMac"].isEnabled)
    app.scrollViews["settings-machines-list"].buttons["Studio"].tapWhereItIs()
    XCTAssertTrue(menuClosed(app))
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "New chat")
  }

  // Building the library on its own (`bazel test //apple/...`) compiles it for macOS, which has no UIKit.
  #if canImport(UIKit)
  @MainActor
  func testAPicturePastedIntoTheBoxIsAttached() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "2"])
    let size = CGSize(width: 40, height: 30)
    UIPasteboard.general.image = UIGraphicsImageRenderer(size: size).image { context in
      UIColor.systemPink.setFill()
      context.fill(CGRect(origin: .zero, size: size))
    }
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    composer.tap()
    // A second tap in the focused box offers Paste, for a picture alone on the clipboard too.
    composer.tap()
    let paste = app.menuItems["Paste"]
    XCTAssertTrue(paste.waitForExistence(timeout: 5), "Paste is offered for a picture")
    paste.tap()
    let preview = app.buttons["attachment-preview"].firstMatch
    XCTAssertTrue(preview.waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["Remove pasted-1.png"].exists, "remove is revealed only when selected")
    preview.tapWhereItIs()
    XCTAssertTrue(app.buttons["Remove pasted-1.png"].waitForExistence(timeout: 5), "the picture is attached as it was, a PNG")
    XCTAssertEqual(composer.value as? String ?? "", "", "and nothing is typed")
    // Words still paste as words.
    UIPasteboard.general.string = "Pasted words"
    composer.tap()
    XCTAssertTrue(paste.waitForExistence(timeout: 5))
    paste.tap()
    XCTAssertEqual(composer.value as? String, "Pasted words")
  }
  #endif

  @MainActor
  func testEachMacIsShownAsTheKindOfMacItIs() {
    let app = launch(["AXO_PHONE_PREVIEW_HOSTS": "1"])
    XCTAssertTrue(machinesShowing(app))
    // The Studio says it is a Mac Studio; the old iMac only gives an Intel identifier, which says it.
    XCTAssertTrue(app.scrollViews["settings-machines-list"].descendants(matching: .any)["host-symbol-macstudio"].waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(app.scrollViews["settings-machines-list"].descendants(matching: .any)["host-symbol-desktopcomputer"].exists)
    XCTAssertFalse(app.scrollViews["settings-machines-list"].descendants(matching: .any)["host-symbol-laptopcomputer"].exists)
    capture(app, named: "hosts-kinds-light")
  }

  @MainActor
  func testAMacIsRenamedFromMachines() {
    let app = launch(["AXO_PHONE_PREVIEW_HOSTS": "1"])
    XCTAssertTrue(machinesShowing(app))
    app.scrollViews["settings-machines-list"].buttons["Rename Studio"].tapWhereItIs()
    let alert = app.alerts["Rename Mac"]
    XCTAssertTrue(alert.waitForExistence(timeout: 5))
    let field = alert.textFields.firstMatch
    field.tap()
    // The current name is there to edit; clear it and type another.
    XCTAssertEqual(field.value as? String, "Studio")
    field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 10) + "Leo's Studio")
    alert.buttons["Save"].tap()
    XCTAssertTrue(app.scrollViews["settings-machines-list"].buttons["Leo's Studio"].waitForExistence(timeout: 5), "the row shows the new name at once")
    XCTAssertTrue(app.scrollViews["settings-machines-list"].buttons["Rename Leo's Studio"].exists)
  }

  @MainActor
  func testAppsOpenFromTheSidebarAndATokenAccountIsAddedAfterARefusal() {
    let app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["Apps"]))
    app.buttons["Apps"].tapWhereItIs()
    let gmail = app.buttons["Gmail"]
    XCTAssertTrue(gmail.waitForExistence(timeout: 10))
    XCTAssertEqual(gmail.value as? String, "Connected, 1 account", "connected apps come first")

    app.buttons["Hetzner"].tap()
    XCTAssertTrue(app.staticTexts["Needs a new token"].waitForExistence(timeout: 5) || app.staticTexts["Hetzner refused the token."].exists)
    app.buttons["Add account"].tap()
    let name = app.textFields["account-name"]
    XCTAssertTrue(name.waitForExistence(timeout: 5))
    name.tap()
    name.typeText("work")
    let token = app.secureTextFields["token-field-token"]
    token.tap()
    token.typeText("bad")
    app.buttons["add-account"].tap()
    XCTAssertTrue(app.staticTexts["Hetzner refused that token."].waitForExistence(timeout: 5), "the service's own words")

    token.tap()
    token.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 3) + "good-token")
    app.buttons["add-account"].tap()
    XCTAssertTrue(app.staticTexts["work"].waitForExistence(timeout: 5), "the new account is listed")
    XCTAssertFalse(app.buttons["add-account"].exists, "the form is gone")
  }

  @MainActor
  func testADeviceSignInShowsItsCodeAndFinishesByItself() {
    let app = launch(["AXO_PHONE_PREVIEW_APPS": "1"])
    let chatgpt = app.buttons["ChatGPT"]
    XCTAssertTrue(chatgpt.waitForExistence(timeout: 10))
    chatgpt.tap()
    app.buttons["Add account"].tap()
    let code = app.staticTexts["device-code"]
    XCTAssertTrue(code.waitForExistence(timeout: 5))
    XCTAssertEqual(code.label, "Sign-in code WDJB-MJHT")
    XCTAssertTrue(app.staticTexts["leandro@example.com"].waitForExistence(timeout: 10), "signed in once the provider said so")
    XCTAssertFalse(code.exists)
  }

  @MainActor
  func testTelegramSignsInWithANumberACodeAndThePassword() {
    let app = launch(["AXO_PHONE_PREVIEW_APPS": "1"])
    XCTAssertTrue(app.buttons["Gmail"].waitForExistence(timeout: 10))
    // Below the fold: the list makes rows as they scroll in.
    let telegram = app.buttons["Telegram"]
    for _ in 0..<6 where !telegram.isHittable { app.swipeUp() }
    telegram.tap()
    app.buttons["Add account"].tap()
    let field = app.textFields["phone-sign-in-field"]
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    field.tap()
    field.typeText("+44 7700 900123")
    app.buttons["phone-sign-in-next"].tap()

    let hint = app.staticTexts["phone-sign-in-hint"]
    XCTAssertTrue(hint.waitForExistence(timeout: 5))
    XCTAssertTrue(hint.label.contains("sent a code to your Telegram app"), hint.label)
    app.textFields["phone-sign-in-field"].tap()
    app.textFields["phone-sign-in-field"].typeText("00000")
    app.buttons["phone-sign-in-next"].tap()
    XCTAssertTrue(app.staticTexts["That code is not right. Enter the newest one."].waitForExistence(timeout: 5))
    app.textFields["phone-sign-in-field"].tap()
    app.textFields["phone-sign-in-field"].typeText("12345")
    app.buttons["phone-sign-in-next"].tap()

    let password = app.secureTextFields["phone-sign-in-field"]
    XCTAssertTrue(password.waitForExistence(timeout: 5), "the account has a password")
    XCTAssertTrue(hint.label.contains("Hint: pet."), hint.label)
    password.tap()
    password.typeText("hunter2")
    app.buttons["phone-sign-in-next"].tap()
    XCTAssertTrue(app.staticTexts["leostera"].waitForExistence(timeout: 5), "the account is listed")
    XCTAssertFalse(app.buttons["phone-sign-in-next"].exists, "the form is gone")
  }

  @MainActor
  func testMarkAllReadMarksEveryChatSeen() {
    let app = launch(["AXO_PHONE_PREVIEW_UNSEEN": "1"])
    app.buttons["Chats menu"].tapWhereItIs()
    let markAll = app.buttons["mark-all-read"]
    XCTAssertTrue(markAll.waitForExistence(timeout: 5), "shown while a chat has activity nobody here saw")
    let unseen = app.buttons.matching(NSPredicate(format: "value CONTAINS %@", "Unseen"))
    XCTAssertGreaterThan(unseen.count, 0)
    markAll.tapWhereItIs()
    XCTAssertTrue(markAll.waitForNonExistence(timeout: 5), "gone once every chat is seen")
    XCTAssertEqual(unseen.count, 0, "every chat is seen")
  }

  @MainActor
  func testTheMenuListsPinnedThenWorkingAndRecentSessions() {
    var app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertFalse(app.buttons["chat-list-mode"].exists)
    XCTAssertFalse(app.buttons["axo · Studio"].exists, "no folder titles")
    // Working leads alphabetically inside Sessions; idle/offline history remains recent-first.
    let sessions = app.buttons["chat-group-sessions"]
    XCTAssertTrue(sessions.waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["chat-group-active"].exists)
    XCTAssertFalse(app.buttons["chat-group-earlier"].exists)
    let order = ["Ship the remote Workbench", "Plan the week", "Fix the sidebar spacing", "Explain the relay",
      "Draft the release notes", "Photo library cleanup"]
    let rows = order.map { app.buttons[$0] }
    XCTAssertTrue(rows.last!.waitForExistence(timeout: 5))
    XCTAssertLessThan(sessions.frame.minY, rows[0].frame.minY)
    XCTAssertLessThan(rows[0].frame.minY, rows[1].frame.minY, "Working leads recent history")
    for (above, below) in zip(rows, rows.dropFirst()) {
      XCTAssertLessThan(above.frame.minY, below.frame.minY, "\(above.label) above \(below.label)")
    }
    XCTAssertTrue(app.staticTexts["10m"].exists, "each row says how long ago")
    XCTAssertTrue(app.staticTexts["1w"].exists)
    XCTAssertEqual(rows[0].value as? String, "on Studio, Working, 20 minutes ago", "with two Macs, each row says which")
    XCTAssertTrue((rows[5].value as? String)?.hasPrefix("on Old iMac, ") == true, "\(rows[5].value ?? "")")

    // Sessions folds away as one list and reports its complete count.
    XCTAssertEqual(sessions.value as? String, "Expanded")
    sessions.tapWhereItIs()
    XCTAssertTrue(waitUntil(5) { !app.buttons["Photo library cleanup"].exists }, "folded")
    XCTAssertTrue(app.staticTexts["6"].exists)
    sessions.tapWhereItIs()
    XCTAssertTrue(app.buttons["Photo library cleanup"].waitForExistence(timeout: 5))

    // A long press pins a chat to the top, with a pin at the end of its row.
    rows[4].press(forDuration: 0.8)
    let pin = app.buttons["Pin to the top"]
    XCTAssertTrue(pin.waitForExistence(timeout: 5))
    pin.tap()
    let pinned = app.buttons["chat-group-pinned"]
    XCTAssertTrue(pinned.waitForExistence(timeout: 5))
    XCTAssertTrue(waitUntil(5) { rows[4].frame.minY < sessions.frame.minY }, "pinned above Sessions")
    capture(app, named: "menu-grouped-light")
    XCTAssertTrue(
      waitUntil(5) { (rows[4].value as? String)?.hasPrefix("Pinned, on Studio") == true }, "\(rows[4].value ?? "")")
    capture(app, named: "menu-grouped-light")

    rows[4].press(forDuration: 0.8)
    XCTAssertTrue(app.buttons["Unpin"].waitForExistence(timeout: 5))
    app.buttons["Unpin"].tap()
    XCTAssertTrue(waitUntil(5) { !pinned.exists }, "unpinning returns the chat to Sessions")

    app.terminate()
    app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(app.buttons["chat-group-sessions"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["chat-group-active"].exists)
    XCTAssertFalse(app.buttons["chat-group-earlier"].exists)
    XCTAssertFalse(app.buttons["chat-list-mode"].exists)
  }

  @MainActor
  func testChoosingAChatOpensItAndTheNewChatButtonLeavesIt() {
    let app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["Fix the sidebar spacing"]))
    app.buttons["Fix the sidebar spacing"].tapWhereItIs()
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Fix the sidebar spacing")
    XCTAssertTrue(app.staticTexts["I'll start with the menu."].waitForExistence(timeout: 5))
    XCTAssertTrue(menuClosed(app))
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["New chat"]))
    app.buttons["New chat"].tapWhereItIs()
    let title = app.staticTexts["conversation-title"]
    XCTAssertTrue(waitUntil(5) { title.label == "New chat" }, "title: \(title.label)")
  }

  @MainActor
  func testRequestsInboxStaysGlobalAfterSwitchingChats() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "elicitation"])
    XCTAssertTrue(app.buttons["elicitationYes"].waitForExistence(timeout: 15))
    let requests = app.buttons["elicitation-bell"]
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["Search chats"]))
    app.buttons["Search chats"].tapWhereItIs()
    capture(app, named: "phone-search-with-pending-request")
    let search = app.textFields["search-field"]
    XCTAssertTrue(search.waitForExistence(timeout: 5))
    search.tap()
    search.typeText("rly")
    let relay = app.buttons.matching(identifier: "search-result")
      .matching(NSPredicate(format: "label CONTAINS %@", "Explain the relay")).firstMatch
    XCTAssertTrue(relay.waitForExistence(timeout: 5))
    relay.tapWhereItIs()
    XCTAssertTrue(menuClosed(app))
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Explain the relay")
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(requests))
    requests.tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Requests (1)"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["The agent asks you"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Delete the branch feat/old-ui? It has 3 unmerged commits."].exists)
    capture(app, named: "phone-global-requests")
    app.buttons["notification-settings"].tapWhereItIs()
    XCTAssertTrue(app.switches["notification-rich-previews"].waitForExistence(timeout: 5))
    capture(app, named: "phone-notification-settings")
    app.buttons["notification-settings-done"].tapWhereItIs()
    XCTAssertTrue(app.staticTexts["Delete the branch feat/old-ui? It has 3 unmerged commits."].waitForExistence(timeout: 5))
    app.buttons["Done"].tap()
    XCTAssertTrue(app.navigationBars["Requests (1)"].waitForNonExistence(timeout: 5))
    let currentChat = app.buttons["Explain the relay"].firstMatch
    XCTAssertTrue(hittable(currentChat), "Wait for the sidebar row to settle after dismissing Requests")
    currentChat.tapWhereItIs()
    XCTAssertTrue(menuClosed(app))
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Explain the relay")
    XCTAssertFalse(app.buttons["elicitation-bell"].isHittable, "Requests remain global, not floating over the conversation")
  }

  @MainActor
  func testAnswerFromRequestsKeepsTheCurrentConversation() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "elicitation"])
    XCTAssertTrue(app.buttons["elicitationYes"].waitForExistence(timeout: 18))
    let title = app.staticTexts["conversation-title"].label
    app.buttons["Chats menu"].tapWhereItIs()
    let requests = app.buttons["elicitation-bell"]
    XCTAssertTrue(hittable(requests))
    XCTAssertEqual(requests.label, "Requests, 1 pending")
    XCTAssertTrue(requests.isEnabled)
    requests.tapWhereItIs()
    XCTAssertTrue(app.buttons["request-conversation"].waitForExistence(timeout: 8))
    let decline = app.scrollViews["requests-list"].buttons["elicitationNo"].firstMatch
    XCTAssertTrue(decline.waitForExistence(timeout: 5))
    capture(app, named: "requests-answer")
    decline.tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Requests (1)"].waitForNonExistence(timeout: 8))
    XCTAssertFalse(app.buttons["request-conversation"].exists)
    app.buttons[title].firstMatch.tapWhereItIs()
    XCTAssertEqual(app.staticTexts["conversation-title"].label, title)
  }

  @MainActor
  func testSearchFindsAChatByName() {
    let app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["Search chats"]))
    app.buttons["Search chats"].tapWhereItIs()
    let field = app.textFields["search-field"]
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    field.tap()
    field.typeText("rly")
    let result = app.buttons.matching(identifier: "search-result")
      .matching(NSPredicate(format: "label CONTAINS %@", "Explain the relay")).firstMatch
    XCTAssertTrue(result.waitForExistence(timeout: 5))
    result.tapWhereItIs()
    XCTAssertTrue(app.staticTexts["Explain the relay"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Explain the relay")
  }

  @MainActor
  func testTheBoxsPlusOffersPhotosFilesAndPluginsInAMenuAboveIt() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "2"])
    let composer = app.textViews["composer"]
    let add = app.buttons["attach"]
    XCTAssertTrue(add.waitForExistence(timeout: 5))
    XCTAssertLessThan(composer.frame.maxY, add.frame.minY, "The persistent editor stays above its toolbar even while empty")
    capture(app, named: "composer-light")
    add.tapWhereItIs()
    let photos = app.buttons["add-photos"]
    XCTAssertTrue(photos.waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["add-files"].exists)
    XCTAssertTrue(app.buttons["add-integrations"].exists)
    XCTAssertLessThan(photos.frame.maxY, add.frame.minY, "above the +")
    capture(app, named: "composer-add-menu-light")
    app.buttons["add-integrations"].tap()
    XCTAssertTrue(app.navigationBars["Integrations"].waitForExistence(timeout: 5), "Integrations opens Settings › Integrations")
  }

  @MainActor
  func testAConversationWithRowsWiderThanTheScreenStaysInItsColumn() {
    // "Explain the relay" has four pictures in one message, a long command and a long link.
    let app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    let chat = app.buttons["Explain the relay"]
    XCTAssertTrue(chat.waitForExistence(timeout: 5))
    chat.tapWhereItIs()
    let reply = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "The relay keeps")).firstMatch
    _ = reply.waitForExistence(timeout: 5)
    capture(app, named: "conversation-wide-rows-light")
    XCTAssertTrue(reply.exists, "title: \(app.staticTexts["conversation-title"].label)")
    RunLoop.current.run(until: Date().addingTimeInterval(1))
    let mine = app.staticTexts["Here are the screenshots."]
    let width = app.windows.firstMatch.frame.width
    XCTAssertEqual(reply.frame.minX, 20, accuracy: 1, "the reply starts at the column's edge, not under it")
    XCTAssertLessThanOrEqual(mine.frame.maxX, width - 19, "the person's message ends at the column's edge")
  }

  @MainActor
  func testAToolsPicturesShowUnderItsRowAndOpenFullScreen() {
    // "Explain the relay" ends with a screenshot kept in the account's assets, and a picture read.
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "3"])
    let pictures = app.buttons.matching(identifier: "toolImage")
    XCTAssertTrue(pictures.firstMatch.waitForExistence(timeout: 5))
    XCTAssertEqual(pictures.count, 2, "the screenshot named as an asset, and the picture read")
    let header = app.buttons["toolGroupDisclosure"].firstMatch
    if header.exists {
      XCTAssertEqual(header.value as? String, "Collapsed", "Returned images survive collapsed tool groups")
      header.tapWhereItIs()
    }
    // The screenshot is downloaded and shown whole: taller than it is wide, as it was taken.
    let shot = pictures.element(boundBy: 0)
    for _ in 0..<20 where shot.frame.height <= shot.frame.width * 1.2 {
      RunLoop.current.run(until: Date().addingTimeInterval(0.25))
    }
    XCTAssertGreaterThan(shot.frame.height, shot.frame.width * 1.2, "\(shot.frame)")
    let row = app.buttons.matching(identifier: "toolRow").firstMatch
    XCTAssertEqual(row.value as? String, "Folded", "shown without opening its row")
    XCTAssertGreaterThan(shot.frame.minY, row.frame.maxY - 1, "under its row")
    capture(app, named: "tool-pictures-light")
    shot.tapWhereItIs()
    let close = app.buttons["Close image"]
    XCTAssertTrue(close.waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Share image"].waitForExistence(timeout: 5), "the downloaded bytes can be shared")
    close.tap()
    XCTAssertTrue(close.waitForNonExistence(timeout: 5))
  }

  @MainActor
  func testSettingsOpenFromTheMenu() {
    let app = launch()
    app.buttons["Chats menu"].tapWhereItIs()
    XCTAssertTrue(hittable(app.buttons["New chat"]))
    let settings = app.buttons["Settings"]
    XCTAssertTrue(hittable(settings))
    settings.tapWhereItIs()
    XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
    capture(app, named: "settings-home-light")
    app.buttons["settings-chats"].tapWhereItIs()
    XCTAssertTrue(app.staticTexts["Active for"].exists || app.buttons["Active for"].exists)
    capture(app, named: "settings-chats-light")
    app.navigationBars.buttons["Settings"].tapWhereItIs()
    let signOut = app.buttons["Sign out"]
    for _ in 0..<4 where !signOut.isHittable { app.swipeUp() }
    XCTAssertTrue(signOut.isHittable)
  }

  // MARK: - Visual snapshots (compared against apple/AxoMobile/Snapshots/Phone, see Snapshots)

  @MainActor
  func testVisualSnapshotBlankChatLight() {
    let app = launch(appearance: "light")
    XCTAssertTrue(app.textViews["composer"].exists)
    Snapshots.check(app, named: "blank-chat-light", in: self)
  }

  @MainActor
  func testVisualSnapshotConversationDark() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1"], appearance: "dark")
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "Ship the remote Workbench")
    Snapshots.check(app, named: "conversation-dark", in: self)
  }

  @MainActor
  func testVisualSnapshotComposerWithKeyboard() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1"], appearance: "light")
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 10))
    composer.tap()
    composer.typeText("Check the composer while the keyboard is open")
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    Snapshots.check(app, named: "composer-keyboard-light", in: self)
  }

  /// A short, deterministic interaction sequence, ending on a snapshot.
  @MainActor
  func testVisualInteractionSequence() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1"], appearance: "dark")
    app.buttons["Chats menu"].tap()
    XCTAssertTrue(app.buttons["Fix the sidebar spacing"].waitForExistence(timeout: 5))
    app.buttons["Fix the sidebar spacing"].tap()
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    composer.tap()
    composer.typeText("A deterministic interaction recording")
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    Snapshots.check(app, named: "interaction-composer-keyboard-dark", in: self)
  }

  // MARK: - Conversation

  @MainActor
  func testReturnStartsANewLineAndOnlySendSends() {
    let app = launch()
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    composer.tap()
    composer.typeText("First line\nSecond line")
    XCTAssertEqual(composer.value as? String, "First line\nSecond line", "Return added a line and sent nothing")
    XCTAssertEqual(app.staticTexts["conversation-title"].label, "New chat")
  }

  @MainActor
  func testAReplyBeingWrittenAndARunningToolShowAsTheyGrow() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "reply"])
    XCTAssertTrue(app.staticTexts["Using tools…"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Still waiting on the")).firstMatch.exists)
    // A running tool's row says what it runs, and shows the newest line it printed, folded.
    let row = app.buttons.matching(NSPredicate(format: "label == %@", "Run command swift test, running")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["toolLastLine"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts["toolLastLine"].label, "Test Case PhoneWorkbenchTests running")
    // Opened while it runs: what it runs, and what it printed so far.
    row.tap()
    XCTAssertTrue(app.staticTexts["toolInput"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts["toolInput"].label, "$ swift test")
    XCTAssertTrue(app.staticTexts["toolOutput"].label.contains("Compiling AxoMobileModel"), "opened, the output shows")
    // All of it, on a sheet of its own, still coming in.
    // The row opened downwards, under the composer: scrolled up to, as a person would.
    let seeAll = app.buttons["seeFullOutput"]
    for _ in 0..<3 where seeAll.frame.maxY > app.windows.firstMatch.frame.height - 300 {
      app.collectionViews.firstMatch.swipeUp(velocity: .slow)
    }
    seeAll.tap()
    XCTAssertTrue(app.staticTexts["fullOutputLines"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts["fullOutputLines"].label, "7 lines, still running")
    XCTAssertTrue(app.staticTexts["fullOutput"].label.contains("Building for debugging"))
    app.buttons["Done"].tap()
    XCTAssertTrue(app.staticTexts["fullOutputLines"].waitForNonExistence(timeout: 5))
  }

  @MainActor
  func testToolsUsedOneAfterAnotherAreABlockHeadedByWhatTheyDid() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_SUCCESSFUL_TOOLS": "1"])
    let header = app.buttons["toolGroupDisclosure"].firstMatch
    XCTAssertTrue(header.waitForExistence(timeout: 10))
    XCTAssertEqual(header.label, "Ran 2 commands, read a file")
    XCTAssertEqual(header.value as? String, "Collapsed")
    XCTAssertLessThan(header.frame.height, 45, "Completed tools occupy one sleek summary row")
    XCTAssertFalse(app.buttons["toolRow"].firstMatch.exists)
    let headerY = header.frame.minY
    header.tapWhereItIs()
    XCTAssertEqual(header.value as? String, "Expanded")
    XCTAssertEqual(header.frame.minY, headerY, accuracy: 1)
    // A finished tool's output stays folded until its row is tapped.
    let status = app.buttons.matching(NSPredicate(format: "label == %@", "Run command git status --short --branch")).firstMatch
    XCTAssertTrue(status.exists)
    XCTAssertFalse(app.staticTexts["toolOutput"].exists)
    // At the end of the chat, an opened row stays where it was and opens downwards, what was
    // below it moving down out of its way.
    let before = status.frame.minY
    status.tap()
    XCTAssertTrue(app.staticTexts["toolOutput"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["toolOutput"].label.hasPrefix("On branch main"))
    XCTAssertEqual(app.staticTexts["toolRawName"].firstMatch.label, "bash", "Expanded details retain the raw tool name")
    XCTAssertEqual(status.frame.minY, before, accuracy: 1, "the opened row stays where it was")
    let output = app.staticTexts["toolOutput"].frame
    let next = app.buttons.matching(NSPredicate(format: "label == %@", "Read file apple/AxoMobile/README.md")).firstMatch.frame
    XCTAssertGreaterThanOrEqual(next.minY, output.maxY, "the row below moved out of its way")
    // Opening the tool may scroll its header above the viewport; tap() brings it back first.
    header.tap()
    XCTAssertEqual(header.value as? String, "Collapsed")
    XCTAssertFalse(app.buttons["toolRow"].firstMatch.exists)
    header.tap()
    XCTAssertTrue(app.staticTexts["toolOutput"].waitForExistence(timeout: 5), "Tool output state survives collapsing the group")
  }

  @MainActor
  func testFailedToolGroupsStayExpanded() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1"])
    let header = app.buttons["toolGroupDisclosure"].firstMatch
    XCTAssertTrue(header.waitForExistence(timeout: 10))
    XCTAssertEqual(header.value as? String, "Expanded")
    XCTAssertTrue(app.buttons["toolRow"].firstMatch.exists)
    header.tapWhereItIs()
    XCTAssertEqual(header.value as? String, "Expanded", "A failed tool remains visible")
  }

  @MainActor
  func testTheXStopsTheReplyAtOnceWithoutAsking() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "reply"])
    let stop = app.buttons["Stop the reply"]
    XCTAssertTrue(stop.waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["Using tools…"].exists)
    stop.tap()
    XCTAssertTrue(app.staticTexts["Stopping…"].waitForExistence(timeout: 2), "stopping at once")
    XCTAssertEqual(app.alerts.count, 0, "nothing asks first")
    XCTAssertFalse(stop.isEnabled, "one stop at a time")
  }

  @MainActor
  func testNotificationOpensConversationRatherThanNotificationInbox() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_MOBILE_PREVIEW_NOTIFICATION": "1"])
    XCTAssertTrue(app.textViews["composer"].waitForExistence(timeout: 10))
    XCTAssertTrue(waitUntil(5) { app.staticTexts["conversation-title"].label == "Explain the relay" })
    XCTAssertFalse(app.navigationBars["Requests"].exists)
    capture(app, named: "notification-conversation")
  }

  @MainActor
  func testLongRequestsShowFullTextAndRightAlignedActionsWithoutExpansion() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "elicitation", "AXO_MOBILE_PREVIEW_LONG_QUESTION": "1"])
    let card = element(app, "elicitationCard")
    XCTAssertTrue(card.waitForExistence(timeout: 15))
    XCTAssertFalse(app.buttons["elicitationReview"].exists)
    let yes = app.buttons["elicitationYes"]
    let no = app.buttons["elicitationNo"]
    XCTAssertTrue(yes.waitForExistence(timeout: 5))
    XCTAssertTrue(no.exists)
    XCTAssertEqual(no.frame.maxX, card.frame.maxX, accuracy: 3)
    XCTAssertTrue(app.staticTexts["Release approval"].exists)
    let detail = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@",
      "Keep mailbox activation, public-history removal, billing changes, and native releases disabled until their separate checks pass. No real mail is sent.")).firstMatch
    XCTAssertTrue(detail.exists)
    XCTAssertGreaterThanOrEqual(detail.frame.minY - card.frame.minY, 24)
    XCTAssertGreaterThanOrEqual(card.frame.maxY - yes.frame.maxY, 24)
    capture(app, named: "full-request-right-aligned-actions")
  }

  @MainActor
  func testAQuestionCanBeAnsweredFromThePhone() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "question"])
    XCTAssertTrue(element(app, "questionCard").waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["Delete the build folder first?"].exists)
    XCTAssertTrue(app.staticTexts["Waiting for your answer"].exists)
    XCTAssertTrue(app.buttons["Yes"].isEnabled)
    app.buttons["Yes"].tap()
    XCTAssertFalse(element(app, "chat-failure").waitForExistence(timeout: 2), "the Mac took the answer")
  }

  @MainActor
  func testAQuestionAskedWhileReadingTheHistoryIsShownAboveTheMessageBox() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "elicitation"])
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "swipe from the left edge")).firstMatch.waitForExistence(timeout: 10))
    for _ in 0..<3 { app.swipeDown() }
    XCTAssertTrue(app.buttons["Jump to latest"].waitForExistence(timeout: 5), "reading the history, away from the end")
    let card = element(app, "elicitationCard")
    XCTAssertTrue(card.waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["elicitationYes"].isHittable, "the question is on screen without scrolling to it")
    let composer = app.textViews["composer"]
    XCTAssertLessThanOrEqual(card.frame.maxY, composer.frame.minY, "above the message box")
    capture(app, named: "phone-elicitation-reading-history")
  }

  @MainActor
  func testAMessageTheMacRefusesSaysNotSentAndKeepsTheWords() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "2"])
    let composer = app.textViews["composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    composer.tap()
    composer.typeText("Ship it")
    app.buttons["send-message"].tap()
    let failure = element(app, "chat-failure")
    XCTAssertTrue(failure.waitForExistence(timeout: 10))
    XCTAssertTrue(failure.label.hasPrefix("Not sent"), failure.label)
    XCTAssertEqual(composer.value as? String, "Ship it", "the words are back in the box")
  }

  @MainActor
  func testReadingHistoryStaysPutWhileTheReplyStreams() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "stream",
                      "AXO_PHONE_PREVIEW_STREAM_STEPS": "150"])
    let list = app.collectionViews["conversation-list"]
    XCTAssertTrue(list.waitForExistence(timeout: 10))
    app.buttons["play-stream"].tap()
    list.swipeDown()
    list.swipeDown()
    XCTAssertTrue(app.buttons["Jump to new message"].waitForExistence(timeout: 5))
    let height = app.windows.firstMatch.frame.height
    guard let anchor = list.cells.allElementsBoundByIndex.first(where: {
      $0.identifier.hasPrefix("conversation-row-") && $0.frame.minY > 100 && $0.frame.minY < height - 180
    }) else { return XCTFail("No historical row is visible") }
    let id = anchor.identifier
    let before = anchor.frame.minY
    RunLoop.current.run(until: Date().addingTimeInterval(2))
    let after = list.cells[id]
    XCTAssertTrue(after.exists)
    XCTAssertEqual(after.frame.minY, before, accuracy: 3, "Streaming must not move a historical row")
    XCTAssertTrue(app.buttons["Jump to new message"].isHittable)
  }

  @MainActor
  func testScrollingUpOffersAWayBackToTheEnd() {
    let app = launch(["AXO_PHONE_PREVIEW_CHAT": "1"])
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "swipe from the left edge")).firstMatch.waitForExistence(timeout: 10))
    for _ in 0..<3 { app.swipeDown() }
    let jump = app.buttons["Jump to latest"]
    XCTAssertTrue(jump.waitForExistence(timeout: 5))
    jump.tap()
    XCTAssertFalse(jump.waitForExistence(timeout: 2) && jump.isHittable, "at the end the button goes away")
  }
}
