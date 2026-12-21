import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor
final class CloudAssistantTests: XCTestCase {
  func testDirectoryCloudHostIsOnlineAndWinsWithNoPhysicalHostsOnline() throws {
    let cloud = UUID(), generation = UUID()
    let json = Wire.host(cloud, "Axo Cloud", online: false, generation: generation)
      .replacingOccurrences(of: "\"hostKind\":\"macos\"", with: "\"hostKind\":\"cloud\"")
    let listed = try JSONDecoder().decode(ClientHost.self, from: Data(json.utf8))
    let remote = RemoteHost(listed, sessions: [])
    let offline = RemoteHost(hostId: UUID(), hostGeneration: UUID(), label: "Axo Cloud",
      status: .offline, sessions: [])
    XCTAssertEqual(listed.hostKind, "cloud")
    XCTAssertTrue(remote.isCloud)
    XCTAssertEqual(remote.status, .online)
    XCTAssertFalse(remote.stale)
    XCTAssertEqual(CloudAssistant.host(in: [offline, remote])?.hostId, cloud)
    XCTAssertNil(CloudAssistant.host(in: [offline]))
    XCTAssertEqual(HostPresentation.symbol(remote), "cloud")
  }

  func testCloudSetupErrorIsNotPhysicalProviderSignIn() {
    let error = AxoClientError.serverRejected(code: -32010, message: "setup")
    XCTAssertTrue(CloudAssistant.providerRequired(error, isCloud: true))
    XCTAssertFalse(CloudAssistant.providerRequired(error, isCloud: false))
    XCTAssertFalse(CloudAssistant.providerRequired(AxoClientError.connectionClosed, isCloud: true))
  }

