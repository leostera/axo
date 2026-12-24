import AxoClient
import Foundation

public protocol CloudProvidersService: Sendable {
  func get() async throws -> CloudProvidersSnapshot
  func start(provider: CloudProviderID, label: String?) async throws -> CloudProviderLogin
  func poll(provider: CloudProviderID, flowId: UUID) async throws -> CloudProviderPoll
  func complete(provider: CloudProviderID, flowId: UUID, code: String) async throws -> CloudProvidersSnapshot
  func connectAPIKey(provider: CloudProviderID, apiKey: String, label: String?, cloudflareAccountId: String?, cloudflareGatewayId: String?) async throws -> CloudProvidersSnapshot
  func disconnect(provider: CloudProviderID, accountId: UUID) async throws -> CloudProvidersSnapshot
  func test(provider: CloudProviderID, accountId: UUID) async throws
  func rename(provider: CloudProviderID, accountId: UUID, label: String) async throws -> CloudProvidersSnapshot
  func setAccountDefault(provider: CloudProviderID, accountId: UUID, model: CloudAccountDefault?) async throws -> CloudProvidersSnapshot
  func setDefaultSelection(_ selection: CloudDefaultSelection?) async throws -> CloudProvidersSnapshot
  func setFallbackPolicy(_ policy: CloudFallbackPolicy) async throws -> CloudProvidersSnapshot
  func clearCooldowns(target: CloudProviderTarget?) async throws -> CloudProvidersSnapshot
}

/// Only talks to the owner-only account API. Never sends credentials through chat or URLs.
public struct CloudProvidersClient: CloudProvidersService, Sendable {
  private let endpoint: RelayEndpoint
  private let tokens: any SessionTokenProvider
  private let loader: any HTTPDataLoading

  public init(endpoint: RelayEndpoint = .production, tokens: any SessionTokenProvider,
    loader: any HTTPDataLoading = RelayCredentials.makeURLSession()
  ) {
    self.endpoint = endpoint; self.tokens = tokens; self.loader = loader
  }

  public func get() async throws -> CloudProvidersSnapshot { try await request(nil) }
  public func start(provider: CloudProviderID, label: String? = nil) async throws -> CloudProviderLogin {
    try await request(Body(op: "startLogin", provider: provider, label: Self.optionalLabel(label)))
  }
  public func poll(provider: CloudProviderID, flowId: UUID) async throws -> CloudProviderPoll {
    try await request(Body(op: "pollLogin", provider: provider, flowId: flowId))
  }
  public func complete(provider: CloudProviderID, flowId: UUID, code: String) async throws -> CloudProvidersSnapshot {
    let code = try Self.credential(code, key: false)
    return try await request(Body(op: "completeLogin", provider: provider, flowId: flowId, code: code))
  }
  public func connectAPIKey(provider: CloudProviderID, apiKey: String, label: String? = nil, cloudflareAccountId: String? = nil, cloudflareGatewayId: String? = nil) async throws -> CloudProvidersSnapshot {
    let key = try Self.credential(apiKey, key: true)
    let accountId = cloudflareAccountId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let gatewayId = cloudflareGatewayId?.trimmingCharacters(in: .whitespacesAndNewlines)
    return try await request(Body(
      op: "connectApiKey", provider: provider, label: Self.optionalLabel(label), apiKey: key,
      cloudflareAccountId: accountId?.isEmpty == false ? accountId : nil,
      cloudflareGatewayId: gatewayId?.isEmpty == false ? gatewayId : nil
    ))
  }
  public func disconnect(provider: CloudProviderID, accountId: UUID) async throws -> CloudProvidersSnapshot {
    try await request(Body(op: "disconnect", provider: provider, accountId: accountId))
  }
  public func test(provider: CloudProviderID, accountId: UUID) async throws {
    struct Confirmation: Decodable { let ok: Bool }
    let result: Confirmation = try await request(Body(op: "test", provider: provider, accountId: accountId))
    guard result.ok else { throw CloudProviderError.unexpectedResponse }
  }
  public func rename(provider: CloudProviderID, accountId: UUID, label: String) async throws -> CloudProvidersSnapshot {
    try await request(Body(op: "rename", provider: provider, accountId: accountId, label: Self.accountLabel(label)))
  }
  public func setAccountDefault(provider: CloudProviderID, accountId: UUID, model: CloudAccountDefault?) async throws -> CloudProvidersSnapshot {
    try await request(Body(op: "setAccountDefault", provider: provider, accountId: accountId,
      model: model?.model, thinking: model?.thinking))
  }
  public func setDefaultSelection(_ selection: CloudDefaultSelection?) async throws -> CloudProvidersSnapshot {
    try await request(Body(op: "setDefaultSelection", defaultSelection: selection))
  }
  public func setFallbackPolicy(_ policy: CloudFallbackPolicy) async throws -> CloudProvidersSnapshot {
    try await request(Body(op: "setFallbackPolicy", fallbackPolicy: policy))
  }
  public func clearCooldowns(target: CloudProviderTarget? = nil) async throws -> CloudProvidersSnapshot {
    try await request(Body(op: "clearCooldowns", target: target))
  }

