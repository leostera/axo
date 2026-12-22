import AxoProtocol
import Foundation

/// What Axo said when it refused an `mcpfs` request: its own words, for the person.
public struct McpfsRefusal: Error, Equatable, LocalizedError {
  public let status: Int
  public let message: String

  public init(status: Int, message: String) {
    self.status = status
    self.message = message
  }

  public var errorDescription: String? { message }
}

/// Settings › Integrations over HTTPS (RFD0104), signed in with the phone's session token.
///
/// One account-level `mcpfs` connection. A browser sign-in runs at Axo's dedicated OAuth start,
/// which comes back to `/app/settings/integrations`. This client never opens a URL itself.
public struct McpfsClient: Sendable {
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

  public func status() async throws -> McpfsStatus {
    try await send("GET", path: "")
  }

  public func connect(url: String) async throws -> McpfsConnectResult {
    try await send("POST", path: "/connect", body: ConnectBody(url: url))
  }

  public func reconnect() async throws -> McpfsReconnectResult {
    try await send("POST", path: "/reconnect")
  }

  public func sync() async throws -> McpfsStatus {
    try await send("POST", path: "/sync")
  }

  public func disconnect() async throws -> McpfsStatus {
    try await send("POST", path: "/disconnect")
  }

  /// The dedicated OAuth start, or nil when the cloud returned something else.
  public func oauthStart(link: String) -> URL? {
    McpfsOAuth.startURL(link, endpointOrigin: endpoint.origin)
  }

  public func webSettingsURL() -> URL {
    McpfsOAuth.settingsURL(endpointOrigin: endpoint.origin)
  }

  private struct ConnectBody: Encodable { let url: String }
  private struct Empty: Encodable {}
  private struct Refusal: Decodable { let error: String }

  private func send<Value: Decodable>(
    _ method: String, path: String, body: (some Encodable)? = Optional<Empty>.none
  ) async throws -> Value {
    try decode(Value.self, try await sendData(method, path: path, body: body))
  }

  private func sendData(_ method: String, path: String, body: (some Encodable)?) async throws -> Data {
    var request = URLRequest(url: endpoint.mcpfsURL(path))
    request.httpMethod = method
    request.timeoutInterval = 130
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let body {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONEncoder().encode(body)
    } else if method == "POST" {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = Data("{}".utf8)
    }
    request = try await RelayCredentials.authorize(request, with: tokens)
    let (data, response): (Data, HTTPURLResponse)
    do {
      (data, response) = try await loader.load(request)
    } catch let error as AxoClientError {
      throw error
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as URLError where error.code == .cancelled {
      throw CancellationError()
    } catch {
      throw RelayError.unreachable(error.localizedDescription)
    }
    switch response.statusCode {
    case 200..<300: return data
    case 401: throw RelayError.signInRequired
    case let status:
      if let refusal = try? JSONDecoder().decode(Refusal.self, from: data), !refusal.error.isEmpty {
        throw McpfsRefusal(status: status, message: String(refusal.error.prefix(300)))
      }
      throw RelayError.httpStatus(status)
    }
  }

  private func decode<Value: Decodable>(_ type: Value.Type, _ data: Data) throws -> Value {
    do {
      return try JSONDecoder().decode(type, from: data)
    } catch {
      throw AxoClientError.invalidResponse("could not read Axo's answer: \(error)")
    }
  }
}
