import AxoClient
@testable import AxoMobileModel
import Foundation
import XCTest

final class MultiAccountProvidersContractTests: XCTestCase {
  func testSnapshotDecodesAllAccountsAndRoutingWithoutCollapsingProviderIdentity() throws {
    let value = try multiSnapshot()
    let accounts = value.providers[0].accounts
    XCTAssertEqual(accounts.count, 2)
    XCTAssertEqual(accounts.map(\.accountId), [personalID, workID])
    XCTAssertEqual(accounts.map(\.label), ["Personal", "work@example.test"])
    XCTAssertEqual(accounts[0].authKind, .deviceCode)
    XCTAssertEqual(accounts[1].authKind, .apiKey)
    XCTAssertEqual(accounts[1].keyHint, "…work")
    XCTAssertEqual(accounts[1].baseUrl?.absoluteString, "https://api.example.test")
    XCTAssertEqual(accounts[1].generation, 3)
    XCTAssertEqual(accounts[1].defaultModel?.thinking, .high)
    XCTAssertEqual(accounts[1].models.map(\.id), ["gpt-work"])
    XCTAssertEqual(value.defaultSelection, .pinned(workTarget))
    XCTAssertEqual(value.fallbackPolicy.primary, personalTarget)
    XCTAssertEqual(value.fallbackPolicy.fallbacks, [workTarget])
    XCTAssertEqual(value.fallbackPolicy.cooldownMs, 60000)
    XCTAssertEqual(value.fallbackPolicy.thinking, .medium)
    XCTAssertEqual(value.cooldowns.first?.target, workTargetWithoutThinking)
    XCTAssertEqual(value.cooldowns.first?.statusCode, 429)
    XCTAssertEqual(value.cooldowns.first?.reason, "Rate limited")
    XCTAssertEqual(value.cooldowns.first?.failedAt, 1000)
    XCTAssertEqual(value.cooldowns.first?.expiresAt, 61000)
    XCTAssertTrue(value.contains(workTarget))
  }

  func testAllAuthKindsAndPerAccountDefaultsDecode() throws {
    for kind in ["deviceCode", "oauthCode", "apiKey", "appOAuth"] {
      var payload = multiPayload()
      var providers = payload["providers"] as! [[String: Any]]
      var accounts = providers[0]["accounts"] as! [[String: Any]]
      accounts[0]["authKind"] = kind
      accounts[0]["expiresAt"] = 123456
      accounts[0]["defaultModel"] = NSNull()
      providers[0]["accounts"] = accounts; payload["providers"] = providers
      let account = try decode(payload).accounts[0]
      XCTAssertEqual(account.authKind.rawValue, kind)
      XCTAssertEqual(account.expiresAt, 123456)
      XCTAssertNil(account.defaultModel)
    }
  }

  func testLegacySnapshotDefaultsDoNotInventAnAccountIdentity() throws {
    var payload = multiPayload()
    payload.removeValue(forKey: "defaultSelection")
    payload.removeValue(forKey: "fallbackPolicy")
    payload.removeValue(forKey: "cooldowns")
    var providers = payload["providers"] as! [[String: Any]]
    providers[0].removeValue(forKey: "accounts"); payload["providers"] = providers
    let value = try decode(payload)
    XCTAssertTrue(value.accounts.isEmpty)
    XCTAssertNil(value.defaultSelection)
    XCTAssertEqual(value.fallbackPolicy, .disabled)
    XCTAssertTrue(value.cooldowns.isEmpty)
    XCTAssertFalse(value.contains(workTarget))
  }

  func testUnknownSecretFieldsAreNotRetainedAtAnyKnownDepth() throws {
    var payload = multiPayload()
    var providers = payload["providers"] as! [[String: Any]]
    var accounts = providers[0]["accounts"] as! [[String: Any]]
    accounts[0]["secret"] = "secret-sentinel"
    accounts[0]["accessToken"] = "secret-sentinel"
    providers[0]["accounts"] = accounts; providers[0]["apiKey"] = "secret-sentinel"
    payload["providers"] = providers; payload["secret"] = "secret-sentinel"
    var selection = payload["defaultSelection"] as! [String: Any]
    selection["secret"] = "secret-sentinel"; payload["defaultSelection"] = selection
    let value = try decode(payload)
    XCTAssertEqual(value, try multiSnapshot())
    XCTAssertFalse(String(reflecting: value).contains("secret-sentinel"))
  }

