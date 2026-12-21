import AxoClient
import AxoProtocol
import Observation
import XCTest
@testable import AxoMobileModel

@MainActor
final class LiveActivityTests: XCTestCase {
  private let streaming = #"{"message":{"role":"assistant","content":[{"type":"thinking","thinking":"Still working"}]}}"#

  private func listed(_ status: RemoteSessionStatus, in world: HostWorld, full: Bool = false) {
    let row = RemoteSession(ClientSession(hostId: world.host.hostId, sessionId: 1,
      metadata: SessionMetadata(name: "One", purpose: "Testing", statusText: "Working on it"), status: status))
    if full {
      world.model.adopt(listing: RemoteHost(hostId: world.host.hostId, hostGeneration: world.host.hostGeneration,
        label: "Studio", status: .online, sessions: [row]))
    } else { world.model.update([row]) }
  }

  private final class Changed: @unchecked Sendable { var value = false }

  func testActivityObservationChangesAtTurnBoundariesNotOnStreamedTokens() async throws {
    let world = HostWorld()
    _ = try await world.open(1, answering: Wire.opened([]))
    let started = Changed()
    withObservationTracking { _ = world.model.isWorking(in: 1) } onChange: { started.value = true }
    world.model.receive(progress: "message", snapshot: jsonValue(streaming), in: 1)
    XCTAssertTrue(started.value)
    XCTAssertTrue(world.model.isWorking(in: 1))

    let token = Changed()
    withObservationTracking { _ = world.model.isWorking(in: 1) } onChange: { token.value = true }
    world.model.receive(progress: "message", snapshot: jsonValue(
      #"{"message":{"role":"assistant","content":[{"type":"thinking","thinking":"More words, same active turn"}]}}"#), in: 1)
    XCTAssertFalse(token.value, "Streaming must not invalidate the sidebar or workbench")
    XCTAssertTrue(world.model.isWorking(in: 1))
    listed(.unavailable, in: world)
    XCTAssertTrue(token.value, "Actual settlement must still update activity observers")
    XCTAssertFalse(world.model.isWorking(in: 1))
  }

  func testRecordedHeadTracksRecordsNotStreamingAndFeedCallbacksSeeCoherentActivity() async throws {
    let world = HostWorld()
    _ = try await world.open(1, answering: Wire.opened([said(1, "Go")]))
    let chat = world.model.chat(1)
    XCTAssertEqual(chat.recordedHead, 1)
    let changed = Changed()
    withObservationTracking { _ = chat.recordedHead } onChange: { changed.value = true }
    let callbackWorking = Changed()
    chat.feed.changed = { [weak model = world.model] _ in callbackWorking.value = model?.isWorking(in: 1) == true }
    world.model.receive(progress: "message", snapshot: jsonValue(streaming), in: 1)
    XCTAssertTrue(callbackWorking.value, "Feed callbacks must see the already-published activity")
    XCTAssertFalse(changed.value, "Streaming does not move the branch checkpoint")
    chat.feed.changed = nil
    world.model.receive(records: [said(2, "Done", role: "assistant")], epoch: 1, cursor: 2, in: 1)
    XCTAssertTrue(changed.value)
    XCTAssertEqual(chat.recordedHead, 2)
    XCTAssertFalse(world.model.isWorking(in: 1))
  }

  func testLiveThinkingStaysWorkingAcrossReadyMetadataUpdatesAndRefreshUntilExplicitSettlement() async throws {
    let world = HostWorld()
    _ = try await world.open(1, answering: Wire.opened([]))
    world.model.receive(progress: "message", snapshot: jsonValue(streaming), in: 1)
    XCTAssertEqual(world.model.chats[1]?.activity, .working)
    for full in [false, true] {
      listed(.ready, in: world, full: full)
      XCTAssertEqual(world.model.chats[1]?.activity, .working)
      XCTAssertFalse(try XCTUnwrap(world.model.chats[1]).live.isEmpty)
    }
    listed(.working, in: world)
    listed(.ready, in: world)
    XCTAssertEqual(world.model.chats[1]?.activity, .idle)
    XCTAssertTrue(try XCTUnwrap(world.model.chats[1]).live.isEmpty)
  }

  func testLiveProgressInOpenResponseIsNotSettledByStaleReadyListing() async throws {
    let world = HostWorld()
    _ = try await world.open(1, answering: Wire.opened([], progress: #"[{"slot":"message","snapshot":\#(streaming)}]"#))
    XCTAssertEqual(world.model.chats[1]?.activity, .working)
    XCTAssertTrue(world.model.isWorking(in: 1))
    listed(.unavailable, in: world)
    XCTAssertEqual(world.model.chats[1]?.activity, .idle)
    XCTAssertFalse(world.model.isWorking(in: 1))
  }

  func testLiveTurnRemainsWorkingThroughToolsAndSettlesOnFinalReplyWithoutHostWorkingNotice() async throws {
    let world = HostWorld()
    _ = try await world.open(1, answering: Wire.opened([]))
    world.model.receive(records: [said(1, "run tests")], epoch: 1, cursor: 1, in: 1)
    XCTAssertEqual(world.model.chats[1]?.activity, .working)
    let call = piRecord(2, message: #"{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","id":"t1","name":"bash","arguments":{"command":"test"}}]}"#)
    world.model.receive(records: [call], epoch: 1, cursor: 2, in: 1)
    listed(.ready, in: world)
    XCTAssertEqual(world.model.chats[1]?.activity, .working)
    let result = piRecord(3, message: #"{"role":"toolResult","toolCallId":"t1","content":[{"type":"text","text":"Passed"}]}"#)
    world.model.receive(records: [result], epoch: 1, cursor: 3, in: 1)
    XCTAssertEqual(world.model.chats[1]?.activity, .working, "The assistant still owes its final reply")
    world.model.receive(records: [said(4, "All passed", role: "assistant")], epoch: 1, cursor: 4, in: 1)
    XCTAssertEqual(world.model.chats[1]?.activity, .idle)
  }

  func testClearedToolProgressAndUnavailableDoNotLeavePhantomWork() async throws {
    let world = HostWorld()
    _ = try await world.open(1, answering: Wire.opened([]))
    world.model.receive(progress: "t1", snapshot: jsonValue(#"{"partialResult":{"content":[]}}"#), in: 1)
    XCTAssertTrue(world.model.isWorking(in: 1))
    world.model.receive(progress: "t1", snapshot: .null, in: 1)
    XCTAssertFalse(world.model.isWorking(in: 1))
    world.model.receive(progress: "t1", snapshot: jsonValue(#"{"partialResult":{"content":[]}}"#), in: 1)
    listed(.unavailable, in: world)
    XCTAssertFalse(world.model.isWorking(in: 1))
  }

  func testHistoricalUnfinishedTurnAndQuestionAloneDoNotInventWorking() async throws {
    let world = HostWorld()
    _ = try await world.open(1, answering: Wire.opened([said(1, "old unanswered prompt")]))
    XCTAssertFalse(world.model.isWorking(in: 1))
    world.model.receive(progress: "question", snapshot: jsonValue(#"{"kind":"confirm","title":"Continue?"}"#), in: 1)
    XCTAssertFalse(world.model.isWorking(in: 1))
    XCTAssertEqual(world.model.chats[1]?.question?.title, "Continue?")
  }

  func testUnknownStatusWithRunningToolsIsWorkingButReadyHistoryIsNot() async throws {
    let call = piRecord(1, message: #"{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","id":"t1","name":"bash","arguments":{}}]}"#)
    let known = HostWorld()
    _ = try await known.open(1, answering: Wire.opened([call]))
    XCTAssertFalse(known.model.isWorking(in: 1), "A ready host can have old interrupted tools in history")
    let unknown = HostWorld()
    unknown.model.update([RemoteSession(hostId: unknown.host.hostId, sessionId: 1)])
    _ = try await unknown.open(1, answering: Wire.opened([call]))
    XCTAssertTrue(unknown.model.isWorking(in: 1))
  }

  func testTurnTrackingHandlesAbortsAndRebuildsAfterCuts() {
    let user = said(1, "Run tests")
    let call = piRecord(2, message: #"{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","id":"t1","name":"bash","arguments":{}}]}"#)
    var transcript = ChatTranscript(records: [user, call])
    XCTAssertTrue(transcript.hasRunningTools)
    XCTAssertTrue(transcript.hasUnsettledTurn)
    transcript.append([piRecord(3, message: #"{"role":"assistant","stopReason":"aborted","content":[]}"#)])
    XCTAssertFalse(transcript.hasRunningTools)
    XCTAssertFalse(transcript.hasUnsettledTurn)
    transcript.cut(keep: 2)
    XCTAssertTrue(transcript.hasRunningTools)
    XCTAssertTrue(transcript.hasUnsettledTurn)
    transcript.cut(keep: 1)
    XCTAssertFalse(transcript.hasRunningTools)
    XCTAssertTrue(transcript.hasUnsettledTurn)
    transcript.cut(keep: 0)
    XCTAssertFalse(transcript.hasRunningTools)
    XCTAssertFalse(transcript.hasUnsettledTurn)
  }

  func testPendingSendCountsAsWorkingBeforeHostStatusArrives() async throws {
    let world = HostWorld()
    _ = try await world.open(1, answering: Wire.opened([]))
    let sending = Task { await world.model.sendPrompt("Go") }
    let channel = try await world.channel()
    let request = try await channel.nextRequest()
    XCTAssertTrue(world.model.isWorking(in: 1))
    channel.reply(to: request.id, result: #"{"accepted":true}"#)
    _ = await sending.value
    XCTAssertTrue(world.model.isWorking(in: 1), "An accepted prompt awaits its durable receipt")
  }
}
