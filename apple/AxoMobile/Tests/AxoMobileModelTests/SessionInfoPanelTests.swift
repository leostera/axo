import AxoMobileModel
import AxoProtocol
import XCTest

final class SessionInfoPanelTests: XCTestCase {
  private let session: SessionID = 1
  private let first = UUID(uuidString: "00000000-0000-4000-8000-000000000001")!
  private let second = UUID(uuidString: "00000000-0000-4000-8000-000000000002")!

  private func host(_ label: String, id: UUID? = nil, kind: String = "macos", model: HostModel? = nil) -> RemoteHost {
    RemoteHost(hostId: id ?? first, hostGeneration: first, label: label, hostKind: kind,
      model: model, status: .online, sessions: [])
  }

  func testFullMetadataKeepsEveryCharacterAndLineWithoutNavigationTruncation() {
    let purpose = String(repeating: "Keep the entire approved scope, including this restriction. ", count: 30) + "END PURPOSE"
    let progress = "Checking the exact build.\n" + String(repeating: "Do not drop this detail. ", count: 30) + "END STATUS"
    let rows = ConversationInfo.context(RemoteSession(hostId: first, sessionId: session,
      purpose: purpose, statusText: progress))
    XCTAssertEqual(rows.map(\.label), ["Purpose", "Current status"])
    XCTAssertEqual(rows.map(\.text), [purpose, progress])
  }

  func testAbsentOrBlankMetadataTakesNoRowsAndValuesTrimOnlyAtTheirEdges() {
    XCTAssertTrue(ConversationInfo.context(RemoteSession(hostId: first, sessionId: session)).isEmpty)
    XCTAssertTrue(ConversationInfo.context(RemoteSession(hostId: first, sessionId: session,
      purpose: " \n", statusText: "\t ")).isEmpty)
    let purpose = ConversationInfo.context(RemoteSession(hostId: first, sessionId: session, purpose: "  One\nTwo  "))
    XCTAssertEqual(purpose.map(\.label), ["Purpose"])
    XCTAssertEqual(purpose.map(\.text), ["One\nTwo"])
    let progress = ConversationInfo.context(RemoteSession(hostId: first, sessionId: session, statusText: "Working"))
    XCTAssertEqual(progress.map(\.label), ["Current status"])
  }

  func testOnlyKnownMacsAreCalledMacAndCloudLinuxWindowsRemainHosts() {
    for kind in ["cloud", "linux", "windows"] {
      XCTAssertEqual(ConversationInfo.hostLabel(host("My Mac", kind: kind)), "Host")
    }
    XCTAssertEqual(ConversationInfo.hostLabel(nil), "Host")
    XCTAssertEqual(ConversationInfo.hostLabel(host("Legacy Linux")), "Host")
    XCTAssertEqual(ConversationInfo.hostLabel(host("Studio", model: HostModel(identifier: "Mac13,2"))), "Mac")
  }

  func testAgentIDMatchesFleetHostNameAndKeepsTheWholeSessionID() {
    let hosts = [host("Mac Studio")]
    XCTAssertEqual(ConversationInfo.agentID(hostID: first, sessionID: session, hosts: hosts), "mac_studio:\(session.rawValue)")
  }

  func testHostNameCollisionsFollowHostUUIDOrderNotDisplayOrder() {
    let hosts = [host("Studio", id: second), host("Studio", id: first)]
    XCTAssertEqual(ConversationInfo.agentID(hostID: second, sessionID: session, hosts: hosts), "studio_2:\(session.rawValue)")
    XCTAssertEqual(ConversationInfo.agentID(hostID: first, sessionID: session, hosts: hosts.reversed()), "studio:\(session.rawValue)")
    XCTAssertEqual(ConversationInfo.agentID(hostID: first, sessionID: session, hosts: [host("self")]), "self_2:\(session.rawValue)")
  }

  func testHostNameNormalizationMatchesWebIncludingNonASCIIAndNumericNames() {
    for (label, qualifier) in [
      ("  Cloud / Linux!  ", "cloud_linux"), ("123 host", "mac_123_host"),
      ("Áxo", "a_xo"), ("☁️", "mac"), (String(repeating: "x", count: 80), String(repeating: "x", count: 48)),
    ] {
      XCTAssertEqual(ConversationInfo.agentID(hostID: first, sessionID: session, hosts: [host(label)]), "\(qualifier):\(session.rawValue)")
    }
  }

  func testMissingHostUsesAnAcceptedUUIDQualifierRatherThanGuessingAName() {
    let expected = "\(second.uuidString.lowercased()):\(session.rawValue)"
    XCTAssertEqual(ConversationInfo.agentID(hostID: second, sessionID: session, hosts: []), expected)
    XCTAssertEqual(ConversationInfo.agentID(hostID: second, sessionID: session, hosts: [host("Studio")]), expected)
  }
}
