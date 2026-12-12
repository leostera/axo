import AxoProtocol
import XCTest

final class SessionStreamEventTests: XCTestCase {
  private func decode(_ json: String) throws -> SessionStreamEvent {
    try JSONDecoder().decode(SessionStreamEvent.self, from: Data(json.utf8))
  }

  func testPiEventDecodesAllWireFields() throws {
    let event = try decode(
      #"{"type":"pi.event","sessionId":"00000001-0000-4000-8000-000000000001","piSessionId":"pi-1","streamId":"stream-1","sequence":42,"name":"message.update","data":{"type":"message_update","message":{"role":"assistant","content":"hi"}}}"#
    )
    guard case .piEvent(let piEvent) = event else { return XCTFail("expected piEvent, got \(event)") }
    XCTAssertEqual(piEvent.sessionID, 1)
    XCTAssertEqual(piEvent.piSessionID, "pi-1")
    XCTAssertEqual(piEvent.streamID, "stream-1")
    XCTAssertEqual(piEvent.sequence, 42)
    XCTAssertEqual(piEvent.name, "message.update")
    XCTAssertEqual(piEvent.data["message"]?["role"]?.stringValue, "assistant")
    XCTAssertEqual(piEvent.data["message"]?["content"]?.stringValue, "hi")
  }

  func testPiEventMissingDataDefaultsToNull() throws {
    let event = try decode(
      #"{"type":"pi.event","sessionId":"00000001-0000-4000-8000-000000000001","piSessionId":"pi-1","streamId":"stream-1","sequence":1,"name":"agent.end"}"#
    )
    guard case .piEvent(let piEvent) = event else { return XCTFail("expected piEvent, got \(event)") }
    XCTAssertEqual(piEvent.data, .null)
  }

  func testTerminalOutputSkipsBase64PayloadDecoding() throws {
    let event = try decode(
      #"{"type":"terminal.output","sessionId":"00000001-0000-4000-8000-000000000001","shellId":2,"sequence":7,"data":"not-even-decoded"}"#
    )
    XCTAssertEqual(event, .terminalOutput(sessionID: 1, shellID: 2, sequence: 7))
  }

  func testSessionLifecycleAndIgnoredEventsDecode() throws {
    XCTAssertEqual(
      try decode(#"{"type":"session.removed","sessionId":"00000002-0000-4000-8000-000000000002"}"#),
      .sessionRemoved(sessionID: 2))
    XCTAssertEqual(
      try decode(#"{"type":"subscription.lagged"}"#),
      .subscriptionLagged)
    XCTAssertEqual(
      try decode(#"{"type":"relay.status","status":{"state":"offline"}}"#),
      .ignored(type: "relay.status"))
  }

  func testSessionPromptMethodAndResultDecode() throws {
    XCTAssertEqual(AxodMethodName.sessionPrompt.rawValue, "axo.session.prompt")
    let result = try JSONDecoder().decode(
      SessionPromptResult.self,
      from: Data(#"{"accepted":true,"queued":true}"#.utf8))
    XCTAssertEqual(result, SessionPromptResult(accepted: true, queued: true))
  }
}
