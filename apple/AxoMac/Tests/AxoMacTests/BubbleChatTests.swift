import AxoClient
import AxoProtocol
import Foundation
import XCTest

@testable import AxoMac

private final class FakeBubbleChatStream: BubbleChatEventStream, @unchecked Sendable {
  private let lock = NSLock()
  private let stream: AsyncStream<[SessionStreamEvent]>
  private let continuation: AsyncStream<[SessionStreamEvent]>.Continuation
  private var closedFlag = false

  init() {
    let (stream, continuation) = AsyncStream<[SessionStreamEvent]>.makeStream()
    self.stream = stream
    self.continuation = continuation
  }

  var isClosed: Bool {
    lock.withLock { closedFlag }
  }

  func push(_ events: [SessionStreamEvent]) {
    continuation.yield(events)
  }

  func finish() {
    continuation.finish()
  }

  func next() async -> [SessionStreamEvent]? {
    var iterator = stream.makeAsyncIterator()
    return await iterator.next()
  }

  func close() async {
    lock.withLock { closedFlag = true }
    continuation.finish()
  }
}

@MainActor
private final class FakeBubbleChatClient: AxodClient, BubbleChatDaemonClient {
  struct PromptCall: Equatable {
    let sessionID: SessionID
    let text: String
    let delivery: PromptDelivery
  }

  var streams: [FakeBubbleChatStream] = []
  var openedSessionIDs: [SessionID] = []
  var openStreamError: Error?
  var promptCalls: [PromptCall] = []
  var promptResult = SessionPromptResult(accepted: true, queued: false)
  var promptError: Error?

  func openSessionEventStream(for sessionID: SessionID) async throws -> any BubbleChatEventStream {
    openedSessionIDs.append(sessionID)
    if let openStreamError { throw openStreamError }
    if !streams.isEmpty {
      return streams.removeFirst()
    }
    let stream = FakeBubbleChatStream()
    return stream
  }

  func promptSession(
    _ sessionID: SessionID, text: String, delivery: PromptDelivery
  ) async throws -> SessionPromptResult {
    promptCalls.append(PromptCall(sessionID: sessionID, text: text, delivery: delivery))
    if let promptError { throw promptError }
    return promptResult
  }

  // MARK: - Unused AxodClient stubs

  private var unimplemented: Error { SessionCommandError("unused in BubbleChatTests") }

  func negotiate() async throws -> ProtocolNegotiation { throw unimplemented }
  func health() async throws -> DaemonHealth { throw unimplemented }
  func availableCodingAgents() async throws -> [CodingAgent] { [] }
  func listSessionSnapshot() async throws -> TerminalSessionListSnapshot { throw unimplemented }
  func openCatalogEvents() async throws -> any CatalogEvents { throw unimplemented }
  func createSession() async throws -> TerminalSession { throw unimplemented }
  func createSession(inFolder folder: String, agent: CodingAgent) async throws -> TerminalSession { throw unimplemented }
  func createSession(like sessionID: SessionID) async throws -> TerminalSession { throw unimplemented }
  var createdSession: TerminalSession?
  var requestedAgents: [CodingAgent] = []
  func createSession(agent: CodingAgent, like sessionID: SessionID?) async throws -> TerminalSession {
    requestedAgents.append(agent)
    guard let createdSession else { throw unimplemented }
    return createdSession
  }
  func planSessionFork(_ sessionID: SessionID, to destinationHostID: UUID) async throws -> SessionForkPlan { throw unimplemented }
  func forkSession(_ sessionID: SessionID, to destinationHostID: UUID, requestID: UUID, folder: String?, agent: CodingAgent?) async throws -> RemoteSession { throw unimplemented }
  func closeSession(_ sessionID: SessionID) async throws -> ClosedTerminalSession { throw unimplemented }
  func reopenClosedSession() async throws -> TerminalSession { throw unimplemented }
  func renameSession(_ sessionID: SessionID, to name: String) async throws -> TerminalSession { throw unimplemented }
  func attachedTerminalProcesses(of sessionID: SessionID) async throws -> [pid_t] { [] }
  func createShell(inSession sessionID: SessionID) async throws -> TerminalShell { throw unimplemented }
  func closeShell(_ shellID: ShellID, inSession sessionID: SessionID) async throws -> ClosedTerminalShell { throw unimplemented }
  func shellBusy(_ shellID: ShellID, inSession sessionID: SessionID) async throws -> TerminalShellBusy { throw unimplemented }
  func setLayout(_ layout: SessionLayout, forSession sessionID: SessionID) async throws { throw unimplemented }
  func setViewport(_ viewport: ClientViewport) async throws { throw unimplemented }
  func restartPi(shellID: ShellID, inSession sessionID: SessionID, automatically: Bool) async throws -> TerminalSession { throw unimplemented }
  func listPeerSessions() async throws -> PeerSessionList { throw unimplemented }
  func openPeerSession(_ sessionID: SessionID, on hostID: String) async throws -> PeerSession { throw unimplemented }
  func closePeerSession(_ sessionID: SessionID, on hostID: String) async throws { throw unimplemented }
}

