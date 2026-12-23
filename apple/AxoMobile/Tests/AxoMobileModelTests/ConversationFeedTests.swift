import AxoProtocol
import Observation
import XCTest

@testable import AxoMobileModel

/// The conversation's rows are made once and kept: a change changes the rows it touches in place,
/// new rows go on the end, and the list itself changes only when a row is added.
@MainActor
final class ConversationFeedTests: XCTestCase {
  private let stamp: Int64 = 1_792_810_292_069

  private func user(_ cursor: Int64, _ text: String) -> ClientRecord {
    piRecord(cursor, message: #"{"role":"user","content":"\#(text)"}"#)
  }

  private func reply(_ cursor: Int64, _ text: String, stamp: Int64? = nil, tool: Bool = false) -> ClientRecord {
    let call = tool ? #",{"type":"toolCall","id":"c\#(cursor)","name":"bash","arguments":{"command":"ls"}}"# : ""
    let time = stamp.map { #","timestamp":\#($0)"# } ?? ""
    return piRecord(cursor, message: #"{"role":"assistant"\#(time),"content":[{"type":"text","text":"\#(text)"}\#(call)]}"#)
  }

  private func words(_ text: String, stamp: Int64, tool: Bool = false) -> JSONValue {
    let call = tool ? #",{"type":"toolCall","id":"live","name":"bash","arguments":{"command":"ls"}}"# : ""
    return jsonValue(
      #"{"message":{"role":"assistant","timestamp":\#(stamp),"content":[{"type":"text","text":"\#(text)"}\#(call)]}}"#)
  }

  private func custom(_ cursor: Int64, _ type: String, _ data: String) -> ClientRecord {
    ClientRecord(cursor: cursor, id: "e\(cursor)", line: #"{"type":"custom","id":"e\#(cursor)","customType":"\#(type)","data":\#(data)}"#)
  }

  /// A feed holding a chat that is on screen, with `records` as its history.
  private func opened(_ records: [ClientRecord]) -> (ConversationFeed, ChatTranscript) {
    let feed = ConversationFeed(ticks: false)
    let transcript = ChatTranscript(records: records)
    feed.update(transcript: transcript, pending: [])
    feed.opened()
    return (feed, transcript)
  }

  /// Whether `change` makes the list itself (not a row in it) change.
  private func listChanges(_ feed: ConversationFeed, _ change: () -> Void) -> Bool {
    var changed = false
    withObservationTracking { _ = feed.items } onChange: { changed = true }
    change()
    return changed
  }

  private func ids(_ feed: ConversationFeed) -> [ObjectIdentifier] { feed.items.map(ObjectIdentifier.init) }

  /// Steps the feed's clock until nothing is being let out (at most ten seconds of it).
  private func letOut(_ feed: ConversationFeed) {
    for _ in 0..<300 where feed.items.contains(where: { $0.revealed != nil }) { feed.tick(after: 0.032) }
  }

  func testSupersededThinkingReleasesTheActualFeedBeforeItsRevealClockFinishes() {
    var (feed, transcript) = opened([user(1, "Go")])
    transcript.progress(slot: "message", snapshot: jsonValue(
      #"{"message":{"role":"assistant","timestamp":100,"content":[{"type":"thinking","thinking":"A long analysis still being revealed"}]}}"#))
    feed.update(transcript: transcript, pending: [])
    let thinking = feed.items.last
    XCTAssertNotNil(thinking?.revealed)
    transcript.append([piRecord(2, message:
      #"{"role":"assistant","timestamp":100,"content":[{"type":"thinking","thinking":"A long analysis still being revealed"},{"type":"toolCall","id":"t1","name":"bash","arguments":{}},{"type":"text","text":"The result"}]}"#)])
    feed.update(transcript: transcript, pending: [])
    XCTAssertEqual(feed.items.count, 4, "Thinking must not hide the tool or answer")
    XCTAssertTrue(feed.items[1] === thinking, "The streamed thinking row retains its identity")
    XCTAssertNil(thinking?.revealed, "Superseded thinking immediately shows all its words")
    guard case .message(let shown) = feed.items.last?.row else { return XCTFail("The answer is visible") }
    XCTAssertEqual(shown.message.text, "The result")
  }

  func testAStreamedReplyChangesItsOwnRowAndNotTheList() {
    var (feed, transcript) = opened([user(1, "hi"), reply(2, "Hello")])
    transcript.settle(working: true)
    transcript.progress(slot: "message", snapshot: words("Che", stamp: stamp))
    feed.update(transcript: transcript, pending: [])
    let held = ids(feed)
    XCTAssertEqual(held.count, 3, "the reply's first words add its row")
    for count in 1...20 {
      transcript.progress(slot: "message", snapshot: words("Checking " + String(repeating: "word ", count: count), stamp: stamp))
      XCTAssertFalse(listChanges(feed) { feed.update(transcript: transcript, pending: []) }, "update \(count) left the list alone")
    }
    XCTAssertEqual(ids(feed), held)
    guard case .message(let shown) = feed.items.last?.row else { return XCTFail("the reply") }
    XCTAssertTrue(shown.message.text.hasSuffix("word word"), "the reply's row holds the newest words")
  }

  func testAReplyKeepsItsRowFromItsFirstWordsToItsRecordEvenIfItsWordsAreClearedFirst() {
    var (feed, transcript) = opened([user(1, "hi")])
    transcript.settle(working: true)
    transcript.progress(slot: "message", snapshot: words("Done", stamp: stamp))
    feed.update(transcript: transcript, pending: [])
    let row = feed.items.last
    // The Mac clears the reply being written, and the agent goes idle, before the record arrives.
    transcript.progress(slot: "message", snapshot: .null)
    transcript.settle(working: false)
    XCTAssertFalse(listChanges(feed) { feed.update(transcript: transcript, pending: []) }, "the reply does not blink out")
    XCTAssertTrue(feed.items.last === row)
    XCTAssertTrue(feed.item("reply:\(stamp)#0") === row, "a cleared live reply stays addressable")
    transcript.append([reply(2, "Done", stamp: stamp)])
    XCTAssertFalse(listChanges(feed) { feed.update(transcript: transcript, pending: []) }, "its record takes its row")
    XCTAssertTrue(feed.items.last === row)
    guard case .message(let shown) = row?.row else { return XCTFail("the reply") }
    XCTAssertFalse(shown.isLive)
  }

  func testAMessageSentDuringAReplyStaysWhereItWasSent() {
    var (feed, transcript) = opened([user(1, "hi")])
    transcript.settle(working: true)
    transcript.progress(slot: "message", snapshot: words("Looking", stamp: stamp))
    feed.update(transcript: transcript, pending: [])
    let sent = HostWorkbenchModel.PendingPrompt(id: UUID(), text: "also this", state: .queued, behindReply: true)
    feed.update(transcript: transcript, pending: [sent])
    // The reply goes on to call a tool: a new piece, written after the message was sent.
    transcript.progress(slot: "message", snapshot: words("Looking", stamp: stamp, tool: true))
    feed.update(transcript: transcript, pending: [sent])
    // Once its first words are all out.
    letOut(feed)
    XCTAssertEqual(feed.items.map(\.id).suffix(3), ["reply:\(stamp)#0", sent.key, "reply:\(stamp)#1"])
  }

  func testAnOlderPageGoesOnTopAndTheRowsHeldStay() {
    var (feed, transcript) = opened([user(3, "third"), reply(4, "fourth")])
    let held = ids(feed)
    transcript.prepend(older: ChatTranscript(records: [user(1, "first"), reply(2, "second")]))
    feed.update(transcript: transcript, pending: [])
    XCTAssertEqual(feed.items.count, 4)
    XCTAssertEqual(Array(ids(feed).suffix(2)), held, "the rows held are the same rows, below the page")
    XCTAssertEqual(feed.items.first?.id, "e1")
  }

  func testSeveralEarlierPagesKeepTheSameMessageObjectsAndTheirOpenState() {
    var (feed, transcript) = opened([user(7, "seventh"), reply(8, "eighth")])
    let held = feed.visibleItems
    feed.toggleOpen("e8")
    for start in [Int64(5), 3, 1] {
      transcript.prepend(older: ChatTranscript(records: [user(start, "older question"), reply(start + 1, "older reply")]))
      feed.update(transcript: transcript, pending: [])
      XCTAssertEqual(Array(feed.visibleItems.suffix(2)).map(ObjectIdentifier.init), held.map(ObjectIdentifier.init))
      XCTAssertEqual(feed.visibleItems.map(\.id), (start...8).map { "e\($0)" })
      XCTAssertEqual(feed.item("e8")?.open, true)
    }
  }

  func testQueueShelfReconcilesLocalAcknowledgementWithTheLogAndRetiresOnDelivery() {
    var (feed, transcript) = opened([user(1, "hi")])
    let sent = HostWorkbenchModel.PendingPrompt(id: UUID(), text: "later", delivery: .steer, state: .queued, behindReply: true)
    let id = sent.id.uuidString.lowercased()
    feed.update(transcript: transcript, pending: [sent])
    XCTAssertEqual(feed.queuedPrompts.map(\.commandId), [id])
    XCTAssertEqual(feed.queuedPrompts.first?.delivery, .steer)
    transcript.append([custom(2, "axo.command.queued", #"{"commandId":"\#(id)","delivery":"steer","text":"later"}"#)])
    feed.update(transcript: transcript, pending: [sent])
    XCTAssertEqual(feed.queuedPrompts.map(\.text), ["later"])
    XCTAssertEqual(feed.items.filter { $0.row.queuedPrompt == nil }.map(\.id), ["e1"])
    transcript.append([custom(3, "axo.command", #"{"commandId":"\#(id)"}"#), user(4, "later")])
    feed.update(transcript: transcript, pending: [])
    XCTAssertTrue(feed.queuedPrompts.isEmpty)
    XCTAssertEqual(feed.items.filter { $0.row.queuedPrompt == nil }.map(\.id), ["e1", sent.key])
  }

  func testAQueuedPromptBecomesItsMessageInTheSameRow() {
    let command = UUID().uuidString.lowercased()
    var (feed, transcript) = opened([user(1, "hi")])
    transcript.append([custom(2, "axo.command.queued", #"{"commandId":"\#(command)","delivery":"followUp","text":"later"}"#)])
    feed.update(transcript: transcript, pending: [])
    let row = feed.items.last
    transcript.append([custom(3, "axo.command", #"{"commandId":"\#(command)"}"#), user(4, "later")])
    XCTAssertFalse(listChanges(feed) { feed.update(transcript: transcript, pending: []) })
    XCTAssertTrue(feed.items.last === row)
    guard case .message = row?.row else { return XCTFail("the queued prompt is its message now") }
  }

  func testWhatFollowsAReplyBeingLetOutIsAddedOnceItIsOut() {
    var (feed, transcript) = opened([user(1, "hi")])
    transcript.append([reply(2, "A long answer", stamp: stamp)])
    feed.update(transcript: transcript, pending: [])
    transcript.append([user(3, "thanks")])
    feed.update(transcript: transcript, pending: [])
    XCTAssertEqual(feed.items.map(\.id), ["e1", "reply:\(stamp)#0"], "the person's next message waits for the reply's words")
    let held = ids(feed)
    letOut(feed)
    XCTAssertEqual(Array(ids(feed).prefix(2)), held)
    XCTAssertEqual(feed.items.map(\.id), ["e1", "reply:\(stamp)#0", "e3"], "and is added after it")
  }

  /// What the phone's trace showed (RFD0039): a reply whose row no view ever drew held back
  /// everything after it, as its reveal waited on that view. The feed's clock lets it out alone.
  func testAReplyNoViewDrawsIsLetOutAndWhatFollowsItComes() {
    var (feed, transcript) = opened([user(1, "hi")])
    // One at a time, as they are written while the chat is on screen.
    for record in [reply(2, "Done: " + String(repeating: "word ", count: 40), stamp: stamp), user(3, "thanks"), reply(4, "Glad to help", stamp: stamp + 1)] {
      transcript.append([record])
      feed.update(transcript: transcript, pending: [])
    }
    XCTAssertEqual(feed.items.count, 2, "the reply comes out first")
    XCTAssertEqual(feed.items.last?.revealed, 0)
    var steps = 0
    while feed.items.count < 4, steps < 300 {
      feed.tick(after: 0.032)
      steps += 1
    }
    XCTAssertEqual(feed.items.map(\.id), ["e1", "reply:\(stamp)#0", "e3", "reply:\(stamp + 1)#0"], "and the rest follows")
    XCTAssertLessThan(Double(steps) * 0.032, 3, "within the time its words take")
  }

  func testLettingWordsOutChangesTheRowAndNotTheList() {
    var (feed, transcript) = opened([user(1, "hi")])
    transcript.append([reply(2, String(repeating: "word ", count: 60), stamp: stamp)])
    feed.update(transcript: transcript, pending: [])
    let row = feed.items.last
    var shown: [Int] = []
    for _ in 0..<5 {
      XCTAssertFalse(listChanges(feed) { feed.tick(after: 0.032) })
      shown.append(row?.revealed ?? -1)
    }
    XCTAssertEqual(shown, shown.sorted(), "its words come out in order")
    XCTAssertGreaterThan(shown.last ?? 0, 0)
  }

  /// The list sizes the rows the feed says changed, in the same turn (RFD0039): it is told of a
  /// row added, and of a reply growing as its words come out, and of nothing else.
  func testTheListIsToldWhichRowsChanged() {
    var (feed, transcript) = opened([user(1, "hi")])
    var told: [Set<String>] = []
    feed.changed = { told.append($0) }
    transcript.append([reply(2, String(repeating: "word ", count: 60), stamp: stamp)])
    feed.update(transcript: transcript, pending: [])
    XCTAssertEqual(told.last, ["reply:\(stamp)#0"], "a row added")
    feed.tick(after: 0.032)
    XCTAssertEqual(told.last, ["reply:\(stamp)#0"], "its words coming out")
    XCTAssertFalse(told.joined().contains("e1"), "the row above it is left alone")
  }

  func testOffScreenWhatArrivesJustShows() {
    var (feed, transcript) = opened([user(1, "hi")])
    feed.closed()
    transcript.append([reply(2, "A long answer", stamp: stamp), user(3, "thanks")])
    feed.update(transcript: transcript, pending: [])
    XCTAssertEqual(feed.items.count, 3, "nothing is held back")
    XCTAssertNil(feed.items[1].revealed)
  }

  func testACutStartsTheRowsAgain() {
    var (feed, transcript) = opened([user(1, "one"), reply(2, "two"), user(3, "three")])
    let first = feed.items.first
    let removed = feed.items.dropFirst().map(\.id)
    transcript.cut(keep: 1)
    feed.update(transcript: transcript, pending: [])
    XCTAssertEqual(feed.items.map(\.id), ["e1"])
    XCTAssertFalse(feed.items.first === first)
    XCTAssertTrue(feed.item("e1") === feed.items.first)
    for id in removed { XCTAssertNil(feed.item(id), "cut rows leave the lookup too") }
  }

  func testRemovedPromptsLeaveLookupWhileSurvivorsKeepTheirIdentityAndOrder() {
    let (feed, transcript) = opened([user(1, "hi"), reply(2, "hello")])
    let recorded = feed.items
    let first = HostWorkbenchModel.PendingPrompt(id: UUID(), text: "remove first", state: .uncertain)
    let kept = HostWorkbenchModel.PendingPrompt(id: UUID(), text: "keep", state: .uncertain)
    let last = HostWorkbenchModel.PendingPrompt(id: UUID(), text: "remove last", state: .uncertain)
    let added = HostWorkbenchModel.PendingPrompt(id: UUID(), text: "new", state: .uncertain)
    feed.update(transcript: transcript, pending: [first, kept, last])
    let removed = feed.item(first.key)
    let survivor = feed.item(kept.key)
    XCTAssertNotNil(removed)
    XCTAssertNotNil(survivor)

    feed.update(transcript: transcript, pending: [kept, added])
    XCTAssertEqual(feed.items.map(\.id), recorded.map(\.id) + [kept.key, added.key])
    XCTAssertEqual(Array(ids(feed).prefix(recorded.count)), recorded.map(ObjectIdentifier.init))
    XCTAssertTrue(feed.item(kept.key) === survivor)
    XCTAssertNil(feed.item(first.key))
    XCTAssertNil(feed.item(last.key))
    XCTAssertTrue(feed.items.allSatisfy { feed.item($0.id) === $0 })

    // Reusing a withdrawn prompt's ID must not resurrect its removed Item.
    feed.update(transcript: transcript, pending: [kept, added, first])
    XCTAssertEqual(feed.items.map(\.id), recorded.map(\.id) + [kept.key, added.key, first.key])
    XCTAssertNotNil(feed.item(first.key))
    XCTAssertFalse(feed.item(first.key) === removed)
    XCTAssertTrue(feed.item(kept.key) === survivor)
    XCTAssertTrue(feed.items.allSatisfy { feed.item($0.id) === $0 })
  }

  func testAMessageTakenBackGoes() {
    var (feed, transcript) = opened([user(1, "hi")])
    let sent = HostWorkbenchModel.PendingPrompt(id: UUID(), text: "oops", state: .uncertain)
    feed.update(transcript: transcript, pending: [sent])
    XCTAssertEqual(feed.items.count, 2)
    feed.update(transcript: transcript, pending: [])
    XCTAssertEqual(feed.items.map(\.id), ["e1"])
    _ = transcript
  }

  /// A busy chat's whole run, step by step: every row held stays where it was, and the new ones
  /// are only ever added on the end.
  func testThroughARunRowsAreOnlyAddedOnTheEnd() {
    var (feed, transcript) = opened([user(1, "start")])
    var pending: [HostWorkbenchModel.PendingPrompt] = []
    var cursor: Int64 = 1
    func step(_ name: String, _ change: () -> Void) {
      let before = ids(feed)
      change()
      feed.update(transcript: transcript, pending: pending)
      let after = ids(feed)
      XCTAssertEqual(Array(after.prefix(before.count)), before, "\(name): the rows held stay, in order, at the top")
    }
    for turn in 0..<4 {
      let stamp = self.stamp + Int64(turn)
      let prompt = HostWorkbenchModel.PendingPrompt(id: UUID(), text: "do \(turn)", state: .sent)
      step("send \(turn)") { pending.append(prompt) }
      step("receipt and message \(turn)") {
        cursor += 2
        transcript.append([
          custom(cursor - 1, "axo.command", #"{"commandId":"\#(prompt.id.uuidString.lowercased())"}"#), user(cursor, "do \(turn)"),
        ])
        pending.removeAll { $0.id == prompt.id }
        transcript.settle(working: true)
      }
      for count in 1...5 {
        step("words \(turn).\(count)") {
          transcript.progress(slot: "message", snapshot: words(String(repeating: "w ", count: count), stamp: stamp, tool: count > 3))
        }
      }
      step("cleared \(turn)") { transcript.progress(slot: "message", snapshot: .null) }
      step("record \(turn)") {
        cursor += 1
        transcript.append([reply(cursor, String(repeating: "w ", count: 5), stamp: stamp, tool: true)])
        transcript.settle(working: false)
      }
      letOut(feed)
    }
    XCTAssertEqual(feed.items.count, 1 + 4 * 3, "each turn: its message, the reply's words and its tool")
  }
}
