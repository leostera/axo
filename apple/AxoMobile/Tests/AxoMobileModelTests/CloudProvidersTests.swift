import AxoClient
@testable import AxoMobileModel
import Foundation
import XCTest

final class CloudProvidersTransportTests: XCTestCase {
  func testSnapshotAllProvidersAndAppReuse() async throws {
    let loader = ProviderLoader([.init(providerSnapshotJSON)])
    let snapshot = try await client(loader).get()
    XCTAssertEqual(snapshot.providers.map(\.id), CloudProviderID.allCases)
    XCTAssertEqual(snapshot.providers[1].authKind, .appOAuth)
    XCTAssertEqual(snapshot.providers[1].accountLabel, "person@example.test")
    let captured = await loader.requests()
    let request = try XCTUnwrap(captured.first)
    XCTAssertEqual(request.url?.path, "/api/v1/account/providers")
    XCTAssertNil(request.url?.query)
    XCTAssertEqual(request.httpMethod, "GET")
    XCTAssertNil(request.httpBody)
    XCTAssertFalse(request.httpShouldHandleCookies)
    XCTAssertNotNil(request.value(forHTTPHeaderField: "Authorization"))
    XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalCacheData)
  }

  func testOperationsEncodeExactContractAndSecretsOnlyInBody() async throws {
    let loader = ProviderLoader([
      .init(providerDeviceJSON), .init(#"{"status":"pending","intervalMs":3456}"#),
      .init(providerSnapshotJSON), .init(providerSnapshotJSON), .init(providerSnapshotJSON),
      .init(#"{"ok":true}"#), .init(providerSnapshotJSON), .init(providerSnapshotJSON),
    ])
    let client = client(loader)
    let flow = try await client.start(provider: .openai)
    _ = try await client.poll(provider: .openai, flowId: flow.flowId)
    _ = try await client.complete(provider: .anthropic, flowId: flow.flowId, code: " code#state ")
    _ = try await client.connectAPIKey(provider: .google, apiKey: " secret-key ")
    _ = try await client.disconnect(provider: .xai, accountId: providerAccountID)
    try await client.test(provider: .google, accountId: providerAccountID)
    _ = try await client.setDefaultSelection(.pinned(CloudProviderTarget(provider: .openai, accountId: providerAccountID, model: "gpt-test", thinking: .xhigh)!))
    _ = try await client.setDefaultSelection(nil)
    let requests = await loader.requests()
    let bodies = try requests.map { try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap($0.httpBody)) as? [String: Any]) }
    XCTAssertEqual(bodies.compactMap { $0["op"] as? String },
      ["startLogin", "pollLogin", "completeLogin", "connectApiKey", "disconnect", "test", "setDefaultSelection", "setDefaultSelection"])
    XCTAssertEqual(Set(bodies[0].keys), ["op", "provider"])
    XCTAssertEqual(Set(bodies[1].keys), ["op", "provider", "flowId"])
    XCTAssertEqual(bodies[2]["code"] as? String, "code#state")
    XCTAssertEqual(bodies[3]["apiKey"] as? String, "secret-key")
    XCTAssertEqual(bodies[4]["accountId"] as? String, providerAccountID.uuidString.lowercased())
    XCTAssertEqual(bodies[5]["accountId"] as? String, providerAccountID.uuidString.lowercased())
    XCTAssertEqual((bodies[6]["defaultSelection"] as? [String: String])?["thinking"], "xhigh")
    XCTAssertTrue(bodies[7]["defaultSelection"] is NSNull)
    for request in requests {
      XCTAssertEqual(request.httpMethod, "POST")
      XCTAssertNil(request.url?.query)
      XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
    }
  }

  func testRefusalsMalformedBodiesAndTransportErrorsNeverEchoSecrets() async throws {
    for reply in [ProviderLoader.Reply(#"{"error":"secret-key"}"#, status: 400),
      .init(#"{"providers":"secret-key"}"#), .init("secret-key", failure: true)] {
      do { _ = try await client(ProviderLoader([reply])).connectAPIKey(provider: .xai, apiKey: "secret-key"); XCTFail("Must refuse") }
      catch { XCTAssertFalse(error.localizedDescription.contains("secret-key")) }
    }
  }

  func testUnauthorizedRetainsAccountSignOutSignal() async throws {
    do { _ = try await client(ProviderLoader([.init("secret", status: 401)])).get(); XCTFail("Must refuse") }
    catch { XCTAssertEqual(error as? RelayError, .signInRequired) }
  }

  func testValidationRejectsBadCredentialsBeforeNetwork() async throws {
    let loader = ProviderLoader([])
    for key in ["", "key with spaces", String(repeating: "x", count: 8193)] {
      do { _ = try await client(loader).connectAPIKey(provider: .google, apiKey: key); XCTFail("Must refuse") }
      catch { XCTAssertEqual(error as? CloudProviderError, .invalidCredential) }
    }
    let requests = await loader.requests()
    XCTAssertTrue(requests.isEmpty)
  }

  func testLoginContractRejectsUnknownKindNonHTTPSAndInvalidIntervals() throws {
    for json in [providerDeviceJSON.replacingOccurrences(of: "https://", with: "http://"),
      providerDeviceJSON.replacingOccurrences(of: "1000", with: "0"),
      providerDeviceJSON.replacingOccurrences(of: "deviceCode", with: "secret")] {
      XCTAssertThrowsError(try JSONDecoder().decode(CloudProviderLogin.self, from: Data(json.utf8)))
    }
    XCTAssertThrowsError(try JSONDecoder().decode(CloudProviderPoll.self, from: Data(#"{"status":"pending","intervalMs":0}"#.utf8)))
    let oauth = try JSONDecoder().decode(CloudProviderLogin.self, from: Data(providerOAuthJSON.utf8))
    guard case .oauthCode = oauth else { return XCTFail("Expected OAuth code flow") }
  }

  func testSnapshotAdditionsAreIgnoredWithoutRetainingUnknownValues() throws {
    let sentinel = "unknown-secret-must-not-be-retained"
    var payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(providerSnapshotJSON.utf8)) as? [String: Any])
    payload["secret"] = sentinel
    var providers = try XCTUnwrap(payload["providers"] as? [[String: Any]])
    providers[1]["apiKey"] = sentinel
    var models = try XCTUnwrap(providers[1]["models"] as? [[String: Any]])
    models[0]["futureField"] = sentinel
    providers[1]["models"] = models
    payload["providers"] = providers
    let snapshot = try JSONDecoder().decode(CloudProvidersSnapshot.self, from: JSONSerialization.data(withJSONObject: payload))
    let baseline = try JSONDecoder().decode(CloudProvidersSnapshot.self, from: Data(providerSnapshotJSON.utf8))
    // Only the known projection exists in memory, so UI and subsequent operations cannot see extras.
    XCTAssertEqual(snapshot, baseline)
    XCTAssertFalse(String(reflecting: snapshot).contains(sentinel))
    let defaultJSON = #"{"provider":"openai","model":"gpt-test","thinking":"high","accountId":"future-account","secret":"unknown-secret-must-not-be-retained"}"#
    let model = try JSONDecoder().decode(CloudDefaultModel.self, from: Data(defaultJSON.utf8))
    let encoded = try JSONEncoder().encode(model)
    let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: String])
    XCTAssertEqual(Set(fields.keys), ["provider", "model", "thinking"])
    XCTAssertFalse(String(decoding: encoded, as: UTF8.self).contains(sentinel))
  }

  func testPollAndLoginAdditionsDecodeOnlyKnownFields() throws {
    let json = #"{"status":"connected","accountId":"future-account","secret":"unknown-secret"}"#
    let poll = try JSONDecoder().decode(CloudProviderPoll.self, from: Data(json.utf8))
    XCTAssertEqual(poll, .connected)
    XCTAssertFalse(String(reflecting: poll).contains("unknown-secret"))
    let loginJSON = providerDeviceJSON.replacingOccurrences(of: "\"kind\":", with: "\"secret\":\"unknown-secret\",\"kind\":")
    let login = try JSONDecoder().decode(CloudProviderLogin.self, from: Data(loginJSON.utf8))
    let baseline = try JSONDecoder().decode(CloudProviderLogin.self, from: Data(providerDeviceJSON.utf8))
    XCTAssertEqual(login, baseline)
    XCTAssertFalse(String(reflecting: login).contains("unknown-secret"))
  }

  func testModelGrammarAndThinking() throws {
    XCTAssertEqual(CloudDefaultModel(provider: .openai, model: " gpt/model:v1@cloud+fast-1 ", thinking: .off)?.model,
      "gpt/model:v1@cloud+fast-1")
    for invalid in ["", "has space", "name?query", "é", String(repeating: "x", count: 257)] {
      XCTAssertNil(CloudDefaultModel(provider: .google, model: invalid))
    }
    XCTAssertEqual(CloudThinking.allCases.map(\.rawValue), ["off", "minimal", "low", "medium", "high", "xhigh"])
  }

  private func client(_ loader: ProviderLoader) -> CloudProvidersClient {
    let token = SessionToken("axo1.00000000-0000-0000-0000-000000000001." + String(repeating: "A", count: 43))!
    return CloudProvidersClient(tokens: StaticSessionToken(token), loader: loader)
  }
}

