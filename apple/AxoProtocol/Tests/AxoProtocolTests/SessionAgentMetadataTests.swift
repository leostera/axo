import Foundation
import XCTest
@testable import AxoProtocol

final class SessionAgentMetadataTests: XCTestCase {
  private let host = UUID()

  func testPurposeAndStatusDecodeWhenPresentAndProjectIntoRemoteSession() throws {
    let metadata = try decodeMetadata(#","purpose":"Catch up iOS","statusText":"Running tests""#)
    XCTAssertEqual(metadata.purpose, "Catch up iOS")
    XCTAssertEqual(metadata.statusText, "Running tests")
    let remote = RemoteSession(ClientSession(hostId: host, sessionId: 1, metadata: metadata, status: .ready))
    XCTAssertEqual(remote.purpose, metadata.purpose)
    XCTAssertEqual(remote.statusText, metadata.statusText)
    XCTAssertEqual(remote.status, .ready, "Progress text is independent of lifecycle status")
  }

  func testPurposeAndStatusAreIndependentlyOptionalIncludingNullClears() throws {
    for fields in ["", #","purpose":null,"statusText":null"#] {
      let metadata = try decodeMetadata(fields)
      XCTAssertNil(metadata.purpose)
      XCTAssertNil(metadata.statusText)
    }
    XCTAssertEqual(try decodeMetadata(#","purpose":"Plan""#).purpose, "Plan")
    XCTAssertNil(try decodeMetadata(#","purpose":"Plan""#).statusText)
    XCTAssertEqual(try decodeMetadata(#","statusText":"Testing""#).statusText, "Testing")
    XCTAssertNil(try decodeMetadata(#","statusText":"Testing""#).purpose)
  }

  func testRemoteSnapshotAlsoDecodesOptionalMetadata() throws {
    let base = #"{"hostId":"\#(host)","sessionId":"\#(SessionID.fixture(1).rawValue)","shells":[],"updatedAt":"""#
    for fields in ["", #","purpose":null,"statusText":null"#] {
      let remote = try JSONDecoder().decode(RemoteSession.self, from: Data((base + fields + "}").utf8))
      XCTAssertNil(remote.purpose)
      XCTAssertNil(remote.statusText)
    }
    let remote = try JSONDecoder().decode(RemoteSession.self, from: Data((base + #","purpose":"Plan","statusText":"Testing"}"#).utf8))
    XCTAssertEqual(remote.purpose, "Plan")
    XCTAssertEqual(remote.statusText, "Testing")
  }

  func testWrongMetadataTypesAreNotSilentlyDropped() {
    for fields in [#","purpose":42"#, #","statusText":{}"#] {
      XCTAssertThrowsError(try decodeMetadata(fields))
    }
  }

  private func decodeMetadata(_ extra: String) throws -> SessionMetadata {
    let base = #"{"name":null,"emoji":null,"folderName":null,"hasAgent":true,"archived":false"#
    return try JSONDecoder().decode(SessionMetadata.self, from: Data((base + extra + "}").utf8))
  }

  func testOldMetadataDoesNotInventPiAndKnownAgentRoundTripsToTheClient() throws {
    let old = #"{"name":null,"emoji":null,"folderName":null,"hasAgent":true,"createdAt":null,"lastMessageAt":null,"archived":false}"#
    let decoder = JSONDecoder()
    XCTAssertNil(try decoder.decode(SessionMetadata.self, from: Data(old.utf8)).agent)
    let known = old.dropLast() + #","agent":"codex"}"#
    XCTAssertEqual(try decoder.decode(SessionMetadata.self, from: Data(known.utf8)).agent, .codex)
  }

  func testTerminalSessionAgentDecodesLosslessly() throws {
    let decoder = JSONDecoder()
    let base = #"{"id":"\#(SessionID.fixture(1).rawValue)","folder":"/tmp","shells":[]"#

    XCTAssertNil(try decoder.decode(TerminalSession.self, from: Data((base + "}").utf8)).agent)
    XCTAssertNil(try decoder.decode(TerminalSession.self, from: Data((base + #","agent":null}"#).utf8)).agent)
    XCTAssertNil(try decoder.decode(TerminalSession.self, from: Data((base + #","agent":"future-agent"}"#).utf8)).agent)

    for agent in CodingAgent.allCases {
      let json = base + #","agent":"\#(agent.rawValue)"}"#
      let decoded = try decoder.decode(TerminalSession.self, from: Data(json.utf8))
      XCTAssertEqual(decoded.agent, agent)
    }

    let snapshotJSON = #"{"type":"session.snapshot","session":\#(base),"agent":"claude-code"}}"#
    guard case .sessionSnapshot(let snapshot) = try decoder.decode(TerminalSessionEvent.self, from: Data(snapshotJSON.utf8)) else {
      return XCTFail("expected sessionSnapshot")
    }
    XCTAssertEqual(snapshot.agent, .claudeCode)

    let peerJSON = base + #","hostId":"host-1","agent":"opencode"}"#
    let peer = try decoder.decode(PeerSession.self, from: Data(peerJSON.utf8))
    XCTAssertEqual(peer.session.agent, .opencode)
  }
}
