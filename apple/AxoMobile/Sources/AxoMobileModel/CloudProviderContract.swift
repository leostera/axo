import Foundation

/// Account-owned cloud providers, in Settings display order. Credentials never appear here.
/// Response types decode only known fields, discarding additions without retaining raw payloads.
public enum CloudProviderID: String, Codable, CaseIterable, Identifiable, Sendable {
  case anthropic, openai, xai, google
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
    case supportsDeviceLogin, supportsOAuthCodeLogin, supportsApiKey, models
  }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(CloudProviderID.self, forKey: .id)
    label = try c.decode(String.self, forKey: .label)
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
  public init(providers: [CloudProvider], defaultModel: CloudDefaultModel?) {
    self.providers = providers; self.defaultModel = defaultModel
  }
  private enum CodingKeys: String, CodingKey { case providers, defaultModel }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    guard c.contains(.defaultModel) else { throw CloudProviderError.unexpectedResponse }
    providers = try c.decode([CloudProvider].self, forKey: .providers)
    defaultModel = try c.decodeIfPresent(CloudDefaultModel.self, forKey: .defaultModel)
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
  case unexpectedResponse, unreachable, invalidCredential, expired
  case refused(Int)
  public var errorDescription: String? {
    switch self {
    case .unexpectedResponse: "Axo returned an unexpected response. Try again or update the app."
    case .unreachable: "Could not reach Axo. Try again."
    case .invalidCredential: "Enter a valid key or authorization code (up to 8192 characters)."
    case .expired: "Sign-in expired. Sign in again to get a new code."
    case .refused(let status): "Could not update providers (\(status)). Try again."
    }
  }
}
