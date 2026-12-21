import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor
final class MobileSessionMetadataTests: XCTestCase {
  func testLiveMetadataUpdatesAndClearsReachDirectoryAndSelectedHeaderWithoutChangingIdentityOrDraft() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = PhoneWorld([mac])
    try await world.start()
    let phone = world.workbench!
    defer { phone.stop() }
    phone.select(host: mac.id, session: 1)
    try await eventually { phone.current?.chat(1).transcript != nil }
    let selection = try XCTUnwrap(phone.selection)
    phone.setDraft("Keep my draft", for: selection)
    let chat = try XCTUnwrap(phone.current?.chat(1))
    let channel = try await world.transport.channel()
    let updates: [(String, String?, String?)] = [
      (#""purpose":"Catch up iOS","statusText":"Running tests","# , "Catch up iOS", "Running tests"),
      (#""purpose":"Catch up iOS","statusText":"Reviewing","# , "Catch up iOS", "Reviewing"),
      (#""statusText":"Finished","# , nil, "Finished"),
      (#""purpose":"New task","statusText":null,"# , "New task", nil),
      ("", nil, nil),
    ]
    for (fields, purpose, status) in updates {
      let row = Wire.session(host: mac.id, id: 1, name: "One", status: "ready", createdAt: 1)
        .replacingOccurrences(of: #""metadata":{"#, with: #""metadata":{"# + fields)
      channel.notify("axo.client.sessions", Wire.sessionsNotice(host: mac.id, [row]))
      try await eventually {
        phone.current?.selectedSession?.purpose == purpose && phone.current?.selectedSession?.statusText == status
      }
      let entry = try XCTUnwrap(ChatMenu.recent(hosts: phone.hosts.hosts, sessionsOf: phone.sessions(of:)).first)
      XCTAssertEqual(entry.session.purpose, purpose)
      XCTAssertEqual(entry.session.statusText, status)
      XCTAssertEqual(phone.current?.selectedSession?.status, .ready)
      XCTAssertTrue(phone.current?.chat(1) === chat)
      XCTAssertEqual(phone.selection, selection)
      XCTAssertEqual(phone.draft(for: selection), "Keep my draft")
    }
  }

  func testFullRefreshReplacesMetadataAndDoesNotRetainClearedValues() throws {
    let world = HostWorld()
    let host = world.host
    func listing(_ metadata: SessionMetadata) -> RemoteHost {
      RemoteHost(hostId: host.hostId, hostGeneration: host.hostGeneration, label: host.label,
        status: .offline, sessions: [RemoteSession(ClientSession(hostId: host.hostId, sessionId: 1, metadata: metadata))])
    }
    world.model.adopt(listing: listing(SessionMetadata(purpose: "Plan", statusText: "Waiting")))
    XCTAssertEqual(world.model.selectedSession?.purpose, "Plan")
    XCTAssertEqual(world.model.selectedSession?.statusText, "Waiting")
    world.model.adopt(listing: listing(SessionMetadata()))
    XCTAssertNil(world.model.selectedSession?.purpose)
    XCTAssertNil(world.model.selectedSession?.statusText)
    XCTAssertEqual(world.model.status, .offline, "Metadata remains readable on an offline host")
  }
}