  func testAssistantWireContractUsesLowercaseIDs() throws {
    let token = UUID(), ref = AssistantSession(hostId: UUID(), sessionId: 7)
    let data = try JSONEncoder().encode(AssistantRequest.bind(token, ref))
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
    XCTAssertEqual(body, ["op": "bind", "token": token.uuidString.lowercased(),
      "hostId": ref.hostId.uuidString.lowercased(), "sessionId": ref.sessionId.rawValue])
    let snapshot = try JSONDecoder().decode(AssistantSnapshot.self,
      from: Data(#"{"session":null,"claimed":false}"#.utf8))
    XCTAssertNil(snapshot.session)
    XCTAssertFalse(snapshot.claimed)
  }

  func testClaimExistingBindingNeverCreatesAnotherSession() async throws {
    let ref = AssistantSession(hostId: UUID(), sessionId: 7)
    var creates = 0
    let actual = try await CloudAssistant.prepare(request: { request in
      guard case .claim = request else { XCTFail("unexpected operation"); return .init(session: nil) }
      return .init(session: ref)
    }, create: { creates += 1; return ref }, checkCurrent: {})
    XCTAssertEqual(actual, ref)
    XCTAssertEqual(creates, 0)
  }

  func testClaimBindsBeforeReturningAndRetriesOnlyPendingSync() async throws {
    let ref = AssistantSession(hostId: UUID(), sessionId: 9)
    var order: [String] = [], binds = 0
    let result = try await CloudAssistant.prepare(request: { request in
      switch request {
      case .claim: order.append("claim"); return .init(session: nil, claimed: true)
      case .bind(_, let actual):
        XCTAssertEqual(actual, ref)
        order.append("bind"); binds += 1
        if binds == 1 { throw AxoClientError.serverRejected(code: -32018, message: "pending") }
        return .init(session: ref)
      default: XCTFail("unexpected request"); return .init(session: nil)
      }
    }, create: { order.append("create"); return ref }, checkCurrent: {}, retryDelays: [.zero, .zero])
    XCTAssertEqual(result, ref)
    XCTAssertEqual(order, ["claim", "create", "bind", "bind"])
  }

  func testLosingClaimDoesNotCreateOrReleaseAnotherDevicesLease() async {
    var creates = 0, requests = 0
    do {
      _ = try await CloudAssistant.prepare(request: { _ in requests += 1; return .init(session: nil) },
        create: { creates += 1; return .init(hostId: UUID(), sessionId: 1) }, checkCurrent: {})
      XCTFail("must reject losing claim")
    } catch {}
    XCTAssertEqual(requests, 1)
    XCTAssertEqual(creates, 0)
  }

  func testChangedNavigationReleasesClaimWithoutCreating() async {
    var order: [String] = []
    do {
      _ = try await CloudAssistant.prepare(request: { request in
        switch request {
        case .claim: order.append("claim"); return .init(session: nil, claimed: true)
        case .release: order.append("release"); return .init(session: nil)
        default: XCTFail("unexpected request"); return .init(session: nil)
        }
      }, create: { XCTFail("navigation retired creation"); return .init(hostId: UUID(), sessionId: 1) },
        checkCurrent: { throw CancellationError() })
      XCTFail("must cancel")
    } catch {}
    XCTAssertEqual(order, ["claim", "release"])
  }

  func testCloudDefaultOpensWithoutCreatingAndMissingCatalogShowsCTA() async throws {
    let world = CloudWorld()
    defer { world.phone.stop() }
    await world.phone.start()
    try await eventually { world.phone.assistantReady && world.phone.assistantNeedsProvider }
    XCTAssertEqual(world.phone.selection?.host, world.cloud)
    XCTAssertTrue(world.phone.selection?.assistant == true)
    XCTAssertEqual(world.phone.current?.status, .online)
    XCTAssertFalse(world.phone.canSendDraft)
    XCTAssertEqual(world.state.created, 0)
    world.state.hasModels = true
    await world.phone.refreshCloudModels()
    XCTAssertFalse(world.phone.assistantNeedsProvider)
    XCTAssertEqual(world.phone.current?.draftModels?.first?.id, "dynamic-model")
  }

  func testCloudSetupErrorDuringCreationShowsCTAWithoutLosingDraft() async throws {
    let world = CloudWorld()
    defer { world.phone.stop() }
    world.state.hasModels = true
    world.state.refusesCreate = true
    await world.phone.start()
    try await eventually { world.phone.assistantReady && world.phone.current?.draftModels?.isEmpty == false }
    let destination = try XCTUnwrap(world.phone.selection)
    world.phone.setDraft("Keep this draft", for: destination)
    let result = await world.phone.send()
    XCTAssertEqual(result, .failed)
    XCTAssertTrue(world.phone.assistantNeedsProvider)
    XCTAssertEqual(world.phone.draft(for: destination), "Keep this draft")
    XCTAssertFalse(world.state.actions.contains("prompt"))
    world.state.refusesCreate = false
    await world.phone.refreshCloudModels()
    XCTAssertFalse(world.phone.assistantNeedsProvider)
    XCTAssertNil(world.phone.assistantFailure)
    XCTAssertNil(world.phone.current?.failure)
  }

  func testClearedLegacyBindingReturnsToCloudDraftAndKeepsMacHistory() async throws {
    let world = CloudWorld()
    defer { world.phone.stop() }
    world.state.binding = AssistantSession(hostId: world.mac, sessionId: 1)
    await world.phone.start()
    try await eventually { world.phone.selection?.session == 1 && world.phone.assistantReady }
    world.state.binding = nil
    let channel = try await world.transport.channel()
    channel.notify("axo.client.assistant.changed", "{}")
    try await eventually { world.phone.selection?.assistant == true && world.phone.assistantReady }
    XCTAssertEqual(world.phone.selection?.host, world.cloud)
    let old = try XCTUnwrap(world.phone.hosts.hosts.first { $0.hostId == world.mac })
    XCTAssertTrue(world.phone.sessions(of: old).contains { $0.sessionId == 1 })
    XCTAssertNil(world.phone.assistantSession)
  }

  func testServerMigrationFollowsCloudAndPreservesOldPhysicalSession() async throws {
    let world = CloudWorld()
    defer { world.phone.stop() }
    world.state.binding = AssistantSession(hostId: world.mac, sessionId: 1)
    await world.phone.start()
    try await eventually { world.phone.selection?.session == 1 && world.phone.assistantReady }
    let cloudRef = AssistantSession(hostId: world.cloud, sessionId: 2)
    world.state.binding = cloudRef
    let channel = try await world.transport.channel()
    channel.notify("axo.client.assistant.changed", "{}")
    try await eventually { world.phone.selection?.host == world.cloud && world.phone.selection?.session == 2 }
    let old = try XCTUnwrap(world.phone.hosts.hosts.first { $0.hostId == world.mac })
    XCTAssertTrue(world.phone.sessions(of: old).contains { $0.sessionId == 1 })
    XCTAssertEqual(world.phone.assistantSession, cloudRef)
    XCTAssertNil(world.phone.hosts.directory.entry(ProjectSession(hostId: world.cloud, sessionId: 2)))
    XCTAssertNotNil(world.phone.hosts.directory.entry(ProjectSession(hostId: world.mac, sessionId: 1)))
    XCTAssertNotNil(world.phone.hosts.session(2, on: world.cloud), "Assistant navigation retains its underlying session")
  }

  func testTypingDuringAssistantCreationDoesNotJoinItsFirstPrompt() async throws {
    let world = CloudWorld()
    defer { world.phone.stop() }
    world.state.hasModels = true
    await world.phone.start()
    try await eventually { world.phone.assistantReady && world.phone.current?.draftModels?.isEmpty == false }
    let prior = world.transport.responder
    world.transport.responder = { request in
      if request.method == "axo.remote.session.create" || request.method == "axo.remote.session.prompt" { return nil }
      return prior?(request)
    }
    let source = try XCTUnwrap(world.phone.selection)
    world.phone.setDraft("First assistant request", for: source)
    let sending = Task { await world.phone.send() }
    let channel = try await world.transport.channel()
    let create = try await channel.nextRequest("axo.remote.session.create")
    XCTAssertEqual(world.phone.draft(for: source), "")
    world.phone.setDraft("Next assistant request", for: source)
    world.state.record("create")
    channel.reply(to: create.id, result: #"{"session":\#(sessionJSON(host: world.cloud, id: 3, name: "Ask Axo", shells: []))}"#)
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    XCTAssertEqual(prompt.params["text"] as? String, "First assistant request")
    XCTAssertEqual(world.phone.draft(for: try XCTUnwrap(world.phone.selection)), "Next assistant request")
    channel.reply(to: prompt.id, result: #"{"accepted":true}"#)
    let outcome = await sending.value
    XCTAssertEqual(outcome, .sent)
    XCTAssertEqual(world.phone.draft(for: try XCTUnwrap(world.phone.selection)), "Next assistant request")
  }

  func testExplicitSendCreatesAndBindsOnCloudBeforePrompting() async throws {
    let world = CloudWorld()
    defer { world.phone.stop() }
    world.state.hasModels = true
    await world.phone.start()
    try await eventually { world.phone.assistantReady && world.phone.current?.draftModels?.isEmpty == false }
    let destination = try XCTUnwrap(world.phone.selection)
    world.phone.setDraft("Help me plan", for: destination)
    let result = await world.phone.send()
    XCTAssertEqual(result, .sent)
    XCTAssertEqual(world.state.actions, ["create", "bind", "prompt"])
    XCTAssertEqual(world.phone.assistantSession?.hostId, world.cloud)
    XCTAssertEqual(world.phone.selection?.session, 3)
    XCTAssertNil(world.phone.hosts.directory.entry(ProjectSession(hostId: world.cloud, sessionId: 3)))
    XCTAssertNotNil(world.phone.hosts.session(3, on: world.cloud))
  }
}

private struct CloudNoProfile: SignedInAccountLoading {
  func signedInAccount() async -> SignedInAccount? { nil }
}

/// The Worker side of the cloud fixture; mutable values are read on the transport executor.
private final class CloudState: @unchecked Sendable {
  private let lock = NSLock()
  private var storedBinding: AssistantSession?
  private var models = false
  private var createRefused = false
  var refusesCreate: Bool {
    get { lock.withLock { createRefused } }
    set { lock.withLock { createRefused = newValue } }
  }
  private var log: [String] = []
  var binding: AssistantSession? {
    get { lock.withLock { storedBinding } }
    set { lock.withLock { storedBinding = newValue } }
  }
  var hasModels: Bool {
    get { lock.withLock { models } }
    set { lock.withLock { models = newValue } }
  }
  var actions: [String] { lock.withLock { log } }
  var created: Int { actions.filter { $0 == "create" }.count }
  func record(_ action: String) { lock.withLock { log.append(action) } }
}

@MainActor
private final class CloudWorld {
  let cloud = UUID(), mac = UUID()
  let state = CloudState()
  let transport: ScriptedTransport
  let phone: PhoneWorkbench

  init() {
    let cloud = cloud, mac = mac, state = state
    let cloudHost = Wire.host(cloud, "Axo Cloud").replacingOccurrences(of: "\"hostKind\":\"macos\"", with: "\"hostKind\":\"cloud\"")
    let listing = Wire.listing(hosts: [Wire.host(mac, "Offline Mac", online: false), cloudHost], sessions: [
      Wire.session(host: mac, id: 1, name: "Old assistant"),
      Wire.session(host: cloud, id: 2, name: "Cloud assistant")])
    let transport = ScriptedTransport(listing: listing)
    self.transport = transport
    let feed = AccountConnection(transport: transport, clientID: ClientID(rawValue: "cloud-fixture")!)
    let account = AccountSession(store: MemoryTokenStore(SessionToken.fixture()))
    phone = PhoneWorkbench(hosts: HostsModel(profile: CloudNoProfile()), feed: feed, account: account, startsWithAssistant: true) { host in
      HostWorkbenchModel(host: host, connection: HostConnection(account: feed, host: host.reference), feed: feed, account: account)
    }
    transport.responder = { request in
      switch request.method {
      case "axo.client.projects.v4": return .result(#"{"revision":0,"projects":[]}"#)
      case "axo.client.assistant":
        switch request.params["op"] as? String {
        case "bind":
          state.record("bind")
          state.binding = AssistantSession(hostId: cloud, sessionId: 3)
        default: break
        }
        let session = state.binding.map { ref in
          #"{"hostId":"\#(ref.hostId.uuidString.lowercased())","sessionId":"\#(ref.sessionId.rawValue)"}"#
        } ?? "null"
        return .result(#"{"session":\#(session),"claimed":\#(request.params["op"] as? String == "claim" && state.binding == nil)}"#)
      case "axo.remote.agents.list": return .result(#"{"agents":["pi"]}"#)
      case "axo.remote.agents.models", "axo.remote.session.models":
        return .result(state.hasModels ? #"{"models":[{"id":"dynamic-model","name":"Dynamic Cloud Model","provider":"google","reasoning":true,"thinkingLevels":["off","high"]}]}"# : #"{"models":[]}"#)
      case "axo.client.session.open": return .result(Wire.opened(epoch: nil, []))
      case "axo.remote.session.create":
        if state.refusesCreate { return .error(-32010, "Connect a cloud provider") }
        guard request.hostID == cloud.uuidString.lowercased() else { return .error(-32005, "Physical host offline") }
        state.record("create")
        return .result(#"{"session":\#(sessionJSON(host: cloud, id: 3, name: "Ask Axo", shells: []))}"#)
      case "axo.remote.session.prompt":
        guard state.binding?.sessionId == 3 else { return .error(-32003, "Unbound") }
        state.record("prompt")
        return .result(#"{"accepted":true}"#)
      default: return .error(-32601, "Method not found")
      }
    }
  }
}