  func testMalformedKnownAccountAndRoutingFieldsAreRejected() throws {
    for update: (inout [String: Any]) -> Void in [
      { $0["defaultSelection"] = ["mode": "pinned", "provider": "openai", "model": "gpt"] },
      { $0["defaultSelection"] = ["mode": "future"] },
      { $0["fallbackPolicy"] = ["enabled": true] },
      { $0["cooldowns"] = ["unexpected": 123] },
      { payload in
        var providers = payload["providers"] as! [[String: Any]]
        var accounts = providers[0]["accounts"] as! [[String: Any]]
        accounts[0]["accountId"] = "not-a-uuid"
        providers[0]["accounts"] = accounts; payload["providers"] = providers
      },
      { payload in
        var providers = payload["providers"] as! [[String: Any]]
        var accounts = providers[0]["accounts"] as! [[String: Any]]
        accounts[0]["defaultModel"] = ["model": "invalid model"]
        providers[0]["accounts"] = accounts; payload["providers"] = providers
      },
      { payload in
        var providers = payload["providers"] as! [[String: Any]]
        var accounts = providers[0]["accounts"] as! [[String: Any]]
        accounts[0]["provider"] = "google"
        providers[0]["accounts"] = accounts; payload["providers"] = providers
      },
      { payload in
        var providers = payload["providers"] as! [[String: Any]]
        let accounts = providers[0]["accounts"] as! [[String: Any]]
        providers[0]["accounts"] = [accounts[0], accounts[0]]; payload["providers"] = providers
      }
    ] {
      var payload = multiPayload(); update(&payload)
      XCTAssertThrowsError(try decode(payload))
    }
  }

  func testAccountAndCooldownValueBoundsMatchProtocol() throws {
    for field in ["generation", "createdAt", "updatedAt"] {
      var payload = multiPayload()
      var providers = payload["providers"] as! [[String: Any]]
      var accounts = providers[0]["accounts"] as! [[String: Any]]
      accounts[0][field] = -1
      providers[0]["accounts"] = accounts; payload["providers"] = providers
      XCTAssertThrowsError(try decode(payload), field)
    }
    for bad: [String: Any] in [
      ["targetKey": "", "reason": "Rate limited", "failedAt": 0, "expiresAt": 1],
      ["targetKey": workTarget.id, "reason": "", "failedAt": 0, "expiresAt": 1],
      ["targetKey": workTarget.id, "reason": "Rate limited", "statusCode": 600, "failedAt": 0, "expiresAt": 1],
      ["targetKey": workTarget.id, "reason": "Rate limited", "failedAt": -1, "expiresAt": 1]
    ] {
      var payload = multiPayload(); payload["cooldowns"] = [bad]
      XCTAssertThrowsError(try decode(payload))
    }
  }

  func testTargetKeyKeepsColonsAndIgnoresThinkingForCooldownIdentity() throws {
    let target = try XCTUnwrap(CloudProviderTarget(provider: .openai, accountId: workID, model: "custom:v1@cloud", thinking: .xhigh))
    XCTAssertEqual(CloudProviderTarget(key: target.id)?.model, "custom:v1@cloud")
    XCTAssertEqual(CloudProviderTarget(key: target.id)?.accountId, workID)
    XCTAssertNil(CloudProviderTarget(key: "openai:not-a-uuid:model"))
    XCTAssertNil(CloudProviderTarget(key: "unknown:\(workID):model"))
    XCTAssertEqual(target.id, CloudProviderTarget(provider: .openai, accountId: workID, model: target.model, thinking: .off)?.id)
  }