  public static func accountLabel(_ text: String) throws -> String {
    let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard (1...128).contains(value.utf16.count), !value.unicodeScalars.contains(where: {
      $0.value < 32 || $0.value == 127
    }) else { throw CloudProviderError.invalidLabel }
    return value
  }
  private static func optionalLabel(_ text: String?) throws -> String? {
    guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    return try accountLabel(text)
  }

  public static func credential(_ text: String, key: Bool) throws -> String {
    let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard (1...8192).contains(value.utf16.count), !key || !value.contains(where: \.isWhitespace) else {
      throw CloudProviderError.invalidCredential
    }
    return value
  }

  private struct Body: Encodable {
    let op: String
    var provider: CloudProviderID? = nil
    var accountId: UUID? = nil
    var label: String? = nil
    var flowId: UUID? = nil
    var code: String? = nil
    var apiKey: String? = nil
    var cloudflareAccountId: String? = nil
    var cloudflareGatewayId: String? = nil
    var model: String? = nil
    var thinking: CloudThinking? = nil
    var defaultSelection: CloudDefaultSelection? = nil
    var fallbackPolicy: CloudFallbackPolicy? = nil
    var target: CloudProviderTarget? = nil
    private enum CodingKeys: String, CodingKey {
      case op, provider, accountId, label, flowId, code, apiKey, cloudflareAccountId, cloudflareGatewayId, model, thinking, defaultSelection, fallbackPolicy, target
    }
    func encode(to encoder: any Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(op, forKey: .op)
      try c.encodeIfPresent(provider, forKey: .provider)
      try c.encodeIfPresent(accountId?.uuidString.lowercased(), forKey: .accountId)
      try c.encodeIfPresent(label, forKey: .label)
      try c.encodeIfPresent(flowId?.uuidString.lowercased(), forKey: .flowId)
      try c.encodeIfPresent(code, forKey: .code)
      try c.encodeIfPresent(apiKey, forKey: .apiKey)
      try c.encodeIfPresent(cloudflareAccountId, forKey: .cloudflareAccountId)
      try c.encodeIfPresent(cloudflareGatewayId, forKey: .cloudflareGatewayId)
      try c.encodeIfPresent(thinking, forKey: .thinking)
      try c.encodeIfPresent(fallbackPolicy, forKey: .fallbackPolicy)
      try c.encodeIfPresent(target, forKey: .target)
      // Clearing is explicit JSON null, not an omitted field.
      if op == "setAccountDefault" { try c.encode(model, forKey: .model) }
      if op == "setDefaultSelection" { try c.encode(defaultSelection, forKey: .defaultSelection) }
    }
  }

  private func request<Value: Decodable>(_ body: Body?) async throws -> Value {
    var request = URLRequest(url: endpoint.webURL("/api/v1/account/providers"))
    request.httpMethod = body == nil ? "GET" : "POST"
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let body {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONEncoder().encode(body)
    }
    request = try await RelayCredentials.authorize(request, with: tokens)
    try Task.checkCancellation()
    let data: Data
    let response: HTTPURLResponse
    do { (data, response) = try await loader.load(request, maximumBytes: 1_048_576) }
    catch is CancellationError { throw CancellationError() }
    catch let error as URLError where error.code == .cancelled { throw CancellationError() }
    catch { throw CloudProviderError.unreachable }
    try Task.checkCancellation()
    guard (200..<300).contains(response.statusCode) else {
      if response.statusCode == 401 { throw RelayError.signInRequired }
      // Neither upstream bodies nor transport diagnostics are safe to show: either may echo a key.
      throw CloudProviderError.refused(response.statusCode)
    }
    do { return try JSONDecoder().decode(Value.self, from: data) }
    catch { throw CloudProviderError.unexpectedResponse }
  }
}