@MainActor
final class CloudProvidersStateTests: XCTestCase {
  func testDevicePollingUsesServerIntervalsAndRefreshesOnConnection() async throws {
    let service = ProviderService()
    let pause = ProviderPause()
    var received: CloudProvidersSnapshot?
    let connection = CloudProviderConnection(provider: .openai, service: service, onSnapshot: { received = $0 },
      pause: { try await pause.sleep($0) }, now: { 0 })
    await connection.start()
    await waitFor { await pause.count() == 2 }
    await pause.release(milliseconds: 1000)
    await waitFor { await service.pollCount == 1 }
    await waitFor { await pause.contains(milliseconds: 3456) }
    await pause.release(milliseconds: 3456)
    await waitFor { received != nil }
    XCTAssertEqual(connection.form, .none)
    XCTAssertFalse(connection.isBusy)
    XCTAssertEqual(received?.providers.count, 5)
    connection.cancel()
    await pause.releaseAll()
  }

  func testOAuthWaitsForCodeAndDoesNotPoll() async throws {
    let service = ProviderService(oauth: true)
    let pause = ProviderPause()
    var received = false
    let connection = CloudProviderConnection(provider: .anthropic, service: service, onSnapshot: { _ in received = true },
      pause: { try await pause.sleep($0) }, now: { 0 })
    await connection.start()
    await waitFor { await pause.count() == 1 }
    let polls = await service.pollCount
    XCTAssertEqual(polls, 0)
    await connection.complete(code: "authorization#state")
    XCTAssertTrue(received)
    XCTAssertEqual(connection.form, .none)
    let code = await service.lastCode
    XCTAssertEqual(code, "authorization#state")
    await pause.releaseAll()
  }