  func testPolicyRejectsDuplicateFailureDomainsEvenWithDifferentThinking() throws {
    let changedThinking = try XCTUnwrap(CloudProviderTarget(provider: .openai, accountId: personalID, model: personalTarget.model, thinking: .off))
    XCTAssertNil(CloudFallbackPolicy(enabled: true, primary: personalTarget, fallbacks: [changedThinking]))
    XCTAssertNil(CloudFallbackPolicy(enabled: false, primary: nil, fallbacks: [workTarget, workTarget]))
    // Same provider/model, different credentials is a distinct valid route.
    let anotherAccount = try XCTUnwrap(CloudProviderTarget(provider: .openai, accountId: workID, model: personalTarget.model))
    XCTAssertNotNil(CloudFallbackPolicy(enabled: true, primary: personalTarget, fallbacks: [anotherAccount]))
    for ms in [0, 999, 86400001] { XCTAssertNil(CloudFallbackPolicy(enabled: true, primary: nil, fallbacks: [], cooldownMs: ms)) }
    for ms in [1000, 86400000] { XCTAssertNotNil(CloudFallbackPolicy(enabled: true, primary: nil, fallbacks: [], cooldownMs: ms)) }
    let many = (0..<65).map { CloudProviderTarget(provider: .openai, accountId: workID, model: "model-\($0)")! }
    XCTAssertNil(CloudFallbackPolicy(enabled: true, primary: nil, fallbacks: many))
    XCTAssertNotNil(CloudFallbackPolicy(enabled: true, primary: nil, fallbacks: Array(many.prefix(64))))
  }

  func testSelectionRoundTripsAndEncodesNoLegacyFields() throws {
    for selection in [CloudDefaultSelection.auto, .pinned(workTarget)] {
      let data = try JSONEncoder().encode(selection)
      XCTAssertEqual(try JSONDecoder().decode(CloudDefaultSelection.self, from: data), selection)
      let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
      XCTAssertEqual(Set(body.keys), selection == .auto ? ["mode"] : ["mode", "provider", "accountId", "model", "thinking"])
    }
    let data = try JSONEncoder().encode(CloudFallbackPolicy.disabled)
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertTrue(body["primary"] is NSNull)
  }
}

final class MultiAccountProvidersTransportTests: XCTestCase {
  func testAccountOperationsAlwaysSendExplicitAccountAndExactFields() async throws {
    let loader = MultiProviderLoader()
    let client = multiClient(loader)
    _ = try await client.disconnect(provider: .openai, accountId: workID)
    try await client.test(provider: .openai, accountId: personalID)
    _ = try await client.rename(provider: .openai, accountId: workID, label: " Work ")
    _ = try await client.setAccountDefault(provider: .openai, accountId: workID, model: CloudAccountDefault(model: " custom:model ", thinking: .xhigh))
    _ = try await client.setAccountDefault(provider: .openai, accountId: personalID, model: nil)
    let bodies = try await loader.bodies()
    XCTAssertEqual(bodies.compactMap { $0["op"] as? String }, ["disconnect", "test", "rename", "setAccountDefault", "setAccountDefault"])
    XCTAssertEqual(bodies.compactMap { $0["accountId"] as? String }, [workID, personalID, workID, workID, personalID].map { $0.uuidString.lowercased() })
    XCTAssertEqual(Set(bodies[0].keys), ["op", "provider", "accountId"])
    XCTAssertEqual(Set(bodies[1].keys), ["op", "provider", "accountId"])
    XCTAssertEqual(Set(bodies[2].keys), ["op", "provider", "accountId", "label"])
    XCTAssertEqual(bodies[2]["label"] as? String, "Work")
    XCTAssertEqual(Set(bodies[3].keys), ["op", "provider", "accountId", "model", "thinking"])
    XCTAssertEqual(bodies[3]["model"] as? String, "custom:model")
    XCTAssertEqual(bodies[3]["thinking"] as? String, "xhigh")
    XCTAssertEqual(Set(bodies[4].keys), ["op", "provider", "accountId", "model"])
    XCTAssertTrue(bodies[4]["model"] is NSNull)
  }

  func testLabelsAreOptionalOnAddAndValidatedBeforeNetwork() async throws {
    let loader = MultiProviderLoader()
    let client = multiClient(loader)
    _ = try await client.start(provider: .openai, label: " Personal ")
    _ = try await client.connectAPIKey(provider: .google, apiKey: " key ", label: " Work ")
    _ = try await client.start(provider: .anthropic, label: "  ")
    let bodies = try await loader.bodies()
    XCTAssertEqual(bodies[0]["label"] as? String, "Personal")
    XCTAssertEqual(bodies[1]["label"] as? String, "Work")
    XCTAssertEqual(bodies[1]["apiKey"] as? String, "key")
    XCTAssertNil(bodies[2]["label"])
    for label in ["", "a\nb", "a\u{7f}b", String(repeating: "a", count: 129)] {
      do { _ = try await client.rename(provider: .openai, accountId: workID, label: label); XCTFail("Invalid label") }
      catch { XCTAssertEqual(error as? CloudProviderError, .invalidLabel) }
    }
    XCTAssertEqual(try CloudProvidersClient.accountLabel("work@example.test"), "work@example.test")
    XCTAssertEqual(try CloudProvidersClient.accountLabel(String(repeating: "a", count: 128)).count, 128)
    let count = await loader.count
    XCTAssertEqual(count, 3)
  }