@MainActor
final class BubbleChatTests: XCTestCase {
  private func makeSession(
    id: SessionID = 1,
    piSessionFile: String? = nil,
    lastMessageAt: Int64? = nil,
    status: TerminalSessionStatus? = .ready
  ) -> TerminalSession {
    TerminalSession(
      id: id,
      folder: "/tmp/bubble-test",
      shells: [],
      piSessionFile: piSessionFile,
      name: "Bubble",
      lastMessageAt: lastMessageAt,
      createdAt: 100,
      status: status)
  }

  private func json(_ raw: String) -> JSONValue {
    try! JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8))
  }

  private func piEvent(
    sessionID: SessionID = 1,
    sequence: UInt64,
    name: String,
    data rawJSON: String
  ) -> SessionStreamEvent {
    .piEvent(
      PiSessionEvent(
        sessionID: sessionID,
        piSessionID: "pi-1",
        streamID: "stream-1",
        sequence: sequence,
        name: name,
        data: json(rawJSON)))
  }

  private func waitUntil(
    timeout: Duration = .seconds(2),
    _ predicate: @MainActor () -> Bool
  ) async throws {
    let deadline = ContinuousClock.now + timeout
    while !predicate() {
      if ContinuousClock.now >= deadline {
        XCTFail("Timed out waiting for condition")
        return
      }
      try await Task.sleep(for: .milliseconds(10))
    }
  }

  private func writeTempTranscript(_ lines: [String]) throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("bubble-chat-\(UUID().uuidString).jsonl")
    let content = lines.joined(separator: "\n") + "\n"
    try content.write(to: url, atomically: true, encoding: .utf8)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  func testNewChatOpensByIDWithoutSendingAndKeepsNewerCatalogEvent() async throws {
    let client = FakeBubbleChatClient()
    let sessions = SessionsModel(client: client)
    client.createdSession = makeSession(id: 17, status: .starting)
    let id = try await sessions.createChat()
    XCTAssertEqual(id, 17)
    XCTAssertEqual(client.requestedAgents, [sessions.defaultCodingAgent])
    XCTAssertEqual(sessions.session(for: id)?.status, .starting)
    await sessions.apply(.sessionSnapshot(makeSession(id: id, status: .ready)))
    XCTAssertEqual(sessions.sessions.map(\.id), [id])
    XCTAssertEqual(sessions.session(for: id)?.status, .ready)
    XCTAssertTrue(client.promptCalls.isEmpty)
  }

  func testLoadsBoundedTranscriptFromPiSessionFile() throws {
    let url = try writeTempTranscript([
      #"{"type":"session","version":3,"id":"s1"}"#,
      #"{"type":"custom_message","id":"h1","customType":"axo_restart_continuation","display":false,"content":"hidden"}"#,
      #"{"type":"message","id":"e1","message":{"role":"user","content":"First","timestamp":1000}}"#,
      #"{"type":"message","id":"e2","message":{"role":"assistant","content":[{"type":"thinking","thinking":"secret"},{"type":"text","text":"Reply 1"}],"timestamp":1001}}"#,
      #"{"type":"compaction","id":"c1","summary":"private"}"#,
      #"{"type":"message","id":"e3","message":{"role":"user","content":"Second","timestamp":2000}}"#,
      #"{"type":"message","id":"e4","message":{"role":"assistant","content":[{"type":"text","text":"Reply 2"}],"stopReason":"error","errorMessage":"429 insufficient_quota: secret key","timestamp":2001}}"#,
    ])

    let full = try XCTUnwrap(BubbleChatTranscript.load(fromFileAt: url.path, maxMessages: 10))
    XCTAssertEqual(full.messages.map(\.role), [.user, .assistant, .system, .user, .assistant, .system])
    XCTAssertEqual(full.messages.map(\.text), [
      "First",
      "Reply 1",
      "Context compacted.",
      "Second",
      "Reply 2",
      "Provider quota exhausted. Switch models or check your provider account.",
    ])

    let bounded = try XCTUnwrap(BubbleChatTranscript.load(fromFileAt: url.path, maxMessages: 3))
    XCTAssertEqual(bounded.messages.count, 3)
    XCTAssertEqual(bounded.messages.map(\.text), [
      "Second",
      "Reply 2",
      "Provider quota exhausted. Switch models or check your provider account.",
    ])
  }

  func testExtractsInlineWidgetHTMLAndMCPAppHTML() throws {
    let mcpHTML = "<!doctype html><html><body><h1>MCP App</h1></body></html>"
    let base64HTML = Data("<p>From Blob</p>".utf8).base64EncodedString()
    let widgetHTML = "<!doctype html><html><body><svg></svg></body></html>"

    let url = try writeTempTranscript([
      #"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"toolCall","id":"call-w","name":"widget","arguments":{"title":"Chart","alt":"Bar chart","html":"<!doctype html><html><body><svg></svg></body></html>"}}],"timestamp":100}}"#,
      #"{"type":"message","id":"r1","message":{"role":"toolResult","toolCallId":"call-w","toolName":"widget","content":[{"type":"text","text":"Shown \"Chart\""}],"details":{"webview":1,"title":"Chart"}}}"#,
      #"{"type":"message","id":"a2","message":{"role":"assistant","content":[{"type":"toolCall","id":"call-m","name":"mcp_dashboard","arguments":{"query":"cpu"}}],"timestamp":200}}"#,
      #"{"type":"message","id":"r2","message":{"role":"toolResult","toolCallId":"call-m","toolName":"mcp_dashboard","content":[{"type":"text","text":"Dashboard ready"},{"type":"resource","resource":{"uri":"ui://dash","mimeType":"text/html;profile=mcp-app","text":"<!doctype html><html><body><h1>MCP App</h1></body></html>"}}]}}"#,
      #"{"type":"message","id":"r3","message":{"role":"toolResult","toolCallId":"call-b","toolName":"mcp_blob","content":[{"type":"resource","resource":{"uri":"ui://blob","mimeType":"text/html; profile=mcp-app","blob":"\#(base64HTML)"}}]}}"#,
    ])

    let transcript = try XCTUnwrap(BubbleChatTranscript.load(fromFileAt: url.path))
    XCTAssertEqual(transcript.messages.count, 3)
    XCTAssertEqual(transcript.messages[0].role, .tool)
    XCTAssertEqual(transcript.messages[0].appHTML, widgetHTML)
    XCTAssertTrue(transcript.messages[0].text.contains("Widget: Chart"))

    XCTAssertEqual(transcript.messages[1].role, .tool)
    XCTAssertEqual(transcript.messages[1].appHTML, mcpHTML)
    let context = try XCTUnwrap(transcript.messages[1].appContext)
    XCTAssertEqual(context.arguments, ["query": .string("cpu")])
    XCTAssertEqual(context.result?["content"], .array([.object(["type": .string("text"), "text": .string("Dashboard ready")])]))
    XCTAssertNil(transcript.messages[0].appContext?.arguments?["html"])
    XCTAssertFalse(transcript.messages[1].text.contains("<h1>MCP App</h1>"))

    XCTAssertEqual(transcript.messages[2].role, .tool)
    XCTAssertEqual(transcript.messages[2].appHTML, "<p>From Blob</p>")

    // Oversized HTML (> 1 MiB) is rejected.
    let huge = String(repeating: "a", count: BubbleChatHTML.maxInlineHTMLBytes + 1)
    XCTAssertNil(BubbleChatHTML.validatedHTML(huge))
  }

  func testEventDrivenStreamingAndToolUpdatesWithoutPolling() async throws {
    let client = FakeBubbleChatClient()
    let stream = FakeBubbleChatStream()
    client.streams = [stream]

    let chat = BubbleChat(session: makeSession(), client: client)
    chat.start()
    try await waitUntil { client.openedSessionIDs == [1] }

    // Live assistant streaming updates in place without duplicates.
    stream.push([
      piEvent(
        sequence: 1, name: "message.update",
        data: #"{"type":"message_update","message":{"role":"assistant","timestamp":500,"content":[{"type":"text","text":"Hel"}]}}"#),
    ])
    try await waitUntil { chat.messages.map(\.text) == ["Hel"] }

    stream.push([
      piEvent(
        sequence: 2, name: "message.update",
        data: #"{"type":"message_update","message":{"role":"assistant","timestamp":500,"content":[{"type":"text","text":"Hello world"}]}}"#),
    ])
    try await waitUntil { chat.messages.map(\.text) == ["Hello world"] }
    XCTAssertEqual(chat.messages.count, 1)

    // Finalize message and stream a tool call returning text/html;profile=mcp-app.
    stream.push([
      piEvent(
        sequence: 3, name: "message.end",
        data: #"{"type":"message_end","message":{"role":"assistant","timestamp":500,"content":[{"type":"text","text":"Hello world"},{"type":"toolCall","id":"t1","name":"chart_tool","arguments":{"query":"sales"}}]}}"#),
      piEvent(
        sequence: 4, name: "tool.start",
        data: #"{"toolCallId":"t1","toolName":"chart_tool","args":{"query":"sales"}}"#),
      piEvent(
        sequence: 5, name: "tool.end",
        data: #"{"toolCallId":"t1","toolName":"chart_tool","isError":false,"result":{"content":[{"type":"text","text":"Rendered chart"},{"type":"resource","resource":{"uri":"ui://sales","mimeType":"text/html;profile=mcp-app","text":"<div>Sales</div>"}}]}}"#),
      piEvent(sequence: 6, name: "agent.end", data: #"{}"#),
    ])

    try await waitUntil { chat.messages.count == 2 && chat.messages[1].appHTML == "<div>Sales</div>" }
    XCTAssertEqual(chat.messages.map(\.role), [.assistant, .tool])
    XCTAssertEqual(Set(chat.messages.map(\.id)).count, 2, "all message IDs must remain unique")

    chat.stop()
    try await waitUntil { stream.isClosed }
  }

  func testSendPromptSendsTypedRPCAndReconcilesOptimisticUserMessage() async throws {
    let client = FakeBubbleChatClient()
    let stream = FakeBubbleChatStream()
    client.streams = [stream]

    let chat = BubbleChat(session: makeSession(), client: client)
    chat.start()
    try await waitUntil { client.openedSessionIDs == [1] }

    let sent = await chat.send("Check status")
    XCTAssertTrue(sent)
    XCTAssertFalse(chat.isSending)
    XCTAssertNil(chat.errorMessage)
    XCTAssertEqual(
      client.promptCalls,
      [FakeBubbleChatClient.PromptCall(sessionID: 1, text: "Check status", delivery: .followUp)])
    XCTAssertEqual(chat.messages.map(\.role), [.user])
    XCTAssertEqual(chat.messages.map(\.text), ["Check status"])

    // When axod echoes the same user turn on pi.event, it reconciles rather than duplicating.
    stream.push([
      piEvent(
        sequence: 1, name: "message.start",
        data: #"{"type":"message_start","message":{"role":"user","timestamp":900,"content":"Check status"}}"#),
      piEvent(
        sequence: 2, name: "message.end",
        data: #"{"type":"message_end","message":{"role":"user","timestamp":900,"content":"Check status"}}"#),
    ])
    try await waitUntil { chat.messages.first?.timestamp == 900 }
    XCTAssertEqual(chat.messages.count, 1)

    // Sending the same text again in a later turn adds a second user message.
    let sentAgain = await chat.send("Check status")
    XCTAssertTrue(sentAgain)
    XCTAssertEqual(chat.messages.count, 2)

    chat.stop()
  }

  func testSendRejectsBlankOversizedAndDaemonErrors() async {
    let client = FakeBubbleChatClient()
    let chat = BubbleChat(session: makeSession(), client: client)

    let blankSent = await chat.send("   \n\t ")
    XCTAssertFalse(blankSent)
    XCTAssertTrue(client.promptCalls.isEmpty)

    let oversized = String(repeating: "x", count: BubbleChat.maxPromptBytes + 1)
    let oversizedSent = await chat.send(oversized)
    XCTAssertFalse(oversizedSent)
    XCTAssertNotNil(chat.errorMessage)
    XCTAssertTrue(client.promptCalls.isEmpty)

    client.promptError = AxoClientError.serverRejected(code: -32004, message: "Pi is busy")
    let failedSent = await chat.send("Hello")
    XCTAssertFalse(failedSent)
    XCTAssertFalse(chat.isSending)
    XCTAssertTrue(chat.errorMessage?.contains("Pi is busy") == true)
  }

  func testSessionRemovedTearsDownStreamAndBlocksFurtherSends() async throws {
    let client = FakeBubbleChatClient()
    let stream = FakeBubbleChatStream()
    client.streams = [stream]

    let chat = BubbleChat(session: makeSession(), client: client)
    chat.start()
    try await waitUntil { client.openedSessionIDs == [1] }

    stream.push([.sessionRemoved(sessionID: 1)])
    try await waitUntil { stream.isClosed && chat.errorMessage != nil }

    XCTAssertEqual(client.openedSessionIDs.count, 1, "closed session must not reconnect")
    let sent = await chat.send("Still there?")
    XCTAssertFalse(sent)
    XCTAssertTrue(client.promptCalls.isEmpty)
  }

  func testSubscriptionLaggedResubscribesAndReloadsTranscript() async throws {
    let url = try writeTempTranscript([
      #"{"type":"message","id":"e1","message":{"role":"user","content":"Initial","timestamp":10}}"#,
    ])
    let client = FakeBubbleChatClient()
    let firstStream = FakeBubbleChatStream()
    let secondStream = FakeBubbleChatStream()
    client.streams = [firstStream, secondStream]

    let chat = BubbleChat(
      session: makeSession(piSessionFile: url.path),
      client: client,
      maxMessages: 50,
      minimumBackoff: .milliseconds(5),
      maximumBackoff: .milliseconds(20))
    chat.start()
    try await waitUntil { chat.messages.map(\.text) == ["Initial"] }

    // Append a new line to disk and trigger subscription lag.
    let updatedContent = [
      #"{"type":"message","id":"e1","message":{"role":"user","content":"Initial","timestamp":10}}"#,
      #"{"type":"message","id":"e2","message":{"role":"assistant","content":"Recovered after lag","timestamp":11}}"#,
    ].joined(separator: "\n") + "\n"
    try updatedContent.write(to: url, atomically: true, encoding: .utf8)

    firstStream.push([.subscriptionLagged])
    try await waitUntil {
      client.openedSessionIDs.count == 2
        && chat.messages.map(\.text) == ["Initial", "Recovered after lag"]
    }
    XCTAssertTrue(firstStream.isClosed)

    chat.stop()
    try await waitUntil { secondStream.isClosed }
  }

  func testUpdateSessionLoadsNewlyBoundTranscriptAndIgnoresOtherSessions() async throws {
    let url = try writeTempTranscript([
      #"{"type":"message","id":"e1","message":{"role":"assistant","content":"Loaded via catalog update","timestamp":50}}"#,
    ])
    let client = FakeBubbleChatClient()
    let stream = FakeBubbleChatStream()
    client.streams = [stream]

    let chat = BubbleChat(session: makeSession(id: 1, piSessionFile: nil), client: client)
    chat.start()
    try await waitUntil { client.openedSessionIDs == [1] }

    // Unrelated session update is ignored.
    chat.update(session: makeSession(id: 2, piSessionFile: url.path))
    XCTAssertTrue(chat.messages.isEmpty)

    // Catalog update for this session binds piSessionFile and triggers reload.
    chat.update(session: makeSession(id: 1, piSessionFile: url.path))
    try await waitUntil { chat.messages.map(\.text) == ["Loaded via catalog update"] }

    chat.stop()
  }

  func testTruncatedWireEventReloadsFullHTMLFromTranscriptFile() async throws {
    let fullHTML = "<!doctype html><html><body><p>Full untruncated widget</p></body></html>"
    let url = try writeTempTranscript([
      #"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"mcp_view","arguments":{}}],"timestamp":700}}"#,
      #"{"type":"message","id":"r1","message":{"role":"toolResult","toolCallId":"c1","toolName":"mcp_view","content":[{"type":"resource","resource":{"uri":"ui://full","mimeType":"text/html;profile=mcp-app","text":"\#(fullHTML)"}}]}}"#,
    ])
    let client = FakeBubbleChatClient()
    let stream = FakeBubbleChatStream()
    client.streams = [stream]

    let chat = BubbleChat(session: makeSession(id: 1, piSessionFile: url.path), client: client)
    chat.start()
    try await waitUntil { client.openedSessionIDs == [1] && chat.messages.count == 1 }

    // Overwrite file with a second widget and emit a truncated tool.end over the wire.
    let secondHTML = "<!doctype html><html><body><p>Second full widget</p></body></html>"
    let updatedContent = [
      #"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"mcp_view","arguments":{}}],"timestamp":700}}"#,
      #"{"type":"message","id":"r1","message":{"role":"toolResult","toolCallId":"c1","toolName":"mcp_view","content":[{"type":"resource","resource":{"uri":"ui://full","mimeType":"text/html;profile=mcp-app","text":"\#(fullHTML)"}}]}}"#,
      #"{"type":"message","id":"a2","message":{"role":"assistant","content":[{"type":"toolCall","id":"c2","name":"mcp_view","arguments":{}}],"timestamp":701}}"#,
      #"{"type":"message","id":"r2","message":{"role":"toolResult","toolCallId":"c2","toolName":"mcp_view","content":[{"type":"resource","resource":{"uri":"ui://second","mimeType":"text/html;profile=mcp-app","text":"\#(secondHTML)"}}]}}"#,
    ].joined(separator: "\n") + "\n"
    try updatedContent.write(to: url, atomically: true, encoding: .utf8)

    stream.push([
      piEvent(
        sequence: 1, name: "tool.end",
        data: #"{"toolCallId":"c2","toolName":"mcp_view","truncated":true,"result":{"content":[{"type":"text","text":"truncated…"}]}}"#),
    ])
    try await waitUntil { chat.messages.count == 2 && chat.messages[1].appHTML == secondHTML }

    chat.stop()
  }
}
