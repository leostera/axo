import AxoProtocol
import XCTest

@testable import AxoMobileModel

/// Records are Pi session file lines (`pi/3`); `entry` builds one around a message.
func piRecord(_ cursor: Int64, message json: String) -> ClientRecord {
  ClientRecord(cursor: cursor, id: "e\(cursor)", line: #"{"type":"message","id":"e\#(cursor)","message":\#(json)}"#)
}

func jsonValue(_ json: String) -> JSONValue {
  try! JSONDecoder().decode(JSONValue.self, from: Data(json.utf8))
}

final class ChatTranscriptTests: XCTestCase {
  func testShareStagesCollapseAcrossReplayAndPageBoundaries() {
    let id = UUID().uuidString
    func stage(_ cursor: Int64, _ stage: String) -> ClientRecord {
      ClientRecord(cursor: cursor, id: "e\(cursor)", line: #"{"type":"custom","customType":"axo_share_status","data":{"operationId":"\#(id)","stage":"\#(stage)","redacted":true,"url":"https://axo.leostera.dev/s/AbCdEfGhIjKlMnOpQrStUv","shareId":"AbCdEfGhIjKlMnOpQrStUv","error":"Publication stopped."}} "#)
    }
    let preparing = stage(1, "preparing"), other = piRecord(2, message: #"{"role":"user","content":"Another message"}"#)
    let approval = stage(3, "awaitingApproval"), shared = stage(4, "shared")
    var transcript = ChatTranscript(records: [approval, shared])
    transcript.prepend(older: ChatTranscript(records: [preparing, other]))
    transcript.append([approval, shared])
    XCTAssertEqual(transcript.messages.map(\.role), [.notice, .user])
    XCTAssertEqual(transcript.messages.first?.share?.stage, .shared)
    XCTAssertEqual(transcript.messages.first?.share?.url?.host, "axo.leostera.dev")
    transcript.cut(keep: 3)
    XCTAssertEqual(transcript.messages.first?.share?.stage, .awaitingApproval)
    XCTAssertNil(transcript.messages.first?.share?.url)
    XCTAssertNil(transcript.question)
    for terminal in ["failed", "cancelled", "uncertain"] {
      transcript.append([stage(transcript.lastCursor + 1, terminal)])
      XCTAssertEqual(transcript.messages.count, 2)
      XCTAssertEqual(transcript.messages.first?.share?.stage.rawValue, terminal)
      XCTAssertEqual(transcript.messages.first?.share?.error, "Publication stopped.")
      XCTAssertNil(transcript.messages.first?.share?.url)
    }
  }

  func testSharedStatusOffersOnlyItsCanonicalPublicationLink() {
    let id = "AbCdEfGhIjKlMnOpQrStUv"
    let url = "https://axo.leostera.dev/s/\(id)/stars"
    func status(_ link: String, shareID: String?) throws -> ShareStatus {
      var data: [String: JSONValue] = [
        "operationId": .string(UUID().uuidString), "stage": .string("shared"),
        "redacted": .bool(true), "url": .string(link),
      ]
      data["shareId"] = shareID.map(JSONValue.string)
      return try XCTUnwrap(ShareStatus(.object(data)))
    }
    XCTAssertEqual(try status(url, shareID: id).url?.absoluteString, url)
    for link in [
      "https://example.test/s/\(id)", "https://person@axo.leostera.dev/s/\(id)",
      "https://axo.leostera.dev:443/s/\(id)", url + "?query", url + "#fragment", url + "/extra",
    ] {
      XCTAssertNil(try status(link, shareID: id).url)
    }
    XCTAssertNil(try status(url, shareID: nil).url)
    XCTAssertNil(try status(url, shareID: String(repeating: "X", count: 22)).url)
  }

  func testCodexCustomCodeAndCommandsAreNotRenderedAsEscapedJSON() {
    let code = #"const path = String.raw`C:\work\file.rs`; console.log(path);"#
    let input = ToolInput(name: "exec", kind: .generic, arguments: .object(["input": .string(code)]))
    XCTAssertEqual(input?.kind, .code)
    XCTAssertEqual(input?.text, code)
    let command = ToolInput(name: "functions.exec_command", kind: .shell, arguments: .object(["cmd": .string(#"Get-Content C:\work\file.rs"#)]))
    XCTAssertEqual(command?.kind, .command)
    XCTAssertEqual(command?.text, #"Get-Content C:\work\file.rs"#)
  }

  func testRecordedCompactionAndProviderLimitsDoNotExposeRawDetails() {
    let transcript = ChatTranscript(records: [
      piRecord(1, message: #"{"role":"user","content":"Keep my conversation"}"#),
      ClientRecord(cursor: 2, id: "e2", line: #"{"type":"compaction","id":"e2","summary":"private summary"}"#),
      piRecord(3, message: #"{"role":"assistant","content":[],"stopReason":"error","errorMessage":"429 insufficient_quota: private provider detail"}"#),
      piRecord(4, message: #"{"role":"assistant","content":"Partial reply","stopReason":"error","errorMessage":"context_length_exceeded"}"#),
      piRecord(5, message: #"{"role":"assistant","content":[],"stopReason":"error","errorMessage":"429 rate_limit_exceeded"}"#),
      piRecord(6, message: #"{"role":"assistant","content":[],"stopReason":"aborted","errorMessage":"insufficient_quota"}"#),
    ])
    XCTAssertEqual(transcript.messages.map(\.role), [.user, .notice, .warning, .assistant, .warning])
    XCTAssertEqual(transcript.messages.map(\.text), [
      "Keep my conversation",
      "Context compacted.",
      "Provider quota exhausted. Switch models or check your provider account.",
      "Partial reply",
      "Context limit reached. Compact the conversation or start a new session.",
    ])
  }

  func testHiddenRecoveryNoticeNeverBecomesAHumanMessage() {
    let notice = ClientRecord(cursor: 2, id: "wake", line: #"{"type":"custom_message","id":"wake","customType":"axo_restart_continuation","display":false,"content":"runtime recovery notice"}"#)
    let transcript = ChatTranscript(records: [
      piRecord(1, message: #"{"role":"user","content":"Original request"}"#), notice,
      piRecord(3, message: #"{"role":"custom","customType":"axo_restart_continuation","display":false,"content":"runtime recovery notice"}"#),
      piRecord(4, message: #"{"role":"assistant","content":"Continuing the original request"}"#),
    ])
    XCTAssertEqual(transcript.messages.map(\.text), ["Original request", "Continuing the original request"])
    XCTAssertEqual(transcript.messages.map(\.role), [.user, .assistant])
  }

  func testTerminalOnlyAndUntitledPromptsDoNotBecomeRemoteQuestionCards() {
    for kind in ["select", "editor", "custom"] {
      var transcript = ChatTranscript()
      transcript.progress(slot: "question", snapshot: jsonValue(#"{"kind":"\#(kind)"}"#))
      XCTAssertNotNil(transcript.question, "Keep the underlying waiting state; hiding is not an answer")
      XCTAssertFalse(transcript.question?.canAnswerHere ?? true)
    }
    for kind in ["confirm", "input"] {
      var transcript = ChatTranscript()
      transcript.progress(slot: "question", snapshot: jsonValue(#"{"kind":"\#(kind)","title":"A real question?"}"#))
      XCTAssertTrue(transcript.question?.canAnswerHere ?? false)
      transcript.progress(slot: "question", snapshot: jsonValue(#"{"kind":"\#(kind)","title":"  "}"#))
      XCTAssertFalse(transcript.question?.canAnswerHere ?? true)
    }
  }

  private func message(_ cursor: Int64, role: String, content: String) -> ClientRecord {
    piRecord(cursor, message: #"{"role":"\#(role)","content":\#(content)}"#)
  }

  private func record(_ cursor: Int64, _ message: String) -> ClientRecord { piRecord(cursor, message: message) }

  private func transcript(_ records: ClientRecord...) -> ChatTranscript { ChatTranscript(records: records) }

  func testAnOlderPageGoesFirstAndItsToolIsAnsweredByAResultAlreadyShown() {
    // Pi's call is on the older page; its result arrived on the newer one.
    let call = record(2, #"{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"ls"}}]}"#)
    let result = record(3, #"{"role":"toolResult","toolCallId":"c1","content":"README.md"}"#)
    var transcript = transcript(result, message(4, role: "user", content: #""thanks""#))
    transcript.prepend(older: ChatTranscript(records: [message(1, role: "user", content: #""list files""#), call]))
    XCTAssertEqual(transcript.messages.map(\.role), [.user, .tool, .user])
    XCTAssertEqual(transcript.messages[1].tool?.status, .completed)
    XCTAssertEqual(transcript.messages[1].tool?.output, "README.md")
    XCTAssertEqual(transcript.firstCursor, 1)
    XCTAssertEqual(transcript.lastCursor, 4)
  }

  func testAnOlderPageThatOverlapsWhatIsHeldIsNotPutFirst() {
    var transcript = transcript(message(2, role: "user", content: #""second""#))
    transcript.prepend(older: ChatTranscript(records: [message(1, role: "user", content: #""first""#), message(2, role: "user", content: #""second""#)]))
    XCTAssertEqual(transcript.messages.map(\.text), ["second"])
  }

  func testWholeMessagesBecomeTheConversationInOrder() {
    var transcript = ChatTranscript()
    transcript.append([message(1, role: "user", content: #""hello""#)])
    transcript.append([message(2, role: "assistant", content: #"[{"type":"text","text":"Hi there"}]"#)])
    XCTAssertEqual(transcript.messages.map(\.role), [.user, .assistant])
    XCTAssertEqual(transcript.messages.map(\.text), ["hello", "Hi there"])
    XCTAssertEqual(transcript.messages.map(\.id), ["e1", "e2"], "a message is named by its entry")
  }

  func testEntriesThatAreNotMessagesAndOtherFormatsShowNothingButAreHeld() {
    var transcript = ChatTranscript()
    transcript.append([
      ClientRecord(cursor: 1, id: "s", line: #"{"type":"session","id":"s","version":3}"#),
      ClientRecord(cursor: 2, id: "m", line: #"{"type":"model_change","id":"m"}"#),
      ClientRecord(cursor: 3, id: "x", format: "atxf/1", line: #"{"type":"message","message":{"role":"user","content":"hi"}}"#),
      ClientRecord(cursor: 4, id: nil, line: "not json"),
    ])
    XCTAssertTrue(transcript.messages.isEmpty)
    XCTAssertEqual(transcript.lastCursor, 4)
  }

  func testTextBlocksJoinAndImagesAreNamedNotShown() {
    let transcript = transcript(message(1, role: "user", content: #"[{"type":"text","text":"look"},{"type":"image"},{"type":"text","text":"at this"}]"#))
    XCTAssertEqual(transcript.messages.first?.text, "look\n[Image attachment]\nat this")
  }

  func testAToolsPicturesAreItsResultsOwnAndTheImageAssetsItsOutputNames() throws {
    let pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    let hex = String(repeating: "ab", count: 32)
    let output = #"[{"attachment":{"asset":"sha256:\#(hex)","mimeType":"image/png","name":"a.png"},"type":"image"},{"asset":"sha256:\#(hex)","mimeType":"image/png"},{"asset":"sha256:\#(String(repeating: "cd", count: 32))","mimeType":"application/pdf"}]"#
    let encoded = String(data: try JSONEncoder().encode(output), encoding: .utf8)!
    let transcript = transcript(
      record(1, #"{"role":"assistant","content":[{"type":"toolCall","id":"r","name":"read","arguments":{"path":"/tmp/a.png"}},{"type":"toolCall","id":"c","name":"codemode","arguments":{"code":"1"}}]}"#),
      record(2, #"{"role":"toolResult","toolCallId":"r","content":[{"type":"text","text":"Read image file"},{"type":"image","data":"\#(pixel)","mimeType":"image/png"}]}"#),
      record(3, #"{"role":"toolResult","toolCallId":"c","content":[{"type":"text","text":\#(encoded)}]}"#))
    let tools = transcript.messages.compactMap(\.tool)
    XCTAssertEqual(tools.first?.images, [ChatImage(id: 0, source: .data(Data(base64Encoded: pixel)!), mimeType: "image/png")])
    XCTAssertEqual(tools.last?.images, [ChatImage(id: 0, source: .asset(hex), mimeType: "image/png")], "each image asset once; not a PDF")
  }

  func testSystemMessagesAndBareToolResultsAreNotShown() {
    let transcript = transcript(message(1, role: "toolResult", content: #""output""#), message(2, role: "system", content: #""setup""#))
    XCTAssertTrue(transcript.messages.isEmpty)
  }

  func testAReplyKeepsPiOrderReasoningWordsThenTools() {
    let transcript = transcript(record(1, """
      {"role":"assistant","timestamp":1792810292069,"content":[
        {"type":"thinking","thinking":"Let me look"},
        {"type":"text","text":"Checking"},{"type":"text","text":"the repo"},
        {"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"git status","timeout":10}},
        {"type":"toolCall","id":"c2","name":"read","arguments":{"path":"README.md"}}]}
      """.replacingOccurrences(of: "\n", with: "")))
    XCTAssertEqual(transcript.messages.map(\.role), [.thinking, .assistant, .tool, .tool])
    XCTAssertEqual(transcript.messages[1].text, "Checking\nthe repo")
    XCTAssertEqual(transcript.messages.map(\.timestamp), Array(repeating: 1792810292069, count: 4))
    let shell = transcript.messages[2].tool
    XCTAssertEqual(shell?.kind, .shell)
    XCTAssertEqual(shell?.command, "git status")
    XCTAssertNil(shell?.subtitle)
    XCTAssertEqual(transcript.messages[3].tool?.subtitle, "README.md")
    XCTAssertEqual(Set(transcript.messages.map(\.id)).count, 4, "each piece has its own id")
  }

  func testAToolResultFillsInTheToolThatAskedAndDoesNotAppearAsAMessage() {
    var transcript = transcript(record(1, #"{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"ls"}}]}"#))
    XCTAssertEqual(transcript.messages.first?.tool?.status, .running)
    transcript.append([record(2, #"{"role":"toolResult","toolCallId":"c1","content":[{"type":"text","text":"a\nb"}],"isError":false}"#)])
    XCTAssertEqual(transcript.messages.count, 1)
    XCTAssertEqual(transcript.messages.first?.tool?.status, .completed)
    XCTAssertEqual(transcript.messages.first?.tool?.output, "a\nb")
  }

  func testAFailedToolIsMarkedFailed() {
    let transcript = transcript(
      record(1, #"{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"false"}}]}"#),
      record(2, #"{"role":"toolResult","toolCallId":"c1","content":"boom","isError":true}"#))
    XCTAssertEqual(transcript.messages.first?.tool?.status, .failed)
  }

  func testRecordsAlreadyHeldAreNeverAppliedTwice() {
    var transcript = transcript(message(1, role: "user", content: #""once""#))
    transcript.append([message(1, role: "user", content: #""once""#), message(2, role: "user", content: #""twice""#)])
    XCTAssertEqual(transcript.messages.map(\.text), ["once", "twice"])
  }

  func testCuttingBackDropsWhatCameAfter() {
    var transcript = transcript(
      record(1, #"{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"ls"}}]}"#),
      record(2, #"{"role":"toolResult","toolCallId":"c1","content":"done"}"#),
      message(3, role: "user", content: #""third""#))
    transcript.cut(keep: 1)
    XCTAssertEqual(transcript.lastCursor, 1)
    XCTAssertEqual(transcript.messages.count, 1)
    XCTAssertEqual(transcript.messages.first?.tool?.status, .running, "its result was cut too")
    transcript.append([message(2, role: "user", content: #""new second""#)])
    XCTAssertEqual(transcript.messages.last?.text, "new second")
  }

  func testWorkingIsWhatTheHostSays() {
    var transcript = ChatTranscript()
    XCTAssertEqual(transcript.activity, .idle)
    transcript.settle(working: true)
    XCTAssertEqual(transcript.activity, .working)
    transcript.settle(working: false)
    XCTAssertEqual(transcript.activity, .idle)
  }

  func testAMessageWithoutARoleOrBodyIsIgnored() {
    let transcript = transcript(
      ClientRecord(cursor: 1, id: "a", line: #"{"type":"message","id":"a","message":null}"#),
      record(2, #"{"content":"x"}"#),
      message(3, role: "user", content: #""   ""#))
    XCTAssertTrue(transcript.messages.isEmpty)
  }

  // MARK: - Progress

  func testTheReplyBeingWrittenShowsAsItGrowsAndGivesWayToTheWholeMessage() {
    var transcript = ChatTranscript()
    transcript.progress(slot: "message", snapshot: jsonValue(#"{"message":{"role":"assistant","content":[{"type":"text","text":"Che"}]}}"#))
    XCTAssertEqual(transcript.live.map(\.text), ["Che"])
    transcript.progress(slot: "message", snapshot: jsonValue(#"{"message":{"role":"assistant","content":[{"type":"thinking","thinking":"hm"},{"type":"text","text":"Checking"}]}}"#))
    XCTAssertEqual(transcript.live.map(\.role), [.thinking, .assistant], "each snapshot is the whole reply so far")
    XCTAssertTrue(transcript.messages.isEmpty, "nothing is part of the conversation until it is recorded")
    transcript.append([message(1, role: "assistant", content: #"[{"type":"text","text":"Checking done"}]"#)])
    XCTAssertTrue(transcript.live.isEmpty)
    XCTAssertEqual(transcript.messages.map(\.text), ["Checking done"])
  }

  func testProgressForAReplyAlreadyRecordedIsNotShownAgain() {
    // Pi stamps a reply when it starts; its progress and its record carry the same stamp.
    let snapshot = jsonValue(#"{"message":{"role":"assistant","timestamp":1792810292069,"content":[{"type":"text","text":"Checking"}]}}"#)
    var transcript = transcript(
      record(1, #"{"role":"assistant","timestamp":1792810292069,"content":[{"type":"text","text":"Checking done"}]}"#))
    transcript.progress(slot: "message", snapshot: snapshot)
    XCTAssertTrue(transcript.live.isEmpty, "a snapshot that arrives after its record, or replayed on reopening")
    XCTAssertEqual(transcript.messages.map(\.text), ["Checking done"])

    // The next reply, stamped later, shows as it is written.
    transcript.progress(
      slot: "message",
      snapshot: jsonValue(#"{"message":{"role":"assistant","timestamp":1792810299000,"content":[{"type":"text","text":"Next"}]}}"#))
    XCTAssertEqual(transcript.live.map(\.text), ["Next"])
  }

  func testAReplyRecordedOnAnOlderPageIsKnownToo() {
    var transcript = transcript(message(2, role: "user", content: #""thanks""#))
    transcript.prepend(older: ChatTranscript(records: [
      record(1, #"{"role":"assistant","timestamp":1792810292069,"content":[{"type":"text","text":"Done"}]}"#)
    ]))
    transcript.progress(
      slot: "message",
      snapshot: jsonValue(#"{"message":{"role":"assistant","timestamp":1792810292069,"content":[{"type":"text","text":"Do"}]}}"#))
    XCTAssertTrue(transcript.live.isEmpty)
  }

  func testAClearedSlotAndAUserMessageAreNoReply() {
    var transcript = ChatTranscript()
    transcript.progress(slot: "message", snapshot: jsonValue(#"{"message":{"role":"user","content":"hi"}}"#))
    XCTAssertTrue(transcript.live.isEmpty)
    transcript.progress(slot: "message", snapshot: jsonValue(#"{"message":{"role":"assistant","content":"partial"}}"#))
    transcript.progress(slot: "message", snapshot: .null)
    XCTAssertTrue(transcript.live.isEmpty)
  }

  func testARunningToolsOutputGrowsUntilItsResultIsRecorded() {
    var transcript = transcript(message(1, role: "assistant", content: #"[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"make"}}]"#))
    transcript.progress(slot: "c1", snapshot: jsonValue(#"{"toolCallId":"c1","partialResult":{"content":[{"type":"text","text":"building"}]}}"#))
    XCTAssertEqual(transcript.messages.first?.tool?.output, "building")
    XCTAssertEqual(transcript.messages.first?.tool?.status, .running)
    transcript.append([record(2, #"{"role":"toolResult","toolCallId":"c1","content":[{"type":"text","text":"built"}],"truncated":true}"#)])
    transcript.progress(slot: "c1", snapshot: jsonValue(#"{"toolCallId":"c1","partialResult":{"content":[{"type":"text","text":"late"}]}}"#))
    XCTAssertEqual(transcript.messages.first?.tool?.output, "built", "a late snapshot does not undo the result")
    XCTAssertEqual(transcript.messages.first?.tool?.outputTruncated, true)
  }

  func testOutputThatCameBeforeTheCallIsRecordedShowsOnIt() {
    var transcript = ChatTranscript()
    transcript.progress(slot: "c1", snapshot: jsonValue(#"{"partialResult":{"content":"early"}}"#))
    transcript.append([message(1, role: "assistant", content: #"[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"make"}}]"#)])
    XCTAssertEqual(transcript.messages.first?.tool?.output, "early")
  }

  func testAQuestionShowsUntilItsSlotIsCleared() {
    var transcript = ChatTranscript()
    transcript.progress(slot: "question", snapshot: jsonValue(#"{"kind":"confirm","title":"Delete the branch?"}"#))
    XCTAssertEqual(transcript.question, ChatQuestion(kind: .confirm, title: "Delete the branch?"))
    transcript.progress(slot: "question", snapshot: .null)
    XCTAssertNil(transcript.question)
    transcript.progress(slot: "question", snapshot: jsonValue(#"{"kind":"something-new"}"#))
    XCTAssertEqual(transcript.question?.kind, .custom, "an unknown kind is answered on the Mac")
  }

  func testSettlingIdleEndsAReplyAndAQuestionLeftOpen() {
    var transcript = ChatTranscript()
    transcript.settle(working: true)
    transcript.progress(slot: "message", snapshot: jsonValue(#"{"message":{"role":"assistant","content":"partial"}}"#))
    transcript.progress(slot: "question", snapshot: jsonValue(#"{"kind":"input"}"#))
    transcript.settle(working: false)
    XCTAssertEqual(transcript.activity, .idle)
    XCTAssertTrue(transcript.live.isEmpty)
    XCTAssertNil(transcript.question)
  }

  func testPicturesWithTheirDataAreShownAndOnesWithoutAreNamed() {
    var transcript = ChatTranscript()
    let png = Data([0x89, 0x50, 0x4E, 0x47]).base64EncodedString()
    transcript.append([message(1, role: "user", content: #"[{"type":"text","text":"look"},{"type":"image","data":"\#(png)","mimeType":"image/png"}]"#)])
    XCTAssertEqual(transcript.messages.first?.text, "look")
    XCTAssertEqual(transcript.messages.first?.images.map(\.source), [.data(Data([0x89, 0x50, 0x4E, 0x47]))])
    XCTAssertEqual(transcript.messages.first?.images.first?.mimeType, "image/png")
    transcript.append([message(2, role: "user", content: #"[{"type":"image","data":"cut…"}]"#)])
    XCTAssertEqual(transcript.messages.last?.text, "[Image attachment]", "a picture cut to cross the wire is named")
    transcript.append([message(3, role: "user", content: #"[{"type":"image","data":"\#(png)"}]"#)])
    XCTAssertEqual(transcript.messages.last?.text, "", "a picture alone is still a message")
    XCTAssertEqual(transcript.messages.last?.images.count, 1)
  }

  func testCloudAssetImageBlocksResolveWithoutFallbackText() throws {
    let hex1 = String(repeating: "a1", count: 32)
    let hex2 = String(repeating: "c3", count: 32)
    let badHex = String(repeating: "b2", count: 32)
    let upperHex = String(repeating: "A1", count: 32)
    let png = Data([0x89, 0x50, 0x4E, 0x47]).base64EncodedString()
    let toolOutput = #"[{"attachment":{"asset":"sha256:\#(hex1)","mimeType":"image/png","name":"shot.png"},"type":"image"},{"asset":"sha256:\#(hex2)","mimeType":"image/gif"}]"#
    let encodedToolOutput = String(data: try JSONEncoder().encode(toolOutput), encoding: .utf8)!

    let transcript = transcript(
      // Exact buildCloudUserMessageContent shape: caption + [Attached image: ...] + data-less image block.
      message(1, role: "user", content: #"""
        [
          {"type":"text","text":"check this\n\n[Attached image: board.png at axo://assets/\#(hex1) axo-asset:sha256:\#(hex1)]"},
          {"type":"image","asset":"sha256:\#(hex1)","mimeType":"image/png","name":"board.png","size":2048}
        ]
        """#),
      // Photo-only cloud user message (must render the image, NOT "[Image attachment]").
      message(2, role: "user", content: #"""
        [
          {"type":"text","text":"[Attached image: only.webp at axo://assets/\#(hex2) axo-asset:sha256:\#(hex2)]"},
          {"type":"image","asset":"sha256:\#(hex2)","mimeType":"image/webp","name":"only.webp","size":512}
        ]
        """#),
      // Remaining raster MIME types (jpeg, gif).
      message(3, role: "user", content: #"""
        [
          {"type":"image","asset":"sha256:\#(hex1)","mimeType":"image/jpeg","name":"a.jpg","size":100},
          {"type":"image","asset":"sha256:\#(hex2)","mimeType":"image/gif","name":"b.gif","size":200}
        ]
        """#),
      // Invalid hashes, missing/non-raster MIME types fall back to "[Image attachment]".
      message(4, role: "user", content: #"""
        [
          {"type":"text","text":"rejected"},
          {"type":"image","asset":"sha256:\#(badHex)","mimeType":"image/svg+xml"},
          {"type":"image","asset":"sha256:\#(badHex)","mimeType":"application/pdf"},
          {"type":"image","asset":"sha256:\#(badHex)","mimeType":"image/heic"},
          {"type":"image","asset":"sha256:../escape","mimeType":"image/png"},
          {"type":"image","asset":"sha256:\#(upperHex)","mimeType":"image/png"},
          {"type":"image","asset":"sha256:abcd","mimeType":"image/png"},
          {"type":"image","asset":"\#(badHex)","mimeType":"image/png"},
          {"type":"image","asset":"sha256:\#(badHex)\n","mimeType":"image/png"},
          {"type":"image","asset":"sha256:\#(badHex)"},
          {"type":"image","asset":123,"mimeType":"image/png"}
        ]
        """#),
      // Assistant message with asset-referenced image.
      message(5, role: "assistant", content: #"""
        [
          {"type":"text","text":"Here it is."},
          {"type":"image","asset":"sha256:\#(hex1)","mimeType":"image/jpeg"}
        ]
        """#),
      // Inline base64 data still works and takes precedence over asset; empty or invalid data falls back to valid asset.
      message(6, role: "user", content: #"""
        [
          {"type":"image","data":"\#(png)","asset":"sha256:\#(hex1)","mimeType":"image/png"},
          {"type":"image","data":"","asset":"sha256:\#(hex1)","mimeType":"image/png"},
          {"type":"image","data":"cut…","asset":"sha256:\#(hex2)","mimeType":"image/webp"}
        ]
        """#),
      // Mixed cloud image + non-image file attachment keeps the file chip line and resolves the image.
      message(7, role: "user", content: #"""
        [
          {"type":"text","text":"compare these\n\n[Attached image: board.png at axo://assets/\#(hex1) axo-asset:sha256:\#(hex1)]\n\n[Attached file: spec.pdf (application/pdf, 1.2 MB) at axo://assets/\#(hex2) axo-asset:sha256:\#(hex2)]"},
          {"type":"image","asset":"sha256:\#(hex1)","mimeType":"image/png","name":"board.png","size":2048}
        ]
        """#),
      // Tool result with rejected block + duplicate asset blocks + duplicate asset in text output deduplicates and assigns contiguous IDs.
      record(8, #"{"role":"assistant","content":[{"type":"toolCall","id":"t1","name":"codemode","arguments":{"code":"1"}}]}"#),
      record(9, #"""
        {"role":"toolResult","toolCallId":"t1","content":[
          {"type":"text","text":\#(encodedToolOutput)},
          {"type":"image","asset":"sha256:\#(badHex)","mimeType":"image/svg+xml"},
          {"type":"image","asset":"sha256:\#(hex1)","mimeType":"image/png","name":"shot.png","size":70},
          {"type":"image","asset":"sha256:\#(hex1)","mimeType":"image/png","name":"shot.png","size":70}
        ]}
        """#)
    )

    XCTAssertEqual(transcript.messages.count, 8)

    let captioned = transcript.messages[0]
    XCTAssertEqual(captioned.role, .user)
    XCTAssertEqual(captioned.text, "check this")
    XCTAssertEqual(captioned.images, [ChatImage(id: 0, source: .asset(hex1), mimeType: "image/png")])

    let imageOnly = transcript.messages[1]
    XCTAssertEqual(imageOnly.role, .user)
    XCTAssertEqual(imageOnly.text, "")
    XCTAssertEqual(imageOnly.images, [ChatImage(id: 0, source: .asset(hex2), mimeType: "image/webp")])

    let jpegAndGif = transcript.messages[2]
    XCTAssertEqual(jpegAndGif.text, "")
    XCTAssertEqual(jpegAndGif.images, [
      ChatImage(id: 0, source: .asset(hex1), mimeType: "image/jpeg"),
      ChatImage(id: 1, source: .asset(hex2), mimeType: "image/gif"),
    ])

    let rejected = transcript.messages[3]
    XCTAssertEqual(rejected.text, (["rejected"] + Array(repeating: "[Image attachment]", count: 10)).joined(separator: "\n"))
    XCTAssertEqual(rejected.images, [])

    let reply = transcript.messages[4]
    XCTAssertEqual(reply.role, .assistant)
    XCTAssertEqual(reply.text, "Here it is.")
    XCTAssertEqual(reply.images, [ChatImage(id: 0, source: .asset(hex1), mimeType: "image/jpeg")])

    let inlineAndFallback = transcript.messages[5]
    XCTAssertEqual(inlineAndFallback.text, "")
    XCTAssertEqual(inlineAndFallback.images, [
      ChatImage(id: 0, source: .data(Data([0x89, 0x50, 0x4E, 0x47])), mimeType: "image/png"),
      ChatImage(id: 1, source: .asset(hex1), mimeType: "image/png"),
      ChatImage(id: 2, source: .asset(hex2), mimeType: "image/webp"),
    ])

    let mixed = transcript.messages[6]
    XCTAssertEqual(mixed.role, .user)
    XCTAssertEqual(mixed.text, "compare these\n\n📎 spec.pdf")
    XCTAssertEqual(mixed.images, [ChatImage(id: 0, source: .asset(hex1), mimeType: "image/png")])

    let tool = try XCTUnwrap(transcript.messages[7].tool)
    XCTAssertEqual(tool.images, [
      ChatImage(id: 0, source: .asset(hex1), mimeType: "image/png"),
      ChatImage(id: 1, source: .asset(hex2), mimeType: "image/gif"),
    ])
  }

  func testCloudTerminalErrorsRenderActionableWarnings() {
    var transcript = ChatTranscript()
    transcript.append([
      message(1, role: "user", content: #""Try Gemini""#),
      record(2, #"{"role":"assistant","api":"axo-cloud","content":[],"stopReason":"error","errorMessage":"Cloud provider routes exhausted. Tried cloudflare:acct:google-ai-studio/gemini-4-neon (provider HTTP 403)."}"#),
      record(3, #"{"role":"assistant","api":"axo-cloud","content":[],"stopReason":"error","errorMessage":"Cloud provider routes exhausted. Tried cloudflare:acct:anthropic/claude-sonnet-4-6 (provider HTTP 402)."}"#),
      record(4, #"{"role":"assistant","api":"axo-cloud","content":[],"stopReason":"error","errorMessage":"Cloud provider routes exhausted. Tried cloudflare:acct:workers-ai/@cf/zai-org/glm-5.2 (provider HTTP 410)."}"#),
    ])
    XCTAssertEqual(transcript.messages.map(\.text), [
      "Try Gemini",
      "Provider authentication or permission failed (HTTP 401/403). Check your credentials, BYOK keys, or billing in Settings → Providers.",
      "Provider quota exhausted. Switch models or check your provider account.",
      "This model is unavailable or deprecated on the selected provider. Choose another model.",
    ])
  }

  func testCloudWidgetToolResultWithUIURIRendersAsWidgetPage() throws {
    let hex = String(repeating: "ab", count: 32)
    let uploadPayload = #"{"status":"exists","uri":"axo://assets/\#(hex)","uiUri":"ui://axo/widget/\#(hex)","assetRef":"sha256:\#(hex)","asset":{"asset":"sha256:\#(hex)","name":"constellation.html","size":512,"mimeType":"text/html","version":1}}"#
    let encodedPayload = String(decoding: try JSONEncoder().encode(uploadPayload), as: UTF8.self)
    var transcript = ChatTranscript()
    transcript.append([
      record(1, #"{"role":"assistant","content":[{"type":"toolCall","id":"w1","name":"files_upload_prepare","arguments":{"sha256":"\#(hex)","size":512,"name":"constellation.html","mimeType":"text/html"}}]}"#),
      record(2, #"{"role":"toolResult","toolCallId":"w1","toolName":"files_upload_prepare","content":[{"type":"text","text":\#(encodedPayload)}]}"#),
    ])
    let tool = try XCTUnwrap(transcript.messages.first?.tool)
    XCTAssertNotNil(tool.page, "Cloud toolResult with ui://axo/widget/<sha> must resolve to an AgentPage instead of raw JSON")
    XCTAssertEqual(tool.page?.hex, hex)
    XCTAssertEqual(tool.page?.title, "constellation.html")
    XCTAssertEqual(tool.page?.byteCount, 512)
    XCTAssertEqual(tool.resultPayload?["structuredContent"]?["uiUri"]?.stringValue, "ui://axo/widget/\(hex)")
  }

  @MainActor
  func testMcpfsAndLegacyAndInlineWidgetToolResultsResolveAndStayUngrouped() throws {
    let hex = String(repeating: "ef", count: 32)
    let mcpfsOutput = #"{"content":[{"type":"text","text":"Revenue $42k"}],"structuredContent":{"revenue":42000},"_meta":{"ui":{"resourceUri":"ui://stripe/revenue-chart","csp":{"connectDomains":["https://api.stripe.com"]},"prefersBorder":true}}}"#
    let encodedMcpfs = String(decoding: try JSONEncoder().encode(mcpfsOutput), as: UTF8.self)
    var transcript = ChatTranscript()
    transcript.append([
      record(1, #"{"role":"assistant","content":[{"type":"toolCall","id":"b1","name":"bash","arguments":{"command":"echo hi"}},{"type":"toolCall","id":"m1","name":"mcpfs_call","arguments":{"server":"stripe","tool":"get_revenue","arguments":{"period":"Q4"}}},{"type":"toolCall","id":"l1","name":"webview","arguments":{"title":"Stars"}}]}"#),
      record(2, #"{"role":"toolResult","toolCallId":"b1","toolName":"bash","content":[{"type":"text","text":"hi"}]}"#),
      record(3, #"{"role":"toolResult","toolCallId":"m1","toolName":"mcpfs_call","content":[{"type":"text","text":\#(encodedMcpfs)}]}"#),
      record(4, #"{"role":"toolResult","toolCallId":"l1","toolName":"webview","content":[{"type":"text","text":"Shown"}],"details":{"webview":1,"asset":"sha256:\#(hex)","title":"Stars","alt":"Star count","height":240,"size":128}}"#),
    ])

    let mcpfsTool = try XCTUnwrap(transcript.messages[1].tool)
    XCTAssertEqual(mcpfsTool.page?.source, .uiResource(uri: "ui://stripe/revenue-chart", server: "stripe"))
    XCTAssertEqual(mcpfsTool.page?.csp?.connectDomains, ["https://api.stripe.com"])
    XCTAssertEqual(mcpfsTool.page?.prefersBorder, true)
    XCTAssertEqual(mcpfsTool.widgetToolContext.effectiveArguments?["period"]?.stringValue, "Q4")
    XCTAssertEqual(mcpfsTool.widgetToolContext.result?["structuredContent"]?["revenue"]?.numberValue, 42000)

    let legacyTool = try XCTUnwrap(transcript.messages[2].tool)
    XCTAssertEqual(legacyTool.page?.hex, hex)
    XCTAssertEqual(legacyTool.page?.title, "Stars")
    XCTAssertEqual(legacyTool.page?.byteCount, 128)

    // Completed widget tools must NOT be collapsed into adjacent tool groups.
    let feed = ConversationFeed()
    feed.update(transcript: transcript, pending: [])
    XCTAssertEqual(feed.visibleItems.count, 3)
    XCTAssertNil(feed.visibleItems[1].group)
    XCTAssertNil(feed.visibleItems[2].group)
  }

  func testOlderPageBackfillsMcpfsServerWhenResultArrivedBeforeCall() throws {
    let mcpfsOutput = #"{"content":[{"type":"text","text":"ok"}],"_meta":{"ui":{"resourceUri":"ui://linear/issue/1"}}}"#
    let encodedMcpfs = String(decoding: try JSONEncoder().encode(mcpfsOutput), as: UTF8.self)
    var newer = ChatTranscript(records: [
      record(2, #"{"role":"toolResult","toolCallId":"m2","toolName":"mcpfs_call","content":[{"type":"text","text":\#(encodedMcpfs)}]}"#),
    ])
    let older = ChatTranscript(records: [
      record(1, #"{"role":"assistant","content":[{"type":"toolCall","id":"m2","name":"mcpfs_call","arguments":{"server":"linear","tool":"get_issue","arguments":{"id":"ENG-1"}}}]}"#),
    ])
    newer.prepend(older: older)
    let tool = try XCTUnwrap(newer.messages.first?.tool)
    XCTAssertEqual(tool.page?.source, .uiResource(uri: "ui://linear/issue/1", server: "linear"))
    XCTAssertEqual(tool.page?.title, "Linear · Get issue")
  }

  func testWidgetCreateToolResultResolvesWithAndWithoutLegacyDetails() throws {
    let hex = String(repeating: "12", count: 32)
    let structured = #"""
    {"webview":1,"asset":"sha256:\#(hex)","sha256":"\#(hex)","title":"Constellation","alt":"Star chart","height":260,"size":512,"mimeType":"text/html","uri":"axo://assets/\#(hex)","uiUri":"ui://axo/widget/\#(hex)","url":"https://axo.leostera.dev/w/\#(hex)","fetchUrl":"https://axo.leostera.dev/api/v1/account/assets/\#(hex)","public":true}
    """#
    let callToolResult = #"""
    {"content":[{"type":"text","text":"Shown \"Constellation\": https://axo.leostera.dev/w/\#(hex)"},{"type":"resource_link","uri":"ui://axo/widget/\#(hex)","name":"constellation.html","title":"Constellation","description":"Star chart","mimeType":"text/html;profile=mcp-app"}],"structuredContent":\#(structured),"_meta":{"ui":{"resourceUri":"ui://axo/widget/\#(hex)"}}}
    """#
    let encodedCallToolResult = String(decoding: try JSONEncoder().encode(callToolResult), as: UTF8.self)
    var transcript = ChatTranscript()
    transcript.append([
      record(1, #"{"role":"assistant","content":[{"type":"toolCall","id":"wc1","name":"widget_create","arguments":{"html":"<p>hi</p>","title":"Constellation"}},{"type":"toolCall","id":"wc2","name":"widget_create","arguments":{"html":"<p>hi</p>","title":"Constellation"}}]}"#),
      // Cloud path with `details.webview` persisted alongside JSON text
      record(2, #"{"role":"toolResult","toolCallId":"wc1","toolName":"widget_create","content":[{"type":"text","text":\#(encodedCallToolResult)}],"details":{"webview":1,"asset":"sha256:\#(hex)","title":"Constellation","alt":"Star chart","height":260,"size":512}}"#),
      // Non-Cloud / mcpfs path without `details` (uses structuredContent + resource_link + _meta)
      record(3, #"{"role":"toolResult","toolCallId":"wc2","toolName":"widget_create","content":[{"type":"text","text":\#(encodedCallToolResult)}]}"#),
    ])
    for index in [0, 1] {
      let tool = try XCTUnwrap(transcript.messages[index].tool)
      XCTAssertEqual(tool.page?.hex, hex)
      XCTAssertEqual(tool.page?.title, "Constellation")
      XCTAssertEqual(tool.page?.height, 260)
      XCTAssertEqual(tool.page?.byteCount, 512)
      XCTAssertEqual(tool.page?.openURL?.path, "/w/\(hex)")
    }
  }
}