  func testRoutingOperationsMatchWebNullAndOptionalSemantics() async throws {
    let loader = MultiProviderLoader()
    let client = multiClient(loader)
    _ = try await client.setDefaultSelection(.auto)
    _ = try await client.setDefaultSelection(.pinned(workTarget))
    _ = try await client.setDefaultSelection(nil)
    _ = try await client.setFallbackPolicy(CloudFallbackPolicy(enabled: true, thinking: .medium, primary: personalTarget, fallbacks: [workTarget], cooldownMs: 60000)!)
    _ = try await client.clearCooldowns()
    _ = try await client.clearCooldowns(target: workTarget)
    let bodies = try await loader.bodies()
    XCTAssertEqual(bodies.compactMap { $0["op"] as? String }, ["setDefaultSelection", "setDefaultSelection", "setDefaultSelection", "setFallbackPolicy", "clearCooldowns", "clearCooldowns"])
    XCTAssertEqual(bodies[0]["defaultSelection"] as? [String: String], ["mode": "auto"])
    XCTAssertEqual((bodies[1]["defaultSelection"] as? [String: String])?["accountId"], workID.uuidString.lowercased())
    XCTAssertTrue(bodies[2]["defaultSelection"] is NSNull)
    let policy = try XCTUnwrap(bodies[3]["fallbackPolicy"] as? [String: Any])
    XCTAssertEqual(policy["enabled"] as? Bool, true)
    XCTAssertEqual(policy["cooldownMs"] as? Int, 60000)
    XCTAssertEqual((policy["fallbacks"] as? [[String: String]])?.first?["accountId"], workID.uuidString.lowercased())
    XCTAssertEqual(Set(bodies[4].keys), ["op"])
    XCTAssertEqual((bodies[5]["target"] as? [String: String])?["model"], workTarget.model)
  }

  func testTestRejectsUnconfirmedConnection() async throws {
    let loader = MultiProviderLoader(testOK: false)
    do { try await multiClient(loader).test(provider: .openai, accountId: workID); XCTFail("Missing confirmation") }
    catch { XCTAssertEqual(error as? CloudProviderError, .unexpectedResponse) }
  }
}

@MainActor
final class MultiAccountProvidersStateTests: XCTestCase {
  func testAccountActionsKeepIdentityThroughConnectionAndRefreshTestCooldowns() async throws {
    let loader = MultiProviderLoader()
    let model = CloudProvidersModel(service: multiClient(loader))
    await model.refresh()
    let connection = CloudProviderConnection(provider: .openai, service: model.service, onSnapshot: { model.adopt($0) })
    await connection.rename(accountId: workID, label: "Work")
    await connection.setAccountDefault(accountId: workID, model: CloudAccountDefault(model: "gpt-work"))
    await connection.test(accountId: workID)
    XCTAssertEqual(connection.notice, "Connection works.")
    await connection.disconnect(accountId: workID)
    let bodies = try await loader.bodies()
    XCTAssertEqual(bodies.count, 4)
    XCTAssertTrue(bodies.allSatisfy { $0["accountId"] as? String == workID.uuidString.lowercased() })
    let gets = await loader.gets
    XCTAssertEqual(gets, 2, "Test must refresh server cooldown state")
  }

  func testRoutingDraftRoundTripUsesAccountModelsAndCustomIDs() throws {
    let snapshot = try multiSnapshot()
    var draft = CloudRoutingDraft(policy: snapshot.fallbackPolicy)
    XCTAssertEqual(draft.policy(in: snapshot), snapshot.fallbackPolicy)
    draft.primary.accountId = workID
    draft.primary.selectAccount(in: snapshot)
    XCTAssertEqual(draft.primary.model, "gpt-work")
    XCTAssertEqual(draft.primary.thinking, .high)
    draft.fallbacks = []
    draft.primary.model = "custom/model:v2"
    XCTAssertEqual(draft.policy(in: snapshot)?.primary?.accountId, workID)
    XCTAssertEqual(draft.policy(in: snapshot)?.primary?.model, "custom/model:v2")
  }

