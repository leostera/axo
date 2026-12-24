import Foundation

/// Account-owned cloud providers, in Settings display order. Credentials never appear here.
/// Response types decode only known fields, discarding additions without retaining raw payloads.
public enum CloudProviderID: String, Codable, CaseIterable, Identifiable, Sendable {
  case anthropic, openai, xai, google, cloudflare
  public var id: String { rawValue }
}

public enum CloudThinking: String, Codable, CaseIterable, Identifiable, Sendable {
  case off, minimal, low, medium, high, xhigh
  public var id: String { rawValue }
  public var title: String { self == .xhigh ? "Extra high" : rawValue.capitalized }
}

public struct CloudDefaultModel: Codable, Equatable, Hashable, Sendable {
  public let provider: CloudProviderID
  public let model: String
  public let thinking: CloudThinking?

  /// Same trimmed, ASCII model-ID grammar as the account API.
  public init?(provider: CloudProviderID, model: String, thinking: CloudThinking? = nil) {
    let model = model.trimmingCharacters(in: .whitespacesAndNewlines)
    guard (1...256).contains(model.utf16.count), model.unicodeScalars.allSatisfy({
      $0.isASCII && (CharacterSet.alphanumerics.contains($0) || "_./:@+-".unicodeScalars.contains($0))
    }) else { return nil }
    self.provider = provider
    self.model = model
    self.thinking = thinking
  }

  private enum CodingKeys: String, CodingKey { case provider, model, thinking }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    guard let value = Self(provider: try c.decode(CloudProviderID.self, forKey: .provider),
      model: try c.decode(String.self, forKey: .model), thinking: try c.decodeIfPresent(CloudThinking.self, forKey: .thinking))
    else { throw CloudProviderError.unexpectedResponse }
    self = value
  }
}

public struct CloudProvider: Decodable, Equatable, Identifiable, Sendable {
  public enum AuthKind: String, Decodable, Sendable { case deviceCode, oauthCode, apiKey, appOAuth }
  public struct Model: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public init(id: String, label: String) { self.id = id; self.label = label }
    private enum CodingKeys: String, CodingKey { case id, label }
    public init(from decoder: any Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      id = try c.decode(String.self, forKey: .id)
      label = try c.decode(String.self, forKey: .label)
    }
  }
  public let id: CloudProviderID
  public let label: String
  public let accounts: [CloudProviderAccount]
  public let connected: Bool
  public let authKind: AuthKind?
  public let accountLabel: String?
  public let keyHint: String?
  /// Wire timestamps are milliseconds since the Unix epoch.
  public let expiresAt: Double?
  public let baseUrl: URL?
  public let updatedAt: Double?
  public let supportsDeviceLogin: Bool
  public let supportsOAuthCodeLogin: Bool
  public let supportsApiKey: Bool
  public let models: [Model]

  private enum CodingKeys: String, CodingKey {
    case id, label, connected, authKind, accountLabel, keyHint, expiresAt, baseUrl, updatedAt
    case supportsDeviceLogin, supportsOAuthCodeLogin, supportsApiKey, models, accounts
  }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let providerId = try c.decode(CloudProviderID.self, forKey: .id)
    id = providerId
    label = try c.decode(String.self, forKey: .label)
    accounts = try c.contains(.accounts) ? c.decode([CloudProviderAccount].self, forKey: .accounts) : []
    guard accounts.allSatisfy({ $0.provider == providerId }), Set(accounts.map(\.accountId)).count == accounts.count else {
      throw CloudProviderError.unexpectedResponse
    }
    connected = try c.decode(Bool.self, forKey: .connected)
    authKind = try c.decodeIfPresent(AuthKind.self, forKey: .authKind)
    accountLabel = try c.decodeIfPresent(String.self, forKey: .accountLabel)
    keyHint = try c.decodeIfPresent(String.self, forKey: .keyHint)
    expiresAt = try c.decodeIfPresent(Double.self, forKey: .expiresAt)
    updatedAt = try c.decodeIfPresent(Double.self, forKey: .updatedAt)
    if let text = try c.decodeIfPresent(String.self, forKey: .baseUrl) {
      guard let url = URL(string: text), url.scheme != nil else { throw CloudProviderError.unexpectedResponse }
      baseUrl = url
    } else { baseUrl = nil }
    supportsDeviceLogin = try c.decode(Bool.self, forKey: .supportsDeviceLogin)
    supportsOAuthCodeLogin = try c.decode(Bool.self, forKey: .supportsOAuthCodeLogin)
    supportsApiKey = try c.decode(Bool.self, forKey: .supportsApiKey)
    models = try c.decode([Model].self, forKey: .models)
  }
}