  func testExpiryClearsFlowAndDisplaysSafeNotice() async throws {
    let service = ProviderService(oauth: true)
    let pause = ProviderPause()
    let connection = CloudProviderConnection(provider: .anthropic, service: service, onSnapshot: { _ in XCTFail("Expired") },
      pause: { try await pause.sleep($0) }, now: { 0 })
    await connection.start()
    await waitFor { await pause.count() == 1 }
    await pause.release(milliseconds: 60000)
    await waitFor { connection.form == .none }
    XCTAssertEqual(connection.notice, CloudProviderError.expired.localizedDescription)
    XCTAssertTrue(connection.hasError)
  }

  func testCancelIgnoresLateStartEvenIfTransportDoesNotCooperate() async throws {
    let service = ProviderService(holdStart: true)
    let connection = CloudProviderConnection(provider: .openai, service: service, onSnapshot: { _ in XCTFail("Cancelled") })
    let start = Task { await connection.start() }
    await waitFor { await service.isHoldingStart }
    connection.cancel()
    await service.releaseStart()
    await start.value
    XCTAssertEqual(connection.form, .none)
    XCTAssertFalse(connection.isBusy)
    XCTAssertNil(connection.notice)
  }

  func testCancellationDoesNotMakeAnotherPoll() async throws {
    let service = ProviderService()
    let pause = ProviderPause()
    let connection = CloudProviderConnection(provider: .xai, service: service, onSnapshot: { _ in XCTFail("Cancelled") },
      pause: { try await pause.sleep($0) }, now: { 0 })
    await connection.start()
    await waitFor { await pause.count() == 2 }
    connection.cancel()
    await pause.releaseAll()
    for _ in 0..<20 { await Task.yield() }
    let polls = await service.pollCount
    XCTAssertEqual(polls, 0)
    XCTAssertEqual(connection.form, .none)
  }