  func testReorderingPromotesPrimaryAndPreservesStableRowIdentity() throws {
    let snapshot = try multiSnapshot()
    var draft = CloudRoutingDraft(policy: snapshot.fallbackPolicy)
    let primaryID = draft.primary.id
    let fallbackID = draft.fallbacks[0].id
    draft.moveUp(fallbackID)
    XCTAssertEqual(draft.primary.id, fallbackID)
    XCTAssertEqual(draft.fallbacks[0].id, primaryID)
    XCTAssertEqual(draft.policy(in: snapshot)?.primary, workTarget)
    draft.promoteFirstFallback()
    XCTAssertEqual(draft.primary.id, primaryID)
    XCTAssertEqual(draft.fallbacks[0].id, fallbackID)
    draft.addFallback(in: snapshot)
    let last = draft.fallbacks[1].id
    draft.moveUp(last)
    XCTAssertEqual(draft.fallbacks.map(\.id), [last, fallbackID])
    draft.moveDown(last)
    XCTAssertEqual(draft.fallbacks.map(\.id), [fallbackID, last])
    draft.moveDown(last)
    XCTAssertEqual(draft.fallbacks.last?.id, last)
  }

  func testEmptyPrimaryStaysExplicitAndFirstFallbackCanBePromoted() throws {
    let snapshot = try multiSnapshot()
    var draft = CloudRoutingDraft(policy: .disabled)
    XCTAssertNil(draft.primary.accountId)
    XCTAssertNil(draft.policy(in: snapshot)?.primary)
    draft.addFallback(in: snapshot)
    XCTAssertEqual(draft.fallbacks.count, 1)
    draft.promoteFirstFallback()
    XCTAssertNotNil(draft.primary.accountId)
    XCTAssertTrue(draft.fallbacks.isEmpty)
    draft.promoteFirstFallback()
    XCTAssertNotNil(draft.primary.accountId)
  }

  func testDraftRejectsDuplicateDisconnectedMissingAndMalformedRoutes() throws {
    let snapshot = try multiSnapshot()
    var draft = CloudRoutingDraft(policy: snapshot.fallbackPolicy)
    draft.fallbacks[0] = CloudRouteDraft(target: personalTarget)
    XCTAssertNil(draft.policy(in: snapshot))
    draft.fallbacks.removeAll()
    draft.primary.model = "has spaces"
    XCTAssertNil(draft.policy(in: snapshot))
    draft.primary.model = "valid"
    draft.primary.accountId = UUID()
    XCTAssertNil(draft.policy(in: snapshot))
    var payload = multiPayload()
    var providers = payload["providers"] as! [[String: Any]]
    var accounts = providers[0]["accounts"] as! [[String: Any]]
    accounts[0]["connected"] = false; providers[0]["accounts"] = accounts; payload["providers"] = providers
    draft = CloudRoutingDraft(policy: snapshot.fallbackPolicy)
    XCTAssertNil(draft.policy(in: try decode(payload)))
  }

  func testDraftCooldownBoundaryAndAddLimit() throws {
    let snapshot = try multiSnapshot()
    var draft = CloudRoutingDraft(policy: .disabled)
    for bad in ["0", "0.999", "86401", "inf", "nan", "not a number", "1.0001"] {
      draft.cooldownSeconds = bad; XCTAssertNil(draft.policy(in: snapshot), bad)
    }
    for good in ["", "1", "86400", "1.5", "1.001", "1.234"] {
      draft.cooldownSeconds = good; XCTAssertNotNil(draft.policy(in: snapshot), good)
    }
    draft.cooldownSeconds = "1.5"
    XCTAssertEqual(draft.policy(in: snapshot)?.cooldownMs, 1500)
    for _ in 0..<65 { draft.addFallback(in: snapshot) }
    XCTAssertEqual(draft.fallbacks.count, 64)
  }

