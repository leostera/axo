import AxoClient
import Foundation
import Observation

public enum ModelTokensError: Error, Equatable, LocalizedError, Sendable {
  case invalidName
  case limitReached
  case refused(String)
  case unavailable
  case unexpectedResponse

  public var errorDescription: String? {
    switch self {
    case .invalidName: "Enter a token name (1–128 characters)."
    case .limitReached: "You already have the maximum number of active model tokens. Revoke one first."
    case .refused(let message): message
    case .unavailable: "Model tokens are unavailable right now. Try again in a moment."
    case .unexpectedResponse: "Axo returned an unexpected model token response."
    }
  }
}

/// One scoped Axo Cloud model gateway API token, metadata only. The raw secret is never in a list.
public struct ModelToken: Decodable, Equatable, Identifiable, Sendable {
  public let id: UUID
  public let name: String
  public let prefix: String
  public let createdAt: String
  public let lastUsedAt: String?

  public init(id: UUID, name: String, prefix: String, createdAt: String, lastUsedAt: String?) {
    self.id = id
    self.name = name
    self.prefix = prefix
    self.createdAt = createdAt
    self.lastUsedAt = lastUsedAt
  }

  private enum CodingKeys: String, CodingKey { case id, name, prefix, createdAt, lastUsedAt }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let id = try c.decode(UUID.self, forKey: .id)
    let name = try c.decode(String.self, forKey: .name)
    let prefix = try c.decode(String.self, forKey: .prefix)
    let createdAt = try c.decode(String.self, forKey: .createdAt)
    let lastUsedAt = try c.decodeIfPresent(String.self, forKey: .lastUsedAt)
    guard ModelTokensClient.validName(name), ModelTokensClient.validPrefix(prefix),
      AccountWire.validTimestamp(createdAt),
      lastUsedAt.map(AccountWire.validTimestamp) ?? true
    else { throw ModelTokensError.unexpectedResponse }
    self.init(id: id, name: name, prefix: prefix, createdAt: createdAt, lastUsedAt: lastUsedAt)
  }

  public var createdDate: Date? { AccountWire.parseTimestamp(createdAt) }
  public var lastUsedDate: Date? { AccountWire.parseTimestamp(lastUsedAt) }
}

/// The one response that carries the raw token; shown once and never persisted.
public struct CreatedModelToken: Decodable, Equatable, Sendable {
  public let id: UUID
  public let name: String
  public let token: String
  public let prefix: String
  public let createdAt: String

  public init(id: UUID, name: String, token: String, prefix: String, createdAt: String) {
    self.id = id
    self.name = name
    self.token = token
    self.prefix = prefix
    self.createdAt = createdAt
  }

  private enum CodingKeys: String, CodingKey { case id, name, token, prefix, createdAt }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let id = try c.decode(UUID.self, forKey: .id)
    let name = try c.decode(String.self, forKey: .name)
    let token = try c.decode(String.self, forKey: .token)
    let prefix = try c.decode(String.self, forKey: .prefix)
    let createdAt = try c.decode(String.self, forKey: .createdAt)
    guard ModelTokensClient.validName(name), ModelTokensClient.validPrefix(prefix),
      AccountWire.validTimestamp(createdAt),
      !token.isEmpty, token.utf16.count <= 256,
      token.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) && !CharacterSet.whitespacesAndNewlines.contains($0) })
    else { throw ModelTokensError.unexpectedResponse }
    self.init(id: id, name: name, token: token, prefix: prefix, createdAt: createdAt)
  }
}

public protocol ModelTokensService: Sendable {
  func list() async throws -> [ModelToken]
  func create(name: String) async throws -> CreatedModelToken
  func revoke(id: UUID) async throws
}

/// Owner-only account API for `/api/v1/account/model-tokens` (scoped Cloud model gateway keys).
public struct ModelTokensClient: ModelTokensService, Sendable {
  private let endpoint: RelayEndpoint
  private let tokens: any SessionTokenProvider
  private let loader: any HTTPDataLoading

  public init(
    endpoint: RelayEndpoint = .production,
    tokens: any SessionTokenProvider,
    loader: any HTTPDataLoading = RelayCredentials.makeURLSession()
  ) {
    self.endpoint = endpoint
    self.tokens = tokens
    self.loader = loader
  }

  public static func validName(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed == raw, (1...128).contains(trimmed.utf16.count) else { return false }
    return !trimmed.unicodeScalars.contains { $0.value < 32 || $0.value == 127 }
  }

