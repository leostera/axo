import Foundation

/// Account-level `mcpfs` as the Worker sends it (RFD0104, `packages/axo-api/src/mcpfs.ts`).
///
/// A state this build does not know is kept as `.unknown` rather than failing the whole status.
/// Workers roll out ahead of the app; the page can still show what it understands.
public enum McpfsConnectionState: Equatable, Sendable, Hashable {
  case disconnected
  case ready
  case needsSignIn
  case error
  case unknown

  public init(wire: String) {
    switch wire {
    case "disconnected": self = .disconnected
    case "ready": self = .ready
    case "needsSignIn": self = .needsSignIn
    case "error": self = .error
    default: self = .unknown
    }
  }
}

extension McpfsConnectionState: Decodable {
  public init(from decoder: any Decoder) throws {
    self.init(wire: try decoder.singleValueContainer().decode(String.self))
  }
}

/// One upstream server inside the account's `mcpfs` instance. No secrets and no tool schemas.
public struct McpfsServerSummary: Equatable, Sendable, Hashable, Identifiable {
  public enum State: Equatable, Sendable, Hashable {
    case ready
    case needsSignIn
    case error
    case unknown

    public init(wire: String) {
      switch wire {
      case "ready": self = .ready
      case "needsSignIn": self = .needsSignIn
      case "error": self = .error
      default: self = .unknown
      }
    }
  }

  public let name: String
  public let url: String?
  public let state: State
  public let toolCount: Int
  public let description: String?
  public let authUrl: String?
  public let lastError: String?
  public let nativeInAxoCloud: Bool

  public var id: String { name }

  public init(
    name: String, url: String? = nil, state: State, toolCount: Int, description: String? = nil,
    authUrl: String? = nil, lastError: String? = nil, nativeInAxoCloud: Bool = false
  ) {
    self.name = name
    self.url = url
    self.state = state
    self.toolCount = toolCount
    self.description = description
    self.authUrl = authUrl
    self.lastError = lastError
    self.nativeInAxoCloud = nativeInAxoCloud
  }
}

extension McpfsServerSummary.State: Decodable {
  public init(from decoder: any Decoder) throws {
    self.init(wire: try decoder.singleValueContainer().decode(String.self))
  }
}

extension McpfsServerSummary: Decodable {
  private enum Keys: String, CodingKey {
    case name, url, state, toolCount, description, authUrl, lastError, nativeInAxoCloud
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: Keys.self)
    name = try c.decode(String.self, forKey: .name)
    url = try c.decodeIfPresent(String.self, forKey: .url)
    state = try c.decode(State.self, forKey: .state)
    toolCount = try c.decode(Int.self, forKey: .toolCount)
    description = try c.decodeIfPresent(String.self, forKey: .description)
    authUrl = try c.decodeIfPresent(String.self, forKey: .authUrl)
    lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
    nativeInAxoCloud = try c.decodeIfPresent(Bool.self, forKey: .nativeInAxoCloud) ?? false
  }
}

/// `GET /api/v1/account/mcpfs` and the status nested in connect, reconnect, sync, and disconnect.
public struct McpfsStatus: Equatable, Sendable, Hashable {
  public let connected: Bool
  public let endpointUrl: String?
  public let dashboardUrl: String?
  public let state: McpfsConnectionState
  public let servers: [McpfsServerSummary]
  public let toolCount: Int
  public let syncedAt: String?
  public let lastError: String?

  public init(
    connected: Bool, endpointUrl: String?, dashboardUrl: String?, state: McpfsConnectionState,
    servers: [McpfsServerSummary], toolCount: Int, syncedAt: String?, lastError: String?
  ) {
    self.connected = connected
    self.endpointUrl = endpointUrl
    self.dashboardUrl = dashboardUrl
    self.state = state
    self.servers = servers
    self.toolCount = toolCount
    self.syncedAt = syncedAt
    self.lastError = lastError
  }

  /// Servers that are not Axo's own Fleet tools mounted inside `mcpfs`.
  public var externalServerCount: Int { servers.filter { !$0.nativeInAxoCloud }.count }
}