  func testSavingRoutingAndClearingCooldownsAdoptsServerSnapshot() async throws {
    let loader = MultiProviderLoader()
    let model = CloudProvidersModel(service: multiClient(loader))
    model.adopt(try multiSnapshot())
    await model.saveDefault(.pinned(workTarget))
    await model.savePolicy(model.snapshot!.fallbackPolicy)
    await model.clearCooldowns(target: workTarget)
    XCTAssertEqual(model.notice, "Cooldowns cleared.")
    XCTAssertFalse(model.isSaving)
    let bodies = try await loader.bodies()
    XCTAssertEqual(bodies.count, 3)
  }

  func testInvalidAccountCannotBecomePinnedDefaultOrPolicy() async throws {
    let loader = MultiProviderLoader()
    let model = CloudProvidersModel(service: multiClient(loader))
    model.adopt(try multiSnapshot())
    let unavailable = CloudProviderTarget(provider: .openai, accountId: UUID(), model: "gpt")!
    await model.saveDefault(.pinned(unavailable))
    await model.savePolicy(CloudFallbackPolicy(enabled: true, primary: unavailable, fallbacks: [])!)
    let count = await loader.count
    XCTAssertEqual(count, 0)
  }

  func testOlderRefreshCannotOverwriteAdoptedMutation() async throws {
    let loader = MultiProviderLoader(holdGet: true)
    let model = CloudProvidersModel(service: multiClient(loader))
    let refresh = Task { await model.refresh() }
    await waitFor { await loader.isHoldingGet }
    let updated = CloudProvidersSnapshot(providers: [], defaultModel: nil, defaultSelection: .auto)
    model.adopt(updated)
    await loader.releaseGet()
    await refresh.value
    XCTAssertEqual(model.snapshot, updated)
  }

  func testCancelIgnoresLateAccountActionAndNeverDisplaysSuccess() async throws {
    let loader = MultiProviderLoader(holdGet: true)
    var snapshots = 0
    let connection = CloudProviderConnection(provider: .openai, service: multiClient(loader), onSnapshot: { _ in snapshots += 1 })
    let test = Task { await connection.test(accountId: workID) }
    await waitFor { await loader.isHoldingGet }
    connection.cancel()
    await loader.releaseGet()
    await test.value
    XCTAssertEqual(snapshots, 0)
    XCTAssertNil(connection.notice)
    XCTAssertFalse(connection.isBusy)
  }

  func testStaleFailedRefreshDoesNotReplaceMutationSuccessNotice() async throws {
    let loader = MultiProviderLoader(holdGet: true, failGet: true)
    let model = CloudProvidersModel(service: multiClient(loader))
    let refresh = Task { await model.refresh() }
    await waitFor { await loader.isHoldingGet }
    await model.saveDefault(.auto)
    await loader.releaseGet()
    await refresh.value
    XCTAssertEqual(model.notice, "Cloud default saved.")
    XCTAssertNotNil(model.snapshot)
  }

  func testMutationsAreSerializedAndRefreshCannotStartDuringSave() async throws {
    let loader = MultiProviderLoader(holdChange: true)
    let model = CloudProvidersModel(service: multiClient(loader))
    model.adopt(try multiSnapshot())
    let save = Task { await model.saveDefault(.auto) }
    await waitFor { await loader.isHoldingChange }
    await model.refresh()
    await model.clearCooldowns()
    await model.savePolicy(.disabled)
    let count = await loader.count
    XCTAssertEqual(count, 1)
    XCTAssertTrue(model.isSaving)
    await loader.releaseChange()
    await save.value
    XCTAssertFalse(model.isSaving)
    XCTAssertEqual(model.notice, "Cloud default saved.")
  }

  private func waitFor(_ predicate: () async -> Bool) async {
    for _ in 0..<1000 {
      if await predicate() { return }
      try? await Task.sleep(for: .milliseconds(1))
    }
    XCTFail("Timed out")
  }
}

