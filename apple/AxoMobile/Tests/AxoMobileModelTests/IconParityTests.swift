import AxoMobileModel
import Foundation
import XCTest

/// These views are iOS-only; SwiftPM checks their icon wiring and UI tests exercise the row.
final class IconParityTests: XCTestCase {
  private var mobile: URL {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
  }

  private func source(_ name: String) throws -> String {
    try String(contentsOf: mobile.appendingPathComponent("Sources/AxoMobile/\(name).swift"), encoding: .utf8)
  }

  func testMessageFooterIsInlineAndPreservesLongPressAndVoiceOver() throws {
    let view = try source("ChatMessageView")
    XCTAssertFalse(view.contains("Menu { messageActions } label:"))
    XCTAssertFalse(view.contains("\"ellipsis\""))
    XCTAssertFalse(view.contains("square.on.square"))
    XCTAssertTrue(view.contains("copied ? \"checkmark\" : \"doc.on.doc\""))
    XCTAssertTrue(view.contains(".contextMenu { messageActions }"))
    XCTAssertTrue(view.contains(".accessibilityActions { messageActions }"))
    XCTAssertTrue(view.contains(".accessibilityIdentifier(\"message-footer\")"))
    let footer = try XCTUnwrap(view.range(of: "HStack(spacing: 2)"))
    let copy = try XCTUnwrap(view.range(of: "copyButton", range: footer.lowerBound..<view.endIndex))
    let branch = try XCTUnwrap(view.range(of: "branchActions.labelStyle(.iconOnly)"))
    XCTAssertLessThan(copy.lowerBound, branch.lowerBound)
    let actions = try XCTUnwrap(view.range(of: "@ViewBuilder private var branchActions"))
    let edit = try XCTUnwrap(view.range(of: "Button(\"Edit & resend\"", range: actions.lowerBound..<view.endIndex))
    let fork = try XCTUnwrap(view.range(of: "Button(\"Fork from here\"", range: edit.lowerBound..<view.endIndex))
    let backtrack = try XCTUnwrap(view.range(of: "Button(\"Backtrack to here\"", range: fork.lowerBound..<view.endIndex))
    XCTAssertLessThan(edit.lowerBound, fork.lowerBound)
    XCTAssertLessThan(fork.lowerBound, backtrack.lowerBound)
    XCTAssertTrue(view.contains("if point.cursor < source.head"))
    XCTAssertTrue(view.contains("let source = phone.branchSource"))
    XCTAssertTrue(view.contains("if message.canEdit"))
  }

  func testRequestDeliveryToolAndComposerSymbolsMatchWeb() throws {
    let messages = try source("ChatMessageView")
    XCTAssertTrue(messages.contains("case .interrupt: \"arrow.up\""))
    XCTAssertTrue(messages.contains("case .followUp: \"text.append\""))
    XCTAssertFalse(messages.contains("questionmark.circle"))
    let tools = try source("ToolTranscriptView")
    XCTAssertTrue(tools.contains("ToolSymbol.name(for: tool.name)"))
    XCTAssertTrue(tools.contains("Image(systemName: \"xmark\")"))
    XCTAssertEqual(ToolSymbol.name(for: "codemode"), "chevron.left.forwardslash.chevron.right")
    XCTAssertEqual(ToolSymbol.name(for: "mcpScript"), "chevron.left.forwardslash.chevron.right")
    XCTAssertEqual(ToolSymbol.name(for: "edit"), "pencil")
    XCTAssertEqual(ToolSymbol.name(for: "unknown"), "wrench")
    let composer = try source("ChatComposer")
    XCTAssertTrue(composer.contains("Image(systemName: \"cube\")"))
    XCTAssertTrue(composer.contains("row(.photos, \"Photos\", \"photo\")"))
    XCTAssertFalse(composer.contains("shippingbox"))
    XCTAssertFalse(composer.contains("photo.on.rectangle"))
  }

  func testNavigationProjectAndSettingsSymbolsMatchWeb() throws {
    for name in ["WorkbenchView", "MobileProjectBreadcrumb", "ProjectDirectoryRow", "SettingsView"] {
      XCTAssertTrue(try source(name).contains("list.bullet.rectangle"), name)
    }
    for name in ["WorkbenchView", "MobileSessionDirectory", "ProjectDirectoryRow", "MobileDirectory", "MobileProjectBreadcrumb"] {
      XCTAssertFalse(try source(name).contains("pin.slash"), name)
      XCTAssertTrue(try source(name).contains("pin.fill"), name)
    }
    for name in ["MobileProjectBreadcrumb", "MobileSessionDirectory"] {
      XCTAssertTrue(try source(name).contains("circle.dotted.circle"), name)
      XCTAssertFalse(try source(name).contains("person.badge.key"), name)
    }
    XCTAssertTrue(try source("MobileDirectory").contains("clock.arrow.circlepath"))
    XCTAssertTrue(try source("AgentPicker").contains("Image(systemName: \"sparkles\")"))
    XCTAssertTrue(try source("MobileProjectEditor").contains("Button(\"New project\", systemImage: \"plus\")"))
    XCTAssertTrue(try source("MobileProjectEditor").contains("Button(\"Remove from project\", systemImage: \"xmark\")"))
    XCTAssertTrue(try source("SettingsView").contains("case .chats: \"bubble.left\""))
    XCTAssertTrue(try source("SettingsView").contains("Label(\"Appearance\", systemImage: \"circle.lefthalf.filled\")"))
    XCTAssertFalse(try source("AppsView").contains("checkmark.seal"))
    XCTAssertTrue(try source("ProjectUsageView").contains("ProjectIcon(project: project)"))
    XCTAssertFalse(try source("ProjectUsageView").contains("project.icon.symbol"))
    XCTAssertEqual(ProjectPresentation.systemSymbol("database"), "cylinder.split.1x2")
    XCTAssertNil(ProjectPresentation.systemSymbol("🦊"))
  }

  func testChatInfoAgentLogoKeepsMetadataObservationIsolated() throws {
    let info = try source("SessionInfoPanel")
    XCTAssertTrue(info.contains("if let agent = session.agent"))
    XCTAssertTrue(info.contains("Image(agent.logoName)"))
    XCTAssertTrue(info.contains("Text(agent.displayName)"))
    XCTAssertFalse(info.contains("workbench.hosts.hosts"))
    XCTAssertFalse(info.contains("workbench.hosts.sessions"))
    let workbench = try source("WorkbenchView")
    let calls = workbench.components(separatedBy: "\n").filter { $0.contains("SessionInfoPanel(") }
    XCTAssertEqual(calls.count, 2)
    XCTAssertTrue(calls.allSatisfy { $0.contains("hosts: workbench.hosts.metadata") })
  }

  func testWhatsAppLogoUsesTheExactWebAsset() throws {
    let asset = mobile.appendingPathComponent("Resources/AppLogos.xcassets/logo-whatsapp.imageset")
    let repository = mobile.deletingLastPathComponent().deletingLastPathComponent()
    XCTAssertEqual(try Data(contentsOf: asset.appendingPathComponent("whatsapp.svg")),
      try Data(contentsOf: repository.appendingPathComponent("packages/axo-web-app/src/chat/logos/whatsapp.svg")))
    let contents = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: asset.appendingPathComponent("Contents.json"))) as? [String: Any])
    let images = try XCTUnwrap(contents["images"] as? [[String: String]])
    XCTAssertEqual(images.first?["filename"], "whatsapp.svg")
  }
}