  func testCancelledRefreshAndDefaultUpdateKeepSnapshotWithoutUserError() async throws {
    let service = ProviderService(cancelRequests: true)
    var failures = 0
    let model = CloudProvidersModel(service: service, onFailure: { _ in failures += 1 })
    let original = try JSONDecoder().decode(CloudProvidersSnapshot.self, from: Data(providerSnapshotJSON.utf8))
    model.adopt(original)
    await model.refresh()
    XCTAssertEqual(model.snapshot, original)
    XCTAssertFalse(model.isLoading)
    XCTAssertNil(model.notice)
    await model.saveDefault(.auto)
    XCTAssertEqual(model.snapshot, original)
    XCTAssertFalse(model.isSaving)
    XCTAssertNil(model.notice)
    XCTAssertEqual(failures, 0)
  }

  func testCancelledProviderActionClearsBusyWithoutPublishingCredentialsOrError() async {
    let service = ProviderService(cancelRequests: true)
    let connection = CloudProviderConnection(provider: .openai, service: service,
      onSnapshot: { _ in XCTFail("Cancelled operation must not publish a snapshot") },
      onFailure: { _ in XCTFail("Cancellation is not a user-facing provider error") })
    await connection.start()
    XCTAssertFalse(connection.isBusy)
    XCTAssertEqual(connection.form, .none)
    XCTAssertNil(connection.notice)
    XCTAssertFalse(connection.hasError)
  }

  func testTestDisconnectAndDefaultMutations() async throws {
    let service = ProviderService()
    let model = CloudProvidersModel(service: service)
    await model.refresh()
    XCTAssertEqual(model.snapshot?.providers.count, 5)
    let connection = CloudProviderConnection(provider: .openai, service: service, onSnapshot: { model.adopt($0) })
    await connection.test(accountId: providerAccountID)
    XCTAssertEqual(connection.notice, "Connection works.")
    connection.showAPIKey()
    await connection.connectAPIKey("secret")
    XCTAssertEqual(connection.form, .none)
    await connection.disconnect(accountId: providerAccountID)
    await model.saveDefault(.auto)
    let saved = await service.savedDefault
    XCTAssertEqual(saved, .auto)
    await model.saveDefault(nil)
    let cleared = await service.savedDefault
    XCTAssertNil(cleared)
  }

  private func waitFor(_ predicate: () async -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
    for _ in 0..<1000 {
      if await predicate() { return }
      try? await Task.sleep(for: .milliseconds(1))
    }
    XCTFail("Timed out waiting for provider state", file: file, line: line)
  }
}

private actor ProviderLoader: HTTPDataLoading {
  struct Reply: Sendable {
    let text: String
    var status = 200
    var failure = false
    init(_ text: String, status: Int = 200, failure: Bool = false) {
      self.text = text; self.status = status; self.failure = failure
    }
  }
  private var replies: [Reply]
  private var captured: [URLRequest] = []
  init(_ replies: [Reply]) { self.replies = replies }
  func requests() -> [URLRequest] { captured }
  func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    captured.append(request)
    guard !replies.isEmpty else { throw CloudProviderError.unexpectedResponse }
    let reply = replies.removeFirst()
    if reply.failure { throw NSError(domain: "secret-key", code: 1) }
    return (Data(reply.text.utf8), HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: nil, headerFields: nil)!)
  }
}

private actor ProviderPause {
  private var waits: [(Double, CheckedContinuation<Void, Never>)] = []
  func sleep(_ duration: Duration) async throws {
    let ms = Double(duration.components.seconds) * 1000 + Double(duration.components.attoseconds) / 1e15
    await withCheckedContinuation { waits.append((ms, $0)) }
  }
  func count() -> Int { waits.count }
  func contains(milliseconds: Double) -> Bool { waits.contains { $0.0 == milliseconds } }
  func release(milliseconds: Double) {
    guard let index = waits.firstIndex(where: { $0.0 == milliseconds }) else { return }
    waits.remove(at: index).1.resume()
  }
  func releaseAll() { let pending = waits; waits = []; pending.forEach { $0.1.resume() } }
}