private let personalID = UUID(uuidString: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")!
private let workID = UUID(uuidString: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")!
private let personalTarget = CloudProviderTarget(provider: .openai, accountId: personalID, model: "gpt-personal", thinking: .low)!
private let workTarget = CloudProviderTarget(provider: .openai, accountId: workID, model: "gpt-work", thinking: .high)!
private let workTargetWithoutThinking = CloudProviderTarget(provider: .openai, accountId: workID, model: "gpt-work")!

private func multiPayload() -> [String: Any] {
  let accounts: [[String: Any]] = [(personalID, "Personal", "deviceCode", "gpt-personal", "low"),
    (workID, "work@example.test", "apiKey", "gpt-work", "high")].map { id, label, auth, model, thinking in
    ["accountId": id.uuidString.lowercased(), "provider": "openai", "label": label, "connected": true,
      "authKind": auth, "keyHint": "…work", "baseUrl": "https://api.example.test",
      "defaultModel": ["model": model, "thinking": thinking], "generation": 3, "createdAt": 100, "updatedAt": 200,
      "models": [["id": model, "label": model]]]
  }
  func target(_ value: CloudProviderTarget) -> [String: Any] {
    ["provider": value.provider.rawValue, "accountId": value.accountId.uuidString.lowercased(),
      "model": value.model, "thinking": value.thinking!.rawValue]
  }
  var selection = target(workTarget); selection["mode"] = "pinned"
  return ["providers": [["id": "openai", "label": "OpenAI", "connected": true, "accounts": accounts,
      "supportsDeviceLogin": true, "supportsOAuthCodeLogin": false, "supportsApiKey": true, "models": []]],
    "defaultModel": NSNull(), "defaultSelection": selection,
    "fallbackPolicy": ["enabled": true, "thinking": "medium", "primary": target(personalTarget), "fallbacks": [target(workTarget)], "cooldownMs": 60000],
    "cooldowns": [["targetKey": workTarget.id, "reason": "Rate limited", "statusCode": 429, "failedAt": 1000, "expiresAt": 61000]]]
}
private func decode(_ payload: [String: Any]) throws -> CloudProvidersSnapshot {
  try JSONDecoder().decode(CloudProvidersSnapshot.self, from: JSONSerialization.data(withJSONObject: payload))
}
private func multiSnapshot() throws -> CloudProvidersSnapshot { try decode(multiPayload()) }
private func multiClient(_ loader: MultiProviderLoader) -> CloudProvidersClient {
  let token = SessionToken("axo1.00000000-0000-0000-0000-000000000001." + String(repeating: "A", count: 43))!
  return CloudProvidersClient(tokens: StaticSessionToken(token), loader: loader)
}
private actor MultiProviderLoader: HTTPDataLoading {
  private var requests: [URLRequest] = []
  private let testOK: Bool
  private let holdGet: Bool
  private let failGet: Bool
  private let holdChange: Bool
  private var pendingGet: CheckedContinuation<Void, Never>?
  private var pendingChange: CheckedContinuation<Void, Never>?
  var isHoldingGet: Bool { pendingGet != nil }
  var isHoldingChange: Bool { pendingChange != nil }
  var count: Int { requests.count }
  var gets: Int { requests.filter { $0.httpMethod == "GET" }.count }
  init(testOK: Bool = true, holdGet: Bool = false, failGet: Bool = false, holdChange: Bool = false) {
    self.testOK = testOK; self.holdGet = holdGet; self.failGet = failGet; self.holdChange = holdChange
  }
  func releaseGet() { pendingGet?.resume(); pendingGet = nil }
  func releaseChange() { pendingChange?.resume(); pendingChange = nil }
  func bodies() throws -> [[String: Any]] {
    try requests.compactMap(\.httpBody).map { try JSONSerialization.jsonObject(with: $0) as! [String: Any] }
  }
  func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    requests.append(request)
    if holdGet, request.httpMethod == "GET" { await withCheckedContinuation { pendingGet = $0 } }
    if failGet, request.httpMethod == "GET" { throw URLError(.notConnectedToInternet) }
    if holdChange, request.httpMethod == "POST" { await withCheckedContinuation { pendingChange = $0 } }
    let body = try request.httpBody.map { try JSONSerialization.jsonObject(with: $0) as! [String: Any] }
    let data: Data
    switch body?["op"] as? String {
    case "test": data = try JSONSerialization.data(withJSONObject: ["ok": testOK])
    case "startLogin": data = Data(#"{"kind":"oauthCode","flowId":"00000000-0000-4000-8000-000000000001","authorizeUrl":"https://example.test/oauth","expiresAt":9999999999999}"#.utf8)
    default: data = try JSONSerialization.data(withJSONObject: multiPayload())
    }
    return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
  }
}
