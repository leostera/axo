import AppKit
import AxoProtocol
import SwiftUI
import XCTest

@testable import AxoMac

@MainActor
final class QuestionsPanelTests: XCTestCase {
  /// Every waiting question shows, one after the other, with the Session that asks; a picture of
  /// the panel goes to the test outputs, to look at.
  func testThePanelListsEveryQuestionWithItsSession() throws {
    let model = ElicitationsModel(client: nil)
    model.sessionName = { $0 == 1 ? "Fix the build" : "Pay the invoice" }
    let input = InputRequest(
      app: "Safari", window: "Sign in", origin: "https://github.com",
      fields: [.init(id: "f0", label: "Password", kind: .password)], key: "QQ==")
    _ = model.apply(
      .elicitationRequested(
        Elicitation(id: "a", sessionId: 1, askedBy: .agent, message: "Delete the branch feat/old-ui?", createdAt: 1, expiresAt: 2)))
    _ = model.apply(
      .elicitationRequested(
        Elicitation(
          id: "b", sessionId: 2, askedBy: .computerUse,
          message: "Computer use wants to: click AXButton \"Pay now\" in Safari.", createdAt: 1, expiresAt: 2)))
    _ = model.apply(
      .elicitationRequested(
        Elicitation(id: "f", sessionId: 1, kind: .input, askedBy: .computerUse, message: "Fill.", input: input, createdAt: 1, expiresAt: 2)))
    let form = Elicitation.FormRequest(requestedSchema: .object([
      "type": .string("object"),
      "properties": .object([
        "device": .object(["type": .string("string"), "enum": .array([.string("mac"), .string("web")])]),
        "ready": .object(["type": .string("boolean"), "title": .string("Ready?")]),
      ]),
      "required": .array([.string("device")]),
    ]))
    _ = model.apply(
      .elicitationRequested(
        Elicitation(id: "m", sessionId: 1, kind: .form, askedBy: .agent, message: "Fill this form.", title: "MCP Form", form: form, createdAt: 1, expiresAt: 2)))
    _ = model.apply(
      .elicitationRequested(
        Elicitation(id: "u", sessionId: 2, kind: .url, askedBy: .agent, message: "Sign in on GitHub.", title: "Connect", url: .init(url: "https://github.com/login"), createdAt: 1, expiresAt: 2)))
    var closed = 0
    let hosting = NSHostingView(rootView: QuestionsList(model: model, close: { closed += 1 }))
    let size = hosting.fittingSize
    XCTAssertEqual(size.width, QuestionsList.width)
    XCTAssertGreaterThan(size.height, 250, "three questions, one under the other")
    hosting.frame = NSRect(origin: .zero, size: size)
    if let outputs = ProcessInfo.processInfo.environment["TEST_UNDECLARED_OUTPUTS_DIR"],
      let bitmap = hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds)
    {
      hosting.cacheDisplay(in: hosting.bounds, to: bitmap)
      try bitmap.representation(using: .png, properties: [:])?
        .write(to: URL(fileURLWithPath: outputs).appendingPathComponent("questions-panel.png"))
    }
    XCTAssertEqual(closed, 0)
  }

  /// The panel itself, as the menu opens it: on screen, as big as its questions, under its anchor.
  func testThePanelOpensAsBigAsItsQuestionsUnderTheMenuBarAxo() throws {
    let model = ElicitationsModel(client: nil)
    _ = model.apply(
      .elicitationRequested(
        Elicitation(id: "a", sessionId: 1, askedBy: .agent, message: "Go?", createdAt: 1, expiresAt: 2)))
    let screen = try XCTUnwrap(NSScreen.main).visibleFrame
    let anchor = NSRect(x: screen.midX - 14, y: screen.maxY, width: 28, height: 24)
    let questions = QuestionsPanel()
    questions.anchor = { anchor }
    questions.show(model)
    let panel = try XCTUnwrap(questions.panel)
    XCTAssertTrue(panel.isVisible)
    XCTAssertEqual(panel.frame.width, QuestionsList.width)
    XCTAssertGreaterThan(panel.frame.height, 60)
    XCTAssertEqual(panel.frame.midX, anchor.midX, accuracy: 1)
    XCTAssertLessThanOrEqual(panel.frame.maxY, anchor.minY)
    questions.close()
    XCTAssertFalse(panel.isVisible)
  }

  func testQuestionRowHeaderIconsMatchCrossAppParity() {
    let computerUse = Elicitation(
      id: "cu", sessionId: 1, askedBy: .computerUse, message: "Click?", createdAt: 1, expiresAt: 2)
    let agent = Elicitation(
      id: "ag", sessionId: 1, askedBy: .agent, message: "Proceed?", createdAt: 1, expiresAt: 2)
    let input = Elicitation(
      id: "in", sessionId: 1, kind: .input, askedBy: .computerUse, message: "Fill.",
      input: InputRequest(app: "Safari", window: "Sign in", origin: nil, fields: [], key: "QQ=="),
      createdAt: 1, expiresAt: 2)
    let form = Elicitation(
      id: "fm", sessionId: 1, kind: .form, askedBy: .agent, message: "Form.",
      form: .init(requestedSchema: .object([:])), createdAt: 1, expiresAt: 2)
    let url = Elicitation(
      id: "ur", sessionId: 1, kind: .url, askedBy: .agent, message: "Open.",
      url: .init(url: "https://example.com"), createdAt: 1, expiresAt: 2)

    XCTAssertEqual(QuestionRow.header(for: computerUse).title, "Before acting on your Mac")
    XCTAssertEqual(QuestionRow.header(for: computerUse).systemImage, "laptopcomputer")
    XCTAssertEqual(QuestionRow.header(for: agent).systemImage, "questionmark.bubble")
    XCTAssertEqual(QuestionRow.header(for: input).systemImage, "key.fill")
    XCTAssertEqual(QuestionRow.header(for: form).systemImage, "list.clipboard")
    XCTAssertEqual(QuestionRow.header(for: url).systemImage, "safari")
  }
}
