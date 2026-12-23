import AxoProtocol
import XCTest

@testable import AxoMobileModel

final class SystemEventTests: XCTestCase {
  private func json(_ text: String) throws -> JSONValue { try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) }
  private func origin(_ text: String) throws -> MessageOrigin { try XCTUnwrap(MessageOrigin(json(text))) }
  private func event(_ value: String, text: String = "Clean prose, not a regex header.") throws -> SystemEvent {
    try XCTUnwrap(SystemEvent.parse(text, origin: origin(value)))
  }
  private func legacy(_ text: String) throws -> SystemEvent { try XCTUnwrap(SystemEvent.parse(text)) }

  func testStructuredMailUsesDisplayAndNestedPayload() throws {
    let e = try event(#"{"kind":"mcpfs_event","server":"clankmail","eventName":"event","eventType":"mail.received","display":{"title":"You got mail!","detail":"leo@clank.im","icon":"mail"},"payload":{"address":"leo@clank.im","count":1}}"#)
    XCTAssertEqual(e.title, "Clankmail: You got mail!")
    XCTAssertEqual(e.detail, "leo@clank.im")
    XCTAssertEqual(e.category, .mail)
    XCTAssertEqual(e.icon, "envelope")
    XCTAssertTrue(try XCTUnwrap(e.jsonText).contains("leo@clank.im"))
    XCTAssertEqual(e.bodyText, "Clean prose, not a regex header.")
  }

  func testDisplayNeverPrefixesTheServerTwice() throws {
    for title in ["Clankmail: Hello", "clankmail — Hello", "Clankmail Hello"] {
      let raw: JSONValue = .object(["kind": .string("mcpfs_event"), "server": .string("clankmail"), "eventName": .string("mail.received"), "display": .object(["title": .string(title)])])
      let e = try XCTUnwrap(SystemEvent.parse("body", origin: MessageOrigin(raw)))
      XCTAssertEqual(e.title, title)
    }
    XCTAssertEqual(try event(#"{"kind":"mcpfs_event","server":"clankmail","eventName":"mail.received","display":{"title":"Clankmailer update"}}"#).title, "Clankmail: Clankmailer update")
  }

  func testAgentIsAttributedWithoutParsingItsText() throws {
    let e = try event(#"{"kind":"agent","sender":{"id":"host:agent","name":"Axo Coordinator","emoji":"🧭"}}"#, text: "[Timer: quoted human text]")
    XCTAssertEqual(e.title, "Message from 🧭 Axo Coordinator")
    XCTAssertEqual(e.category, .agent)
    XCTAssertEqual(e.icon, "arrow.left")
    XCTAssertEqual(e.bodyText, "[Timer: quoted human text]")
    XCTAssertTrue(e.metadata.contains(.init(label: "Agent ID", value: "host:agent", mono: true)))
  }

  func testAllSupervisionTonesAndCleanReasons() throws {
    for (status, suffix, tone, icon) in [("completed", "finished", SystemEvent.Tone.success, "checkmark"),
      ("blocked", "needs input", .warning, "exclamationmark.triangle"), ("failed", "failed", .error, "xmark")] {
      let raw: JSONValue = .object(["kind": .string("supervision"), "event": .string(status), "workerName": .string("SEP-3415 Alignment"), "reason": .string("Reason: Ready [elicitation request-1]")])
      let e = try XCTUnwrap(SystemEvent.parse("Use agents_get to inspect.", origin: MessageOrigin(raw)))
      XCTAssertEqual(e.title, "SEP-3415 Alignment \(suffix)")
      XCTAssertEqual(e.tone, tone)
      XCTAssertEqual(e.icon, icon)
      XCTAssertEqual(e.detail, "Ready")
    }
  }

  func testStructuredTimerKeepsItsIdentityAndLabel() throws {
    let e = try event(#"{"kind":"timer","timerId":"timer-1","label":"Check deployment"}"#, text: "Look at the release")
    XCTAssertEqual(e.title, "Timer: Check deployment")
    XCTAssertEqual(e.detail, "Look at the release")
    XCTAssertEqual(e.icon, "clock")
    XCTAssertTrue(e.metadata.contains(.init(label: "Timer ID", value: "timer-1", mono: true)))
  }

  func testGenericEventsHumanizeNamesAndPreferServerDisplay() throws {
    XCTAssertEqual(try event(#"{"kind":"mcpfs_event","server":"linear","eventName":"issueUpdated"}"#).title, "Linear: Issue updated")
    let e = try event(#"{"kind":"mcpfs_event","server":"linear","eventName":"issue.updated","display":{"title":"Build is ready","tone":"success","icon":"check"}}"#)
    XCTAssertEqual(e.title, "Linear: Build is ready")
    XCTAssertEqual(e.icon, "checkmark")
    XCTAssertEqual(e.tone, .success)
    XCTAssertEqual(e.category, .mcp)
  }

  func testAllDisplayTonesAndSemanticIcons() throws {
    for (input, expected) in [("neutral", SystemEvent.Tone.neutral), ("info", .info), ("success", .success), ("warning", .warning), ("danger", .error)] {
      for (token, symbol) in SystemEvent.displaySymbols {
        let raw: JSONValue = .object(["kind": .string("mcpfs_event"), "eventName": .string("custom"), "display": .object(["title": .string("Update"), "tone": .string(input), "icon": .string(token)])])
        let e = try XCTUnwrap(SystemEvent.parse("body", origin: MessageOrigin(raw)))
        XCTAssertEqual(e.tone, expected)
        XCTAssertEqual(e.icon, symbol)
      }
    }
  }

  func testDisplayEmojiAndControlsAreSanitized() throws {
    let e = try event(#"{"kind":"mcpfs_event","eventName":"update","display":{"title":"Ready\n now\u202e","detail":"A\tB","icon":"🎉"}}"#)
    XCTAssertEqual(e.title, "Ready now")
    XCTAssertEqual(e.detail, "A B")
    XCTAssertEqual(e.iconEmoji, "🎉")
    for token in ["<svg>", "icon=mail", "a b", "not-a-symbol", "\"🎉\""] { XCTAssertNil(SystemEvent.iconToken(token)) }
  }

  func testOnlySafeHttpsLinksAreRendered() throws {
    for raw in ["http://example.com", "javascript:alert(1)", "file:///tmp/x", "data:text/html,test", "https://user:pass@example.com", "https://example.com/a\nb", "https://example.com/a b", "/relative"] {
      XCTAssertNil(SystemEvent.safeHTTPS(raw), raw)
    }
    let e = try event(#"{"kind":"mcpfs_event","eventName":"ready","display":{"title":"Ready","url":"https://example.com/event?id=1#detail"}}"#)
    XCTAssertEqual(e.url?.absoluteString, "https://example.com/event?id=1#detail")
  }

  func testMailFallbackAndHeldCounts() throws {
    XCTAssertEqual(try event(#"{"kind":"mcpfs_event","server":"clankmail","eventName":"mail.received","payload":{"count":3,"address":"leo@clank.im"}}"#).title, "Clankmail: You got 3 new emails!")
    let held = try event(#"{"kind":"mcpfs_event","server":"clankmail","eventName":"mail.held","payload":{"from":"Leo","subject":"Ship it"}}"#)
    XCTAssertEqual(held.title, "Clankmail: Mail waiting for approval")
    XCTAssertEqual(held.detail, "Leo · Ship it")
    XCTAssertEqual(held.tone, .warning)
  }

  func testMcpfsSpecialEventsMatchWeb() throws {
    let cases = [("server.changed", "mcpfs: Tools synced"), ("resource.changed", "Linear: Resource updated"),
      ("workspace.changed", "mcpfs: Workspace updated"), ("elicitation.requested", "Linear: Approval requested"), ("elicitation.resolved", "Linear: Approval resolved")]
    for (topic, title) in cases {
      let raw: JSONValue = .object(["kind": .string("mcpfs_event"), "server": .string("linear"), "eventName": .string(topic), "payload": .object(["effect": .string("synced")])])
      let e = try XCTUnwrap(SystemEvent.parse("body", origin: MessageOrigin(raw)))
      XCTAssertEqual(e.title, title)
      XCTAssertEqual(e.category, .mcp)
    }
  }

  func testLegacyMcpfsWithFenceAndEscapedMetadata() throws {
    let raw = "[From a local program]\n\n[mcpfs event: event (clankmail)]\neventType=mail.received | id=e1 | sub=s1 | cursor=c1 | displayTitle=You got mail! | displayDetail=leo@clank.im | displayIcon=mail | displayUrl=https://example.com/e?x=%257C\n\n```json\n{\"count\":1,\"address\":\"leo@clank.im\"}\n```"
    let e = try legacy(raw)
    XCTAssertEqual(e.title, "Clankmail: You got mail!")
    XCTAssertEqual(e.detail, "leo@clank.im")
    XCTAssertTrue(e.wrappedByLocalProgram)
    XCTAssertEqual(e.rawText, raw)
    XCTAssertEqual(e.bodyText, "")
    XCTAssertTrue(e.metadata.contains(.init(label: "Subscription", value: "s1", mono: true)))
    XCTAssertNotNil(e.jsonText)
  }

  func testLegacyMalformedJsonIsStillInspectable() throws {
    let e = try legacy("[mcpfs event: resource.changed (linear)]\n\n```json\n{truncated\n```")
    XCTAssertEqual(e.title, "Linear: Resource updated")
    XCTAssertEqual(e.jsonText, "{truncated")
  }

  func testLegacySupervisionRemovesBoilerplateFromDetail() throws {
    let e = try legacy("[Supervision: completed] SEP-3415 Alignment (host:worker) — supervision sup-1\n\nFinal message: Done\nUse agents_get to inspect.")
    XCTAssertEqual(e.title, "SEP-3415 Alignment finished")
    XCTAssertEqual(e.tone, .success)
    XCTAssertEqual(e.detail, "Done")
    XCTAssertTrue(e.metadata.contains(.init(label: "Agent ID", value: "host:worker", mono: true)))
  }

  func testLegacyTimerAndEveryAgentHeader() throws {
    XCTAssertEqual(try legacy("[Timer: Deploy]\nCheck readiness").title, "Timer: Deploy")
    for header in ["[From 🧭 Axo Coordinator (host:worker)]", "[From agent: 🧭 Axo Coordinator (host:worker)]", "[From a local program]\n[From 🧭 Axo Coordinator (host:worker)]"] {
      let e = try legacy(header + "\nReady")
      XCTAssertEqual(e.title, "Message from 🧭 Axo Coordinator")
      XCTAssertEqual(e.bodyText, "Ready")
    }
    XCTAssertEqual(try legacy("[From Axo Session host:worker \"Axo Coordinator\"]\nReady").title, "Message from Axo Coordinator")
    XCTAssertEqual(try legacy("[From agent]\nReady").title, "Message from another agent")
  }

  func testLocalProgramCanExtractSenderWithoutInventingOne() throws {
    XCTAssertEqual(try legacy("[From a local program]\nSender: 🧭 Axo Coordinator (host:worker)\nReady").title, "Message from 🧭 Axo Coordinator")
    XCTAssertEqual(try legacy("[From a local program]\nHey team! Clankmail Coordinator (958775a4) here — ready").title, "Message from Clankmail Coordinator")
    for prose in ["Hello team, how is it going?", "We are here now.", "Nothing to report."] {
      XCTAssertEqual(try legacy("[From a local program]\n" + prose).title, "Message from another agent")
    }
  }

  func testHumanMessagesNeverBecomeEventBadges() {
    for text in ["Hello", "Please inspect [mcpfs event: mail.received]", "A [Timer: reminder] is useful", "[From my notes]\nUse this", "[From the report]\nRead this", "[From Alice] wrote a note", "```\n[From a local program]\n```", "", "[mcpfs event:"] {
      XCTAssertNil(SystemEvent.parse(text), text)
    }
  }

  func testInvalidOriginIsRejectedWithoutLosingHumanProse() throws {
    for value in [#"{"kind":"future"}"#, #"{"kind":"mcpfs_event"}"#, #"{"kind":"supervision","event":"unknown"}"#, #"{"kind":"agent","sender":null}"#, #"{"kind":"timer","label":42}"#, #"{"kind":"mcpfs_event","eventName":"event","display":{"title":"","tone":"danger"}}"#, #"{"kind":"mcpfs_event","eventName":"event","display":{"title":"Ready","tone":"error"}}"#] {
      XCTAssertNil(MessageOrigin(try json(value)), value)
      XCTAssertNil(SystemEvent.parse("Human text", origin: MessageOrigin(try json(value))))
    }
    let huge: JSONValue = .object(["kind": .string("agent"), "sender": .object(["name": .string(String(repeating: "😀", count: 61))])])
    XCTAssertNil(MessageOrigin(huge), "Wire string bounds count UTF-16, just like Web")
  }

  func testPi3EntryAndMessageMetadataPrecedence() throws {
    for nested in [false, true] {
      let placement = nested ? "" : #", "axoOrigin":{"kind":"timer","label":"Root timer"}"#
      let inner = nested ? #", "axoOrigin":{"kind":"agent","sender":{"name":"Worker"}}"# : ""
      let line = #"{"type":"message","id":"event","message":{"role":"user","content":"Clean text"\#(inner)}\#(placement)}"#
      let transcript = ChatTranscript(records: [ClientRecord(cursor: 1, id: "event", format: "pi/3", line: line, hash: "hash")])
      let message = try XCTUnwrap(transcript.messages.first)
      XCTAssertEqual(message.axoOrigin?.kind, nested ? .agent : .timer)
      XCTAssertEqual(message.systemEvent?.title, nested ? "Message from Worker" : "Timer: Root timer")
      XCTAssertEqual(message.text, "Clean text")
      XCTAssertFalse(message.canEdit)
    }
  }

  func testCodableAndPayloadNullRemainFirstClass() throws {
    let source = #"{"kind":"mcpfs_event","eventName":"event","payload":null}"#
    let decoded = try JSONDecoder().decode(MessageOrigin.self, from: Data(source.utf8))
    XCTAssertEqual(decoded.kind, .mcpfsEvent)
    XCTAssertEqual(decoded.payload, .null)
    XCTAssertEqual(SystemEvent.parse("body", origin: decoded)?.jsonText, "null")
  }

  func testRecordMetadataWinsButNeverClassifiesAssistantText() throws {
    let origin = #""axoOrigin":{"kind":"timer","label":"Root"}"#
    for role in ["user", "assistant"] {
      let line = #"{"type":"message","id":"e1",\#(origin),"message":{"role":"\#(role)","content":"Plain words","axoOrigin":{"kind":"agent","sender":{"name":"Nested"}}}}"#
      let record = ClientRecord(cursor: 1, id: "e1", format: "pi/3", line: line, hash: "hash")
      let message = try XCTUnwrap(ChatTranscript(records: [record]).messages.first)
      XCTAssertEqual(message.systemEvent?.title, role == "user" ? "Timer: Root" : nil)
      XCTAssertEqual(message.axoOrigin?.kind, role == "user" ? .timer : nil)
    }
  }

  func testMalformedMetadataKeepsNormalHumanEditingAndIdentity() throws {
    let line = #"{"type":"message","id":"human","axoOrigin":{"kind":"unknown"},"message":{"role":"user","content":"Just my words"}}"#
    let message = try XCTUnwrap(ChatTranscript(records: [ClientRecord(cursor: 1, id: "human", format: "pi/3", line: line, hash: "hash")]).messages.first)
    XCTAssertNil(message.axoOrigin)
    XCTAssertNil(message.systemEvent)
    XCTAssertTrue(message.canEdit)
    XCTAssertEqual(message.text, "Just my words")
    XCTAssertEqual(message.id, "human")
  }

  func testStructuredOriginCanRecoverHistoricalPayloadFence() throws {
    let e = try event(#"{"kind":"mcpfs_event","server":"linear","eventName":"issue.updated"}"#,
      text: "[mcpfs event: issue.updated]\n\n```json\n{\"title\":\"Ready\"}\n```")
    XCTAssertNotNil(e.jsonText)
    XCTAssertEqual(e.detail, "Ready")
    XCTAssertEqual(e.bodyText, "")
    XCTAssertEqual(SystemEvent.parse("Reminder", legacyOrigin: " timer ")?.category, .timer)
  }

  @MainActor
  func testExpansionRetainsIdentityAndOnlyTouchesItsOwnRow() throws {
    let record = ClientRecord(cursor: 1, id: "event", format: "pi/3", line: #"{"type":"message","id":"event","axoOrigin":{"kind":"timer","label":"Check"},"message":{"role":"user","content":"Ready"}}"#, hash: "hash")
    var transcript = ChatTranscript(records: [record])
    let feed = ConversationFeed(ticks: false)
    feed.update(transcript: transcript, pending: [])
    let item = try XCTUnwrap(feed.items.first)
    var touched: Set<String> = []
    feed.changed = { touched = $0 }
    feed.toggleOpen(item.id)
    XCTAssertTrue(item.open)
    XCTAssertEqual(touched, [item.id])
    transcript.progress(slot: "message", snapshot: try json(#"{"message":{"role":"assistant","content":"A growing reply","timestamp":123}}"#))
    feed.update(transcript: transcript, pending: [])
    XCTAssertTrue(feed.items.first === item)
    XCTAssertTrue(item.open)
    guard case .message(let shown) = item.row else { return XCTFail("Expected event") }
    XCTAssertEqual(shown.message.systemEvent?.title, "Timer: Check")
  }
}