private actor ProviderService: CloudProvidersService {
  var pollCount = 0
  var lastCode: String?
  var savedDefault: CloudDefaultSelection?
  let oauth: Bool
  let holdStart: Bool
  let cancelRequests: Bool
  private var startWait: CheckedContinuation<Void, Never>?
  var isHoldingStart: Bool { startWait != nil }
  init(oauth: Bool = false, holdStart: Bool = false, cancelRequests: Bool = false) {
    self.oauth = oauth; self.holdStart = holdStart; self.cancelRequests = cancelRequests
  }
  func get() async throws -> CloudProvidersSnapshot {
    if cancelRequests { throw CancellationError() }
    return try JSONDecoder().decode(CloudProvidersSnapshot.self, from: Data(providerSnapshotJSON.utf8))
  }
  func start(provider: CloudProviderID, label: String?) async throws -> CloudProviderLogin {
    if cancelRequests { throw CancellationError() }
    if holdStart { await withCheckedContinuation { startWait = $0 } }
    return try JSONDecoder().decode(CloudProviderLogin.self, from: Data((oauth ? providerOAuthJSON : providerDeviceJSON).utf8))
  }
  func releaseStart() { startWait?.resume(); startWait = nil }
  func poll(provider: CloudProviderID, flowId: UUID) async throws -> CloudProviderPoll {
    pollCount += 1
    return pollCount == 1 ? .pending(intervalMs: 3456) : .connected
  }
  func complete(provider: CloudProviderID, flowId: UUID, code: String) async throws -> CloudProvidersSnapshot { lastCode = code; return try await get() }
  func connectAPIKey(provider: CloudProviderID, apiKey: String, label: String?, cloudflareAccountId: String?, cloudflareGatewayId: String?) async throws -> CloudProvidersSnapshot { try await get() }
  func disconnect(provider: CloudProviderID, accountId: UUID) async throws -> CloudProvidersSnapshot { try await get() }
  func test(provider: CloudProviderID, accountId: UUID) async throws {}
  func rename(provider: CloudProviderID, accountId: UUID, label: String) async throws -> CloudProvidersSnapshot { try await get() }
  func setAccountDefault(provider: CloudProviderID, accountId: UUID, model: CloudAccountDefault?) async throws -> CloudProvidersSnapshot { try await get() }
  func setDefaultSelection(_ selection: CloudDefaultSelection?) async throws -> CloudProvidersSnapshot { savedDefault = selection; return try await get() }
  func setFallbackPolicy(_ policy: CloudFallbackPolicy) async throws -> CloudProvidersSnapshot { try await get() }
  func clearCooldowns(target: CloudProviderTarget?) async throws -> CloudProvidersSnapshot { try await get() }
}

private let providerAccountID = UUID(uuidString: "12345678-1234-4234-8234-123456789abc")!
private let providerDeviceJSON = #"{"kind":"deviceCode","flowId":"00000000-0000-4000-8000-000000000001","userCode":"ABCD-EFGH","verificationUrl":"https://example.test/device","expiresAt":60000,"intervalMs":1000}"#
private let providerOAuthJSON = #"{"kind":"oauthCode","flowId":"00000000-0000-4000-8000-000000000002","authorizeUrl":"https://example.test/authorize?code_challenge=server-owned","expiresAt":60000}"#
private let providerSnapshotJSON = #"{"providers":[{"id":"anthropic","label":"Anthropic","connected":false,"supportsDeviceLogin":false,"supportsOAuthCodeLogin":true,"supportsApiKey":true,"models":[{"id":"claude-test","label":"Claude"}]},{"id":"openai","label":"OpenAI","connected":true,"authKind":"appOAuth","accountLabel":"person@example.test","supportsDeviceLogin":true,"supportsOAuthCodeLogin":false,"supportsApiKey":true,"models":[{"id":"gpt-test","label":"GPT"}]},{"id":"xai","label":"xAI","connected":false,"supportsDeviceLogin":true,"supportsOAuthCodeLogin":false,"supportsApiKey":true,"models":[]},{"id":"google","label":"Google","connected":false,"supportsDeviceLogin":false,"supportsOAuthCodeLogin":false,"supportsApiKey":true,"models":[]},{"id":"cloudflare","label":"Cloudflare AI Gateway","connected":false,"supportsDeviceLogin":false,"supportsOAuthCodeLogin":false,"supportsApiKey":true,"models":[]}],"defaultModel":null}"#