public struct CloudProvidersSnapshot: Decodable, Equatable, Sendable {
  public let providers: [CloudProvider]
  public let defaultModel: CloudDefaultModel?
  public let defaultSelection: CloudDefaultSelection?
  public let fallbackPolicy: CloudFallbackPolicy
  public let cooldowns: [CloudProviderCooldown]
  public var accounts: [CloudProviderAccount] { providers.flatMap(\.accounts) }
  public func contains(_ target: CloudProviderTarget) -> Bool {
    accounts.contains { $0.provider == target.provider && $0.accountId == target.accountId && $0.connected }
  }
  public init(providers: [CloudProvider], defaultModel: CloudDefaultModel?,
    defaultSelection: CloudDefaultSelection? = nil, fallbackPolicy: CloudFallbackPolicy = .disabled,
    cooldowns: [CloudProviderCooldown] = []
  ) {
    self.providers = providers; self.defaultModel = defaultModel
    self.defaultSelection = defaultSelection; self.fallbackPolicy = fallbackPolicy; self.cooldowns = cooldowns
  }
  private enum CodingKeys: String, CodingKey { case providers, defaultModel, defaultSelection, fallbackPolicy, cooldowns }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    guard c.contains(.defaultModel) else { throw CloudProviderError.unexpectedResponse }
    providers = try c.decode([CloudProvider].self, forKey: .providers)
    defaultModel = try c.decodeIfPresent(CloudDefaultModel.self, forKey: .defaultModel)
    defaultSelection = try c.decodeIfPresent(CloudDefaultSelection.self, forKey: .defaultSelection)
    fallbackPolicy = try c.contains(.fallbackPolicy) ? c.decode(CloudFallbackPolicy.self, forKey: .fallbackPolicy) : .disabled
    cooldowns = try c.contains(.cooldowns) ? c.decode([CloudProviderCooldown].self, forKey: .cooldowns) : []
  }
}

public struct CloudAccountDefault: Codable, Equatable, Hashable, Sendable {
  public let model: String
  public let thinking: CloudThinking?
  public init?(model: String, thinking: CloudThinking? = nil) {
    guard let parsed = CloudDefaultModel(provider: .openai, model: model, thinking: thinking) else { return nil }
    self.model = parsed.model; self.thinking = thinking
  }
  private enum CodingKeys: String, CodingKey { case model, thinking }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    guard let value = Self(model: try c.decode(String.self, forKey: .model),
      thinking: try c.decodeIfPresent(CloudThinking.self, forKey: .thinking)) else { throw CloudProviderError.unexpectedResponse }
    self = value
  }
}

public struct CloudProviderAccount: Decodable, Equatable, Identifiable, Sendable {
  public var id: UUID { accountId }
  public let accountId: UUID
  public let provider: CloudProviderID
  public let label: String
  public let connected: Bool
  public let authKind: CloudProvider.AuthKind
  public let keyHint: String?
  public let baseUrl: URL?
  public let defaultModel: CloudAccountDefault?
  public let generation: Int
  public let createdAt: Double
  public let updatedAt: Double
  public let models: [CloudProvider.Model]
  public let expiresAt: Double?

  private enum CodingKeys: String, CodingKey {
    case accountId, provider, label, connected, authKind, keyHint, baseUrl, defaultModel
    case generation, createdAt, updatedAt, models, expiresAt
  }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    accountId = try c.decode(UUID.self, forKey: .accountId)
    provider = try c.decode(CloudProviderID.self, forKey: .provider)
    label = try c.decode(String.self, forKey: .label)
    guard (try? CloudProvidersClient.accountLabel(label)) == label else { throw CloudProviderError.unexpectedResponse }
    connected = try c.decode(Bool.self, forKey: .connected)
    authKind = try c.decode(CloudProvider.AuthKind.self, forKey: .authKind)
    keyHint = try c.decodeIfPresent(String.self, forKey: .keyHint)
    if let text = try c.decodeIfPresent(String.self, forKey: .baseUrl) {
      guard let url = URL(string: text), url.scheme != nil else { throw CloudProviderError.unexpectedResponse }
      baseUrl = url
    } else { baseUrl = nil }
    guard c.contains(.defaultModel) else { throw CloudProviderError.unexpectedResponse }
    defaultModel = try c.decodeIfPresent(CloudAccountDefault.self, forKey: .defaultModel)
    generation = try c.decode(Int.self, forKey: .generation)
    createdAt = try c.decode(Double.self, forKey: .createdAt)
    updatedAt = try c.decode(Double.self, forKey: .updatedAt)
    guard generation >= 0, createdAt.isFinite, createdAt >= 0, updatedAt.isFinite, updatedAt >= 0 else {
      throw CloudProviderError.unexpectedResponse
    }
    models = try c.decode([CloudProvider.Model].self, forKey: .models)
    expiresAt = try c.decodeIfPresent(Double.self, forKey: .expiresAt)
  }

  public func target(model: String, thinking: CloudThinking? = nil) -> CloudProviderTarget? {
    CloudProviderTarget(provider: provider, accountId: accountId, model: model, thinking: thinking)
  }
  public var firstTarget: CloudProviderTarget? {
    target(model: defaultModel?.model ?? models.first?.id ?? "", thinking: defaultModel?.thinking)
  }
}