  public static func validPrefix(_ value: String) -> Bool {
    guard value.hasPrefix("axo_mp_") else { return false }
    let tag = value.dropFirst("axo_mp_".count)
    return tag.count == 8 && tag.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
  }

  public func list() async throws -> [ModelToken] {
    struct Answer: Decodable { let tokens: [ModelToken] }
    let answer: Answer = try await send("GET", url: endpoint.modelTokensURL())
    return answer.tokens
  }

  public func create(name: String) async throws -> CreatedModelToken {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard Self.validName(trimmed) else { throw ModelTokensError.invalidName }
    struct Body: Encodable { let name: String }
    return try await send("POST", url: endpoint.modelTokensURL(), body: Body(name: trimmed))
  }

  public func revoke(id: UUID) async throws {
    struct Answer: Decodable { let ok: Bool; let id: UUID }
    let answer: Answer = try await send("DELETE", url: endpoint.modelTokensURL(id))
    guard answer.ok, answer.id == id else { throw ModelTokensError.unexpectedResponse }
  }

  private struct Refusal: Decodable { let error: String }

  private func send<Value: Decodable>(_ method: String, url: URL, body: (some Encodable)? = Optional<Never>.none) async throws -> Value {
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.timeoutInterval = 20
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
    do {
      (data, response) = try await loader.load(request, maximumBytes: 262_144)
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as URLError where error.code == .cancelled {
      throw CancellationError()
    } catch let error as AxoClientError {
      throw error
    } catch {
      throw ModelTokensError.unavailable
    }
    try Task.checkCancellation()
    if response.statusCode == 401 { throw RelayError.signInRequired }
    guard (200..<300).contains(response.statusCode) else {
      let message = (try? JSONDecoder().decode(Refusal.self, from: data))?.error
      switch response.statusCode {
      case 400: throw ModelTokensError.invalidName
      case 403: throw ModelTokensError.refused("Only the account owner can manage model tokens.")
      case 409: throw ModelTokensError.limitReached
      case 503: throw ModelTokensError.unavailable
      default:
        if let message, !message.isEmpty { throw ModelTokensError.refused(String(message.prefix(300))) }
        throw ModelTokensError.refused("Axo answered HTTP \(response.statusCode).")
      }
    }
    do {
      return try JSONDecoder().decode(Value.self, from: data)
    } catch {
      throw ModelTokensError.unexpectedResponse
    }
  }
}

@MainActor @Observable
public final class ModelTokensModel {
  public private(set) var tokens: [ModelToken] = []
  public private(set) var loading = false
  public private(set) var loaded = false
  public private(set) var creating = false
  public private(set) var revoking: UUID?
  public private(set) var error: String?
  /// The raw token from the latest creation. Shown once, never stored beyond this screen.
  public private(set) var created: CreatedModelToken?
  public var nameDraft = ""

  private let service: any ModelTokensService

  public init(service: any ModelTokensService) {
    self.service = service
  }

  public var busy: Bool { creating || revoking != nil }

  public func refresh() async {
    guard !loading, !busy else { return }
    loading = true
    defer { loading = false }
    do {
      tokens = try await service.list()
      loaded = true
      error = nil
    } catch is CancellationError {
      return
    } catch let failure {
      error = AccountWire.describe(failure)
    }
  }

  @discardableResult
  public func create() async -> Bool {
    guard !busy else { return false }
    let name = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard ModelTokensClient.validName(name) else {
      error = ModelTokensError.invalidName.localizedDescription
      return false
    }
    creating = true
    error = nil
    defer { creating = false }
    do {
      let created = try await service.create(name: name)
      self.created = created
      nameDraft = ""
      tokens.insert(ModelToken(
        id: created.id, name: created.name, prefix: created.prefix,
        createdAt: created.createdAt, lastUsedAt: nil), at: 0)
      loaded = true
      return true
    } catch is CancellationError {
      return false
    } catch let failure {
      error = AccountWire.describe(failure)
      return false
    }
  }

  public func revoke(_ token: ModelToken) async {
    guard !busy else { return }
    revoking = token.id
    error = nil
    defer { revoking = nil }
    do {
      try await service.revoke(id: token.id)
      tokens.removeAll { $0.id == token.id }
      if created?.id == token.id { created = nil }
      loaded = true
    } catch is CancellationError {
      return
    } catch let failure {
      error = AccountWire.describe(failure)
    }
  }

  /// Clears the revealed secret from memory once the person confirms they copied it.
  public func dismissCreated() { created = nil }
}
