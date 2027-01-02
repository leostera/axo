import AxoClient
import AxoProtocol
import XCTest

@testable import AxoMobileModel

private let tokenID = UUID(uuidString: "0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49")!
private let hostID = UUID(uuidString: "18355f00-95fd-4c93-8586-a71a8a52bf73")!
private let sessionID = SessionID(rawValue: "00000001-0000-4000-8000-000000000001")!
private let secondSessionID = SessionID(rawValue: "00000002-0000-4000-8000-000000000002")!

private actor WireLoader: HTTPDataLoading {
  struct Reply: Sendable {
    let body: String
    let status: Int
    let contentType: String?
    init(_ body: String, status: Int = 200, contentType: String? = "application/json") {
      self.body = body; self.status = status; self.contentType = contentType
    }
  }
  private var replies: [Reply]
  private var captured: [URLRequest] = []
  init(_ replies: [Reply]) { self.replies = replies }
  func requests() -> [URLRequest] { captured }
  func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    captured.append(request)
    guard !replies.isEmpty else { throw AxoClientError.invalidResponse("no reply queued") }
    let reply = replies.removeFirst()
    var headers: [String: String] = [:]
    if let contentType = reply.contentType { headers["Content-Type"] = contentType }
    return (Data(reply.body.utf8), HTTPURLResponse(
      url: request.url!, statusCode: reply.status, httpVersion: nil, headerFields: headers)!)
  }
}


private actor McpRouteLoader: HTTPDataLoading {
  private let replies: [String: String]
  private var captured: [URLRequest] = []
  init(replies: [String: String]) { self.replies = replies }
  func requests() -> [URLRequest] { captured }
  func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    captured.append(request)
    let body = requestBody(request)
    let name = ((body["params"] as? [String: Any])?["name"] as? String) ?? ""
    guard let reply = replies[name] else { throw AxoClientError.invalidResponse("no reply for \(name)") }
    return (Data(reply.utf8), HTTPURLResponse(
      url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!)
  }
}

private func sessionToken() -> SessionToken {
  SessionToken("axo1.00000000-0000-0000-0000-000000000001." + String(repeating: "A", count: 43))!
}

private func modelTokensClient(_ loader: WireLoader) -> ModelTokensClient {
  ModelTokensClient(tokens: StaticSessionToken(sessionToken()), loader: loader)
}

private func mcpClient(_ loader: any HTTPDataLoading, profile: String) -> AccountMcpClient {
  AccountMcpClient(tokens: StaticSessionToken(sessionToken()), loader: loader, profile: profile)
}

private func requestBody(_ request: URLRequest) -> [String: Any] {
  guard let body = request.httpBody,
    let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return [:] }
  return object
}

private let tokenListJSON = #"{"tokens":[{"id":"0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49","name":"Pi on MacBook","prefix":"axo_mp_1a2b3c4d","createdAt":"2026-12-25T12:00:00.000Z","lastUsedAt":null,"secret":"must-not-be-kept"}]}"#
private let createdTokenJSON = #"{"id":"0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49","name":"Pi on MacBook","token":"axo_mp_1a2b3c4d.0123456789abcdef0123456789abcdef.secret","prefix":"axo_mp_1a2b3c4d","createdAt":"2026-12-25T12:00:00.000Z"}"#