/// The account identity is mandatory, including when only one account is connected.
public struct CloudProviderTarget: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let provider: CloudProviderID
  public let accountId: UUID
  public let model: String
  public let thinking: CloudThinking?
  /// Thinking does not change the server's failure domain.
  public var id: String { "\(provider.rawValue):\(accountId.uuidString.lowercased()):\(model)" }
  public init?(provider: CloudProviderID, accountId: UUID, model: String, thinking: CloudThinking? = nil) {
    guard let value = CloudAccountDefault(model: model, thinking: thinking) else { return nil }
    self.provider = provider; self.accountId = accountId; self.model = value.model; self.thinking = thinking
  }
  public init?(key: String) {
    let parts = key.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
    guard parts.count == 3, let provider = CloudProviderID(rawValue: String(parts[0])),
      let account = UUID(uuidString: String(parts[1])) else { return nil }
    self.init(provider: provider, accountId: account, model: String(parts[2]))
  }
  private enum CodingKeys: String, CodingKey { case provider, accountId, model, thinking }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    guard let value = Self(provider: try c.decode(CloudProviderID.self, forKey: .provider),
      accountId: try c.decode(UUID.self, forKey: .accountId), model: try c.decode(String.self, forKey: .model),
      thinking: try c.decodeIfPresent(CloudThinking.self, forKey: .thinking)) else { throw CloudProviderError.unexpectedResponse }
    self = value
  }
  public func encode(to encoder: any Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(provider, forKey: .provider); try c.encode(accountId.uuidString.lowercased(), forKey: .accountId)
    try c.encode(model, forKey: .model); try c.encodeIfPresent(thinking, forKey: .thinking)
  }
}

public enum CloudDefaultSelection: Codable, Equatable, Hashable, Sendable {
  case auto
  case pinned(CloudProviderTarget)
  private enum CodingKeys: String, CodingKey { case mode }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    switch try c.decode(String.self, forKey: .mode) {
    case "auto": self = .auto
    case "pinned": self = .pinned(try CloudProviderTarget(from: decoder))
    default: throw CloudProviderError.unexpectedResponse
    }
  }
  public func encode(to encoder: any Encoder) throws {
    if case .pinned(let target) = self { try target.encode(to: encoder) }
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(self == .auto ? "auto" : "pinned", forKey: .mode)
  }
}

public struct CloudFallbackPolicy: Codable, Equatable, Sendable {
  public let enabled: Bool
  public let thinking: CloudThinking?
  public let primary: CloudProviderTarget?
  public let fallbacks: [CloudProviderTarget]
  public let cooldownMs: Int?
  public static let disabled = CloudFallbackPolicy(enabled: false, primary: nil, fallbacks: [])!
  public var targets: [CloudProviderTarget] { (primary.map { [$0] } ?? []) + fallbacks }
  public init?(enabled: Bool, thinking: CloudThinking? = nil, primary: CloudProviderTarget?,
    fallbacks: [CloudProviderTarget], cooldownMs: Int? = nil
  ) {
    let targets = (primary.map { [$0] } ?? []) + fallbacks
    guard fallbacks.count <= 64, Set(targets.map(\.id)).count == targets.count,
      cooldownMs.map({ (1000...86_400_000).contains($0) }) ?? true else { return nil }
    self.enabled = enabled; self.thinking = thinking; self.primary = primary
    self.fallbacks = fallbacks; self.cooldownMs = cooldownMs
  }
  private enum CodingKeys: String, CodingKey { case enabled, thinking, primary, fallbacks, cooldownMs }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    guard c.contains(.primary), let value = Self(enabled: try c.decode(Bool.self, forKey: .enabled),
      thinking: try c.decodeIfPresent(CloudThinking.self, forKey: .thinking),
      primary: try c.decodeIfPresent(CloudProviderTarget.self, forKey: .primary),
      fallbacks: try c.decode([CloudProviderTarget].self, forKey: .fallbacks),
      cooldownMs: try c.decodeIfPresent(Int.self, forKey: .cooldownMs)) else { throw CloudProviderError.unexpectedResponse }
    self = value
  }
  public func encode(to encoder: any Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(enabled, forKey: .enabled); try c.encodeIfPresent(thinking, forKey: .thinking)
    try c.encode(primary, forKey: .primary); try c.encode(fallbacks, forKey: .fallbacks)
    try c.encodeIfPresent(cooldownMs, forKey: .cooldownMs)
  }
}

