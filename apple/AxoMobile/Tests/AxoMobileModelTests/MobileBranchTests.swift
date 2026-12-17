import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor final class MobileBranchTests: XCTestCase {
  func testDurableCheckpointsSurvivePagingAndAttachmentsAreNotEditable() throws {
    let message = said(2, "Please review")
    let composite = piRecord(3, message: #"{"role":"assistant","content":[{"type":"thinking","thinking":"working"},{"type":"text","text":"done"}]}"#)
    var transcript = ChatTranscript(records: [composite])
    transcript.prepend(older: ChatTranscript(records: [receipt(1, "abc"), message]))
    XCTAssertEqual(transcript.messages.map { $0.checkpoint?.cursor }, [2, 3, 3])
    XCTAssertEqual(transcript.messages.map(\.endsRecord), [true, false, true])
    XCTAssertEqual(transcript.messages.first?.checkpoint?.hash, message.hash)
    XCTAssertEqual(transcript.messages.map(\.canEdit), [true, false, false])
    transcript.append([said(4, "[Attached file: a.txt (text/plain, 12B) at /tmp/a.txt axo-asset:sha256:" + String(repeating: "0", count: 64) + "]")])
    XCTAssertEqual(transcript.messages.last?.canEdit, false)
    XCTAssertEqual(transcript.messages.last?.checkpoint?.cursor, 4)
  }

  func testForkAndRestoreEncodeDistinctRequests() throws {
    let host = UUID(), destination = UUID()
    let target = BranchTarget(hostId: host, sessionId: 1)
    let source = BranchSource(target: target, revision: 7, epoch: 4, head: 9)
    let at = BranchPoint(cursor: 2, hash: "abc")
    func fields(_ request: BranchRequest) throws -> [String: Any] {
      try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
    }
    let list = try fields(.list(target))
    XCTAssertEqual(Set(list.keys), ["op", "hostId", "sessionId"])
    let fork = try fields(.change(source, requestId: UUID(),
      .fork(at, name: "A", destination: destination, folder: "C:\\Code", windows: true)))
    XCTAssertEqual(fork["hostId"] as? String, host.uuidString.lowercased())
    XCTAssertEqual(fork["destinationHostId"] as? String, destination.uuidString.lowercased())
    XCTAssertEqual(fork["agent"] as? String, "codex")
    XCTAssertEqual(fork["folder"] as? String, "C:\\Code")
    XCTAssertEqual((fork["at"] as? [String: Any])?["cursor"] as? Int, 2)
    let restore = try fields(.change(source, requestId: UUID(), .restore))
    XCTAssertNil(restore["at"])
    XCTAssertEqual(restore["epoch"] as? Int, 4)
    XCTAssertEqual(restore["head"] as? Int, 9)
    let backtrack = try fields(.change(source, requestId: UUID(), .backtrack(at)))
    XCTAssertEqual(backtrack["op"] as? String, "backtrack")
    XCTAssertEqual((backtrack["at"] as? [String: Any])?["hash"] as? String, "abc")
  }

  func testEditMovesDraftAndOpensReplacementWithVersionsButNoExtraTip() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let host = mac.id.uuidString.lowercased()
    let world = PhoneWorld([mac])
    let last = said(2, "A", role: "assistant")
    let old: SessionID = 1, new: SessionID = 2
    let edit = #"""
      {"revision":1,"entries":[
        {"hostId":"\#(host)","sessionId":"\#(old)","branchId":"\#(old)","name":"Original","createdAt":2,
         "version":"edit","keep":0,"saved":{"epoch":1,"cursor":2,"hash":"\#(last.hash)"}},
        {"hostId":"\#(host)","sessionId":"\#(new)","branchId":"\#(old)","name":"Edited","createdAt":3}
      ],"opened":{"hostId":"\#(host)","sessionId":"\#(new)"}}
      """#
    world.transport.responder = { request in
      switch request.method {
      case "axo.client.session.open": return .result(Wire.opened([said(1, "Q"), last]))
      case "axo.client.branches":
        if request.params["op"] as? String == "list" { return .result(#"{"revision":0,"entries":[]}"#) }
        guard request.params["op"] as? String == "edit", request.params["text"] as? String == "Q2",
          (request.params["at"] as? [String: Any])?["cursor"] as? Int == 1
        else { return .error(-32602, "wrong message") }
        return .result(edit)
      default: return .error(-32601, "unknown")
      }
    }
    try await world.start()
    let phone = try XCTUnwrap(world.workbench)
    defer { phone.stop() }
    phone.select(host: mac.id, session: old)
    let selection = try XCTUnwrap(phone.selection)
    phone.setDraft("Unsent", for: selection)
    await phone.refreshBranches()
    try await eventually { phone.branchSource != nil }
    let source = try XCTUnwrap(phone.branchSource)
    let point = try XCTUnwrap(phone.current?.chat(old).transcript?.messages.first?.checkpoint)
    try await phone.changeBranch(source, requestID: UUID(), change: .edit(point, text: "Q2", skill: nil))
    XCTAssertEqual(phone.current?.selectedSession?.sessionId, new)
    XCTAssertEqual(phone.draft(for: selection), "")
    XCTAssertEqual(phone.draft(for: try XCTUnwrap(phone.selection)), "Unsent")
    let history = try XCTUnwrap(phone.branchHistory)
    XCTAssertEqual(history.tips.map(\.sessionId), [new])
    XCTAssertEqual(history.versions(at: 0).map(\.sessionId), [old])
    let reader = SavedBranchReader(try XCTUnwrap(history.versions.first), revision: 1)
    await reader.load(on: phone)
    XCTAssertEqual(reader.source?.target.sessionId, old)
    XCTAssertEqual(reader.source?.head, 2)
    await reader.close(on: phone)
  }

  func testFollowingASplitLoadsAnOlderPageAndFindsTheLastVisiblePieceOnlyOnce() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let world = PhoneWorld([mac])
    let host = mac.id.uuidString.lowercased()
    let original: SessionID = 1, fork: SessionID = 2
    let json = #"""
      {"hostId":"\#(host)","sessionId":"\#(fork)","branchId":"\#(fork)","name":"Fork","createdAt":1,
       "parent":{"hostId":"\#(host)","sessionId":"\#(original)","cursor":2}}
      """#
    let entry = try JSONDecoder().decode(BranchEntry.self, from: Data(json.utf8))
    let parts = piRecord(2, message: #"{"role":"assistant","content":[{"type":"thinking","thinking":"working"},{"type":"text","text":"done"}]}"#)
    world.transport.responder = { request in
      switch request.method {
      case "axo.client.session.open": return .result(Wire.opened([said(3, "Next")], older: 3))
      case "axo.client.session.older":
        guard request.params["before"] as? Int == 3 else { return .error(-32602, "unexpected page") }
        return .result(Wire.olderPage([said(1, "Start"), parts]))
      default: return .error(-32601, "unknown")
      }
    }
    try await world.start()
    let phone = try XCTUnwrap(world.workbench)
    defer { phone.stop() }
    phone.followBranch(entry)
    try await eventually { phone.current?.chat(fork).transcript?.firstCursor == 3 }
    XCTAssertEqual(phone.pendingBranchCursor, 2)
    let key = await phone.resolveBranchSplit()
    let feed = try XCTUnwrap(phone.current?.chat(fork).feed)
    guard let key, case .message(let row) = feed.item(key)?.row else { return XCTFail("missing split row") }
    XCTAssertEqual(row.message.text, "done")
    XCTAssertTrue(row.message.endsRecord)
    XCTAssertNil(phone.pendingBranchCursor)
    phone.followBranch(entry, at: 1)
    XCTAssertEqual(phone.pendingBranchCursor, 1)
    phone.select(host: mac.id, session: original)
    XCTAssertNil(phone.pendingBranchCursor)
    phone.select(host: mac.id, session: fork)
    XCTAssertNil(phone.pendingBranchCursor, "a regular visit must not replay a stale link")
  }

  func testForkFromVerifiedSavedVersionAndFollowOriginOnAnotherComputer() async throws {
    let first = Mac("Studio", online: true, sessions: [1])
    let second = Mac("Laptop", online: true, sessions: [2])
    let world = PhoneWorld([first, second])
    let host = first.id.uuidString.lowercased(), destination = second.id.uuidString.lowercased()
    let sourceID: SessionID = 1, versionID: SessionID = 3, newID: SessionID = 4
    let last = said(2, "Result", role: "assistant")
    let family = #"""
      {"hostId":"\#(host)","sessionId":"\#(versionID)","branchId":"\#(sourceID)","name":"Original","createdAt":2,
       "version":"backtrack","keep":1,"saved":{"epoch":1,"cursor":2,"hash":"\#(last.hash)"}},
      {"hostId":"\#(host)","sessionId":"\#(sourceID)","branchId":"\#(sourceID)","name":"Current","createdAt":3}
      """#
    let result = #"""
      {"revision":2,"entries":[\#(family),
        {"hostId":"\#(destination)","sessionId":"\#(newID)","branchId":"\#(newID)","name":"Recheck","createdAt":4,
         "parent":{"hostId":"\#(host)","sessionId":"\#(versionID)","cursor":2}}
      ],"opened":{"hostId":"\#(destination)","sessionId":"\#(newID)"}}
      """#
    world.transport.responder = { request in
      switch request.method {
      case "axo.client.session.open":
        return .result(Wire.opened([said(1, "Question"), last, said(3, "Beyond the saved tip")]))
      case "axo.client.branches":
        if request.params["op"] as? String == "list" {
          return .result(#"{"revision":1,"entries":[\#(family)]}"#)
        }
        guard request.params["op"] as? String == "fork",
          request.params["sessionId"] as? String == versionID.rawValue,
          request.params["destinationHostId"] as? String == destination else { return .error(-32602, "wrong fork") }
        return .result(result)
      default: return .error(-32601, "unknown")
      }
    }
    try await world.start()
    let phone = try XCTUnwrap(world.workbench)
    defer { phone.stop() }
    phone.select(host: first.id, session: sourceID)
    await phone.refreshBranches()
    let history = try XCTUnwrap(phone.branchHistory)
    let reader = SavedBranchReader(try XCTUnwrap(history.versions.first), revision: history.snapshot.revision)
    await reader.load(on: phone)
    XCTAssertEqual(reader.transcript.messages.count, 2)
    let point = try XCTUnwrap(reader.transcript.messages.last?.checkpoint)
    let source = try XCTUnwrap(reader.source)
    try await phone.changeBranch(source, requestID: UUID(),
      change: .fork(point, name: "Recheck", destination: second.id, folder: nil, windows: false))
    await reader.close(on: phone)
    XCTAssertEqual(phone.selection, .init(host: second.id, session: newID))
    XCTAssertEqual(phone.branchHistory?.origin?.id, source.target)
    XCTAssertEqual(phone.branchHistory?.tips.count, 2)
    phone.followBranch(try XCTUnwrap(history.current))
    XCTAssertEqual(phone.selection, .init(host: first.id, session: sourceID))
  }
}