extension McpfsStatus: Decodable {
  private enum Keys: String, CodingKey {
    case connected, endpointUrl, dashboardUrl, state, servers, toolCount, syncedAt, lastError
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: Keys.self)
    connected = try c.decode(Bool.self, forKey: .connected)
    endpointUrl = try c.decodeIfPresent(String.self, forKey: .endpointUrl)
    dashboardUrl = try c.decodeIfPresent(String.self, forKey: .dashboardUrl)
    state = try c.decode(McpfsConnectionState.self, forKey: .state)
    servers = try c.decode([McpfsServerSummary].self, forKey: .servers)
    toolCount = try c.decode(Int.self, forKey: .toolCount)
    syncedAt = try c.decodeIfPresent(String.self, forKey: .syncedAt)
    lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
  }
}

/// `POST /api/v1/account/mcpfs/connect`. `signInUrl` is set when the browser must finish OAuth.
public struct McpfsConnectResult: Equatable, Sendable, Decodable {
  public let status: McpfsStatus
  public let signInUrl: String?

  public init(status: McpfsStatus, signInUrl: String?) {
    self.status = status
    self.signInUrl = signInUrl
  }
}

/// `POST /api/v1/account/mcpfs/reconnect`. The browser sign-in link is required.
public struct McpfsReconnectResult: Equatable, Sendable, Decodable {
  public let status: McpfsStatus
  public let signInUrl: String

  public init(status: McpfsStatus, signInUrl: String) {
    self.status = status
    self.signInUrl = signInUrl
  }
}

/// What the browser may open for `mcpfs`, and what an OAuth return means.
///
/// Matches the web client: only Axo's own origin (or this endpoint's origin) and the dedicated
/// `/api/v1/account/mcpfs/oauth/start` path. Anything else stays unopened.
public enum McpfsOAuth {
  public static let startPath = "/api/v1/account/mcpfs/oauth/start"
  public static let settingsPath = "/app/settings/integrations"
  public static let productionOrigin = URL(string: "https://axo.leostera.dev")!

  public enum Return: Equatable, Sendable {
    case connected
    case error(String)
  }

  /// A sign-in link the cloud handed back, or nil when it is not this account's `mcpfs` OAuth start.
  public static func startURL(_ link: String, endpointOrigin: URL) -> URL? {
    guard let url = URL(string: link, relativeTo: endpointOrigin)?.absoluteURL,
      let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
      components.user == nil, components.password == nil,
      let host = components.host, !host.isEmpty,
      components.path == startPath,
      allowed(components, endpointOrigin: endpointOrigin)
    else { return nil }
    return url
  }

  public static func settingsURL(endpointOrigin: URL) -> URL {
    var components = URLComponents(url: endpointOrigin, resolvingAgainstBaseURL: false)!
    components.path = settingsPath
    return components.url!
  }

  /// `?mcpfs=connected` or `?error=...` on the settings return, as the web banner reads it.
  public static func notice(from url: URL) -> Return? {
    guard let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
    if items.first(where: { $0.name == "mcpfs" })?.value == "connected" { return .connected }
    guard let error = items.first(where: { $0.name == "error" })?.value, !error.isEmpty else { return nil }
    return .error(String(error.prefix(300)))
  }

  /// An https URL with a host and no embedded credentials. Status text is not a navigation grant.
  public static func httpsURL(_ raw: String) -> URL? {
    guard let components = URLComponents(string: raw),
      components.scheme?.lowercased() == "https",
      components.user == nil, components.password == nil,
      let host = components.host, !host.isEmpty,
      let url = components.url
    else { return nil }
    return url
  }

  private static func allowed(_ components: URLComponents, endpointOrigin: URL) -> Bool {
    let scheme = components.scheme?.lowercased()
    let host = components.host
    let endpoint = URLComponents(url: endpointOrigin, resolvingAgainstBaseURL: false)
    let sameEndpoint = scheme == endpoint?.scheme?.lowercased() && host == endpoint?.host && components.port == endpoint?.port
    let production = URLComponents(url: productionOrigin, resolvingAgainstBaseURL: false)
    let productionMatch = scheme == "https" && host == production?.host && components.port == production?.port
    if sameEndpoint || productionMatch { return scheme == "https" || isLoopback(host) }
    return false
  }

  private static func isLoopback(_ host: String?) -> Bool {
    host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
  }
}