public struct CloudProviderCooldown: Decodable, Equatable, Identifiable, Sendable {
  public var id: String { targetKey }
  public let targetKey: String
  public let reason: String
  public let statusCode: Int?
  public let failedAt: Double
  public let expiresAt: Double
  public var target: CloudProviderTarget? { CloudProviderTarget(key: targetKey) }
  private enum CodingKeys: String, CodingKey { case targetKey, reason, statusCode, failedAt, expiresAt }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    targetKey = try c.decode(String.self, forKey: .targetKey)
    reason = try c.decode(String.self, forKey: .reason)
    statusCode = try c.decodeIfPresent(Int.self, forKey: .statusCode)
    failedAt = try c.decode(Double.self, forKey: .failedAt)
    expiresAt = try c.decode(Double.self, forKey: .expiresAt)
    guard (1...512).contains(targetKey.utf16.count), (1...256).contains(reason.utf16.count),
      statusCode.map({ (100...599).contains($0) }) ?? true,
      failedAt.isFinite, failedAt >= 0, expiresAt.isFinite, expiresAt >= 0 else {
      throw CloudProviderError.unexpectedResponse
    }
  }
}

/// PKCE verifier, OAuth client secrets and provider device tokens stay on the server.
public enum CloudProviderLogin: Decodable, Equatable, Sendable {
  case deviceCode(flowId: UUID, userCode: String, verificationURL: URL, expiresAt: Double, intervalMs: Double)
  case oauthCode(flowId: UUID, authorizeURL: URL, expiresAt: Double)

  public var flowId: UUID {
    switch self { case .deviceCode(let id, _, _, _, _), .oauthCode(let id, _, _): id }
  }
  public var expiresAt: Double {
    switch self { case .deviceCode(_, _, _, let time, _), .oauthCode(_, _, let time): time }
  }
  public var url: URL {
    switch self { case .deviceCode(_, _, let url, _, _), .oauthCode(_, let url, _): url }
  }
  private enum CodingKeys: String, CodingKey {
    case kind, flowId, userCode, verificationUrl, authorizeUrl, expiresAt, intervalMs
  }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let kind = try c.decode(String.self, forKey: .kind)
    let flow = try c.decode(UUID.self, forKey: .flowId)
    let expires = try c.decode(Double.self, forKey: .expiresAt)
    let key: CodingKeys
    switch kind {
    case "deviceCode": key = .verificationUrl
    case "oauthCode": key = .authorizeUrl
    default: throw CloudProviderError.unexpectedResponse
    }
    let text = try c.decode(String.self, forKey: key)
    guard let url = URL(string: text), url.scheme?.lowercased() == "https", url.host != nil else {
      throw CloudProviderError.unexpectedResponse
    }
    if kind == "deviceCode" {
      let interval = try c.decode(Double.self, forKey: .intervalMs)
      guard interval.isFinite, interval > 0 else { throw CloudProviderError.unexpectedResponse }
      self = .deviceCode(flowId: flow, userCode: try c.decode(String.self, forKey: .userCode),
        verificationURL: url, expiresAt: expires, intervalMs: interval)
    } else { self = .oauthCode(flowId: flow, authorizeURL: url, expiresAt: expires) }
  }
}

public enum CloudProviderPoll: Decodable, Equatable, Sendable {
  case pending(intervalMs: Double)
  case connected
  private enum CodingKeys: String, CodingKey { case status, intervalMs }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    switch try c.decode(String.self, forKey: .status) {
    case "pending":
      let interval = try c.decode(Double.self, forKey: .intervalMs)
      guard interval.isFinite, interval > 0 else { throw CloudProviderError.unexpectedResponse }
      self = .pending(intervalMs: interval)
    case "connected":
      self = .connected
    default: throw CloudProviderError.unexpectedResponse
    }
  }
}

public enum CloudProviderError: Error, Equatable, LocalizedError, Sendable {
  case unexpectedResponse, unreachable, invalidCredential, invalidLabel, invalidPolicy, expired
  case refused(Int)
  public var errorDescription: String? {
    switch self {
    case .unexpectedResponse: "Axo returned an unexpected response. Try again or update the app."
    case .unreachable: "Could not reach Axo. Try again."
    case .invalidCredential: "Enter a valid key or authorization code (up to 8192 characters)."
    case .invalidLabel: "Enter an account name of 1–128 characters without control characters."
    case .invalidPolicy: "Choose unique routes and a cooldown between 1 and 86400 seconds."
    case .expired: "Sign-in expired. Sign in again to get a new code."
    case .refused(let status): "Could not update providers (\(status)). Try again."
    }
  }
}