final class ModelTokensWireTests: XCTestCase {
  func testListCreateAndRevokeUseOwnerOnlyAccountEndpoints() async throws {
    let loader = WireLoader([
      .init(tokenListJSON),
      .init(createdTokenJSON, status: 201),
      .init(#"{"ok":true,"id":"0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49"}"#),
    ])
    let client = modelTokensClient(loader)
    let listed = try await client.list()
    XCTAssertEqual(listed.count, 1)
    XCTAssertEqual(listed[0].name, "Pi on MacBook")
    XCTAssertEqual(listed[0].prefix, "axo_mp_1a2b3c4d")
    XCTAssertNil(listed[0].lastUsedAt)
    XCTAssertFalse(String(reflecting: listed).contains("must-not-be-kept"))

    let created = try await client.create(name: "  Pi on MacBook  ")
    XCTAssertEqual(created.token, "axo_mp_1a2b3c4d.0123456789abcdef0123456789abcdef.secret")

    try await client.revoke(id: tokenID)

    let requests = await loader.requests()
    XCTAssertEqual(requests.map { $0.url?.path }, [
      "/api/v1/account/model-tokens",
      "/api/v1/account/model-tokens",
      "/api/v1/account/model-tokens/0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49",
    ])
    XCTAssertEqual(requests.map(\.httpMethod), ["GET", "POST", "DELETE"])
    XCTAssertTrue(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer axo1.") == true })
    XCTAssertTrue(requests.allSatisfy { !$0.httpShouldHandleCookies })
    XCTAssertEqual(requestBody(requests[1])["name"] as? String, "Pi on MacBook")
    XCTAssertEqual(Set(requestBody(requests[1]).keys), ["name"])
  }

  func testRefusalsAndValidationMapToSafeErrors() async {
    for (status, body, expected): (Int, String, ModelTokensError) in [
      (409, #"{"error":"Maximum number of active model tokens reached"}"#, .limitReached),
      (400, #"{"error":"Invalid token name"}"#, .invalidName),
      (503, #"{"error":"Model tokens are unavailable"}"#, .unavailable),
      (403, #"{"error":"Account owner access required"}"#, .refused("Only the account owner can manage model tokens.")),
    ] {
      let client = modelTokensClient(WireLoader([.init(body, status: status)]))
      do {
        _ = try await client.create(name: "Work")
        XCTFail("Expected refusal for \(status)")
      } catch let error as ModelTokensError {
        XCTAssertEqual(error, expected)
      } catch {
        XCTFail("Unexpected error: \(error)")
      }
    }
    let unauthorized = modelTokensClient(WireLoader([.init("{}", status: 401)]))
    do {
      _ = try await unauthorized.list()
      XCTFail("Expected sign-in required")
    } catch {
      XCTAssertEqual(error as? RelayError, .signInRequired)
    }
    let loader = WireLoader([])
    for invalid in ["", "   ", String(repeating: "x", count: 129), "bad\nname"] {
      do {
        _ = try await modelTokensClient(loader).create(name: invalid)
        XCTFail("Expected invalid name")
      } catch {
        XCTAssertEqual(error as? ModelTokensError, .invalidName)
      }
    }
    let requests = await loader.requests()
    XCTAssertTrue(requests.isEmpty, "Invalid names never reach the network")
  }

  func testDecodingRejectsMalformedMetadataAndCreatedSecrets() throws {
    for json in [
      tokenListJSON.replacingOccurrences(of: "axo_mp_1a2b3c4d", with: "sk_live_1a2b3c4d"),
      tokenListJSON.replacingOccurrences(of: "0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49", with: "not-a-uuid"),
      tokenListJSON.replacingOccurrences(of: "2026-12-25T12:00:00.000Z", with: "yesterday"),
      createdTokenJSON.replacingOccurrences(of: "axo_mp_1a2b3c4d.0123456789abcdef0123456789abcdef.secret", with: ""),
    ] {
      XCTAssertThrowsError(try JSONDecoder().decode(ModelTokenList.self, from: Data(json.utf8)))
    }
    let created = try JSONDecoder().decode(CreatedModelToken.self, from: Data(createdTokenJSON.utf8))
    XCTAssertEqual(created.prefix, "axo_mp_1a2b3c4d")
  }

  private struct ModelTokenList: Decodable { let tokens: [ModelToken] }
}

@MainActor
final class ModelTokensModelTests: XCTestCase {
  func testRefreshCreateDismissAndRevoke() async {
    let service = FakeModelTokens()
    let model = ModelTokensModel(service: service)
    await model.refresh()
    XCTAssertTrue(model.loaded)
    XCTAssertEqual(model.tokens.map(\.name), ["Existing"])

    model.nameDraft = "  Pi on MacBook  "
    let made = await model.create()
    XCTAssertTrue(made)
    XCTAssertEqual(model.created?.name, "Pi on MacBook")
    XCTAssertEqual(model.tokens.first?.name, "Pi on MacBook")
    XCTAssertEqual(model.nameDraft, "")
    let lastName = await service.lastCreatedName
    XCTAssertEqual(lastName, "Pi on MacBook")

    model.dismissCreated()
    XCTAssertNil(model.created)
    let createdID = model.tokens.first!.id
    await model.revoke(model.tokens.first!)
    XCTAssertFalse(model.tokens.contains { $0.id == createdID })
    XCTAssertNil(model.error)
  }

  func testInvalidNameAndServiceFailureAreVisibleWithoutStaleSecret() async {
    let service = FakeModelTokens()
    await service.setCreateError(ModelTokensError.limitReached)
    let model = ModelTokensModel(service: service)
    model.nameDraft = " "
    let blank = await model.create()
    XCTAssertFalse(blank)
    XCTAssertEqual(model.error, ModelTokensError.invalidName.localizedDescription)
    model.nameDraft = "Work"
    let failed = await model.create()
    XCTAssertFalse(failed)
    XCTAssertEqual(model.error, ModelTokensError.limitReached.localizedDescription)
    XCTAssertNil(model.created)
  }
}

private actor FakeModelTokens: ModelTokensService {
  var tokens: [ModelToken] = [
    ModelToken(id: UUID(), name: "Existing", prefix: "axo_mp_aaaaaaaa",
      createdAt: "2026-12-25T12:00:00.000Z", lastUsedAt: nil),
  ]
  var createError: Error?
  private(set) var lastCreatedName: String?
  func setCreateError(_ error: Error?) { createError = error }

  func list() async throws -> [ModelToken] { tokens }
  func create(name: String) async throws -> CreatedModelToken {
    if let createError { throw createError }
    lastCreatedName = name
    let token = CreatedModelToken(id: UUID(), name: name,
      token: "axo_mp_bbbbbbbb.0123456789abcdef0123456789abcdef.secret",
      prefix: "axo_mp_bbbbbbbb", createdAt: "2026-12-25T12:00:00.000Z")
    tokens.insert(ModelToken(id: token.id, name: name, prefix: token.prefix,
      createdAt: token.createdAt, lastUsedAt: nil), at: 0)
    return token
  }
  func revoke(id: UUID) async throws { tokens.removeAll { $0.id == id } }
}

final class ManagedAgentsWireTests: XCTestCase {
  func testSnapshotAndActionsUseTheManagedAgentsProfile() async throws {
    let loader = McpRouteLoader(replies: [
      "agents_list": envelope(#"{"agents":[{"id":"studio:00000001-0000-4000-8000-000000000001","sessionId":"studio:00000001-0000-4000-8000-000000000001","name":"Ship it","emoji":"🦀","purpose":"Bring iOS up to speed","statusText":"Running tests","harness":"pi","model":"anthropic/claude-opus-4-1","status":"working","workspace":"file://studio/Users/leo/axo","createdAt":"2026-12-25T11:00:00Z","updatedAt":"2026-12-25T12:00:00Z","lastActivityAt":"2026-12-25T12:00:00Z"},{"id":"studio:00000002-0000-4000-8000-000000000002","name":"Waiting","harness":"pi","status":"input_required"}]}"#),
      "agents_supervisions": envelope(#"{"supervisions":[{"id":"sup_1","supervisor":"studio:00000001-0000-4000-8000-000000000001","worker":"studio:00000002-0000-4000-8000-000000000002","on":["completed","blocked"],"delivery":"followUp","once":false,"createdAt":"2026-12-25T11:00:00Z","updatedAt":"2026-12-25T11:00:00Z"}]}"#),
      "hosts_list": envelope(#"{"hosts":[{"name":"studio","hostId":"18355f00-95fd-4c93-8586-a71a8a52bf73","label":"Studio","kind":"macos","online":true,"workspacePrefix":"file://studio/"}]}"#),
      "agents_cancel": envelope(#"{"stopped":true}"#),
      "agents_delete": envelope(#"{"deleted":true,"archived":true}"#),
      "agents_unsupervise": envelope(#"{"removed":true,"removedCount":1,"supervisionIds":["sup_1"]}"#),
    ])
    let client = ManagedAgentsClient(mcp: mcpClient(loader, profile: "managed-agents"))
    let snapshot = try await client.snapshot()
    XCTAssertEqual(snapshot.agents.count, 2)
    XCTAssertEqual(snapshot.agents[0].displayName, "🦀 Ship it")
    XCTAssertEqual(snapshot.agents[0].purpose, "Bring iOS up to speed")
    XCTAssertEqual(snapshot.agents[0].status, ManagedAgent.Status.working)
    XCTAssertEqual(snapshot.agents[0].sessionTarget?.hostName, "studio")
    XCTAssertEqual(snapshot.agents[0].sessionTarget?.sessionId, sessionID)
    XCTAssertEqual(snapshot.agents[1].status, ManagedAgent.Status.inputRequired)
    XCTAssertEqual(snapshot.supervisions.first?.eventsTitle, "completed, blocked")
    XCTAssertEqual(snapshot.hosts.first?.hostId, hostID)

    try await client.cancel(agentID: snapshot.agents[0].id)
    try await client.archive(agentID: snapshot.agents[1].id)
    let removed = try await client.unsupervise(supervisionID: "sup_1")
    XCTAssertTrue(removed)

    let requests = await loader.requests()
    XCTAssertTrue(requests.allSatisfy { $0.url?.path == "/mcp/managed-agents" })
    XCTAssertTrue(requests.allSatisfy { $0.httpMethod == "POST" })
    let bodies = requests.map(requestBody)
    XCTAssertTrue(bodies.allSatisfy { $0["method"] as? String == "tools/call" })
    let names = bodies.map { ($0["params"] as? [String: Any])?["name"] as? String }
    XCTAssertEqual(Set(names.compactMap { $0 }), [
      "agents_list", "agents_supervisions", "hosts_list", "agents_cancel", "agents_delete", "agents_unsupervise",
    ])
    let argsByTool = Dictionary(uniqueKeysWithValues: zip(names, bodies).compactMap { name, body -> (String, [String: Any])? in
      guard let name, let params = body["params"] as? [String: Any],
        let args = params["arguments"] as? [String: Any] else { return nil }
      return (name, args)
    })
    XCTAssertEqual(argsByTool["agents_cancel"]?["agentId"] as? String,
      "studio:00000001-0000-4000-8000-000000000001")
    XCTAssertEqual(argsByTool["agents_delete"]?["mode"] as? String, "archive")
    XCTAssertEqual(argsByTool["agents_delete"]?["agentId"] as? String, "studio:00000002-0000-4000-8000-000000000002")
    XCTAssertEqual(argsByTool["agents_unsupervise"]?["supervisionId"] as? String, "sup_1")
  }

  func testToolErrorEnvelopeAndSSEResponseAreHandled() async throws {
    let error = WireLoader([.init(envelope(
      #"{"error":{"code":"unknownAgent","message":"No such agent.","retry":"never"}}"#, isError: true))])
    let client = ManagedAgentsClient(mcp: mcpClient(error, profile: "managed-agents"))
    do {
      try await client.cancel(agentID: "studio:missing")
      XCTFail("Expected tool error")
    } catch let refusal as AccountMcpToolError {
      XCTAssertEqual(refusal.code, "unknownAgent")
      XCTAssertEqual(refusal.message, "No such agent.")
    }

    let sse = "event: message\ndata: " + envelope(#"{"stopped":true}"#) + "\n\n"
    let sseLoader = WireLoader([.init(sse, contentType: "text/event-stream")])
    let sseClient = ManagedAgentsClient(mcp: mcpClient(sseLoader, profile: "managed-agents"))
    try await sseClient.cancel(agentID: "studio:any")
  }

  func testAgentDecodingToleratesUnknownStatusesAndMissingOptionalFields() throws {
    let json = #"{"id":"cloud:abc","name":"Cloud","harness":"pi","status":"sleeping"}"#
    let agent = try JSONDecoder().decode(ManagedAgent.self, from: Data(json.utf8))
    XCTAssertEqual(agent.status, .unknown("sleeping"))
    XCTAssertEqual(agent.statusTitle, "sleeping")
    XCTAssertNil(agent.sessionTarget)
    let supervision = try JSONDecoder().decode(ManagedSupervision.self, from: Data(
      #"{"supervisionId":"s1","supervisor":"a:b","worker":"c:d"}"#.utf8))
    XCTAssertEqual(supervision.id, "s1")
    XCTAssertEqual(supervision.eventsTitle, "completed, blocked, failed")
  }
}

@MainActor
final class ManagedAgentsModelTests: XCTestCase {
  func testRefreshActionsAndOpenTarget() async {
    let service = FakeManagedAgents()
    let model = ManagedAgentsModel(service: service)
    await model.refresh()
    XCTAssertEqual(model.agents.count, 2)
    XCTAssertEqual(model.supervisions.count, 1)
    let target = model.openTarget(for: model.agents[0])
    XCTAssertEqual(target?.host, hostID)
    XCTAssertEqual(target?.session, sessionID)

    await model.cancel(model.agents[0])
    XCTAssertEqual(model.agents[0].status, .idle)
    XCTAssertEqual(model.notice, "Stopped Ship it.")

    await model.unsupervise(model.supervisions[0])
    XCTAssertTrue(model.supervisions.isEmpty)
    XCTAssertEqual(model.notice, "Removed supervision.")

    await model.archive(model.agents[1])
    XCTAssertEqual(model.agents.map(\.name), ["Ship it"])
    XCTAssertEqual(model.notice, "Archived Waiting.")
  }

  func testFailureKeepsRowsAndShowsServerWords() async {
    let service = FakeManagedAgents()
    let model = ManagedAgentsModel(service: service)
    await model.refresh()
    await service.setCancelError(AccountMcpToolError(code: "unknownAgent", message: "No such agent."))
    await model.cancel(model.agents[0])
    XCTAssertEqual(model.agents.count, 2)
    XCTAssertEqual(model.error, "No such agent.")
  }
}

private actor FakeManagedAgents: ManagedAgentsService {
  var agents: [ManagedAgent] = [
    ManagedAgent(id: "studio:\(sessionID.rawValue)", sessionId: "studio:\(sessionID.rawValue)",
      name: "Ship it", harness: "pi", status: .working),
    ManagedAgent(id: "studio:\(secondSessionID.rawValue)", sessionId: "studio:\(secondSessionID.rawValue)",
      name: "Waiting", harness: "pi", status: .inputRequired),
  ]
  var supervisions: [ManagedSupervision] = [
    ManagedSupervision(id: "sup_1", supervisor: "studio:\(sessionID.rawValue)",
      worker: "studio:\(secondSessionID.rawValue)"),
  ]
  let hosts = [ManagedHostRef(name: "studio", hostId: hostID, label: "Studio", kind: "macos", online: true)]
  var cancelError: Error?
  func setCancelError(_ error: Error?) { cancelError = error }

  func snapshot() async throws -> ManagedAgentsSnapshot {
    ManagedAgentsSnapshot(agents: agents, supervisions: supervisions, hosts: hosts)
  }
  func cancel(agentID: String) async throws {
    if let cancelError { throw cancelError }
    guard let index = agents.firstIndex(where: { $0.id == agentID }) else { return }
    let agent = agents[index]
    agents[index] = ManagedAgent(id: agent.id, sessionId: agent.sessionId, name: agent.name,
      harness: agent.harness, status: .idle)
  }
  func archive(agentID: String) async throws {
    agents.removeAll { $0.id == agentID }
    supervisions.removeAll { $0.worker == agentID || $0.supervisor == agentID }
  }
  func unsupervise(supervisionID: String) async throws -> Bool {
    let before = supervisions.count
    supervisions.removeAll { $0.id == supervisionID }
    return supervisions.count != before
  }
}

final class TimersWireTests: XCTestCase {
  func testListAndCancelUseTimersProfileAndDecodeMetadata() async throws {
    let loader = WireLoader([
      .init(envelope(#"{"timers":[{"id":"studio:timer_a","kind":"after","status":"scheduled","target":"studio:00000001-0000-4000-8000-000000000001","delivery":"followUp","delayMs":300000,"firedCount":0,"createdAt":"2026-12-25T12:00:00Z","nextFireAt":"2026-12-25T12:05:00Z","durable":false,"metadata":{"secret":"ignored"}},{"id":"studio:timer_b","kind":"interval","status":"cancelled","target":"studio:00000002-0000-4000-8000-000000000002","intervalMs":60000,"maxFirings":5,"firedCount":2}]}"#)),
      .init(envelope(#"{"timerId":"studio:timer_a","cancelled":true}"#)),
    ])
    let client = TimersClient(mcp: mcpClient(loader, profile: "timers"))
    let timers = try await client.list()
    XCTAssertEqual(timers.count, 2)
    XCTAssertEqual(timers[0].kindTitle, "After 5m")
    XCTAssertEqual(timers[0].status, "scheduled")
    XCTAssertTrue(timers[0].isCancellable)
    XCTAssertEqual(timers[0].targetLabel, "studio · 00000001")
    XCTAssertNotNil(timers[0].nextFireDate)
    XCTAssertFalse(String(reflecting: timers).contains("ignored"))
    XCTAssertEqual(timers[1].kindTitle, "Every 1m")
    XCTAssertFalse(timers[1].isCancellable)

    try await client.cancel(timerID: timers[0].id)
    let requests = await loader.requests()
    XCTAssertTrue(requests.allSatisfy { $0.url?.path == "/mcp/timers" })
    let bodies = requests.map(requestBody)
    XCTAssertEqual(bodies.map { ($0["params"] as? [String: Any])?["name"] as? String }, ["timers_list", "timers_cancel"])
    XCTAssertEqual(((bodies[1]["params"] as? [String: Any])?["arguments"] as? [String: Any])?["timerId"] as? String,
      "studio:timer_a")
  }

  @MainActor
  func testModelCancelRemovesAndReportsFailure() async {
    let service = FakeTimers()
    let model = TimersModel(service: service)
    await model.refresh()
    XCTAssertEqual(model.timers.count, 1)
    await model.cancel(model.timers[0])
    XCTAssertTrue(model.timers.isEmpty)
    XCTAssertEqual(model.notice, "Cancelled timer.")

    await service.setTimers([ManagedTimer(id: "studio:timer_c", kind: "after", status: "scheduled",
      target: "studio:\(sessionID.rawValue)", delayMs: 1000)])
    await service.setCancelError(AccountMcpToolError(code: "unknown_timer", message: "Unknown timer."))
    await model.refresh()
    await model.cancel(model.timers[0])
    XCTAssertEqual(model.error, "Unknown timer.")
    XCTAssertEqual(model.timers.count, 1)
  }
}

private actor FakeTimers: TimersService {
  var timers: [ManagedTimer] = [
    ManagedTimer(id: "studio:timer_a", kind: "after", status: "scheduled",
      target: "studio:\(sessionID.rawValue)", delayMs: 300000),
  ]
  var cancelError: Error?
  func setTimers(_ next: [ManagedTimer]) { timers = next }
  func setCancelError(_ error: Error?) { cancelError = error }
  func list() async throws -> [ManagedTimer] { timers }
  func cancel(timerID: String) async throws {
    if let cancelError { throw cancelError }
    timers.removeAll { $0.id == timerID }
  }
}

private func envelope(_ structured: String, isError: Bool = false) -> String {
  let flag = isError ? #","isError":true"# : ""
  return #"{"jsonrpc":"2.0","id":"1","result":{"content":[{"type":"text","text":\#(jsonString(structured))}],"structuredContent":\#(structured)\#(flag)}}"#
}

private func jsonString(_ raw: String) -> String {
  let data = try! JSONSerialization.data(withJSONObject: [raw], options: [])
  let text = String(decoding: data, as: UTF8.self)
  return String(text.dropFirst().dropLast())
}
