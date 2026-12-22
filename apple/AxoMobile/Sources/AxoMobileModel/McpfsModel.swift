import AxoClient
import AxoProtocol
import Foundation
import Observation

/// Settings › Integrations' API, as the phone needs it (`McpfsClient`; a stand-in in tests).
public protocol McpfsService: Sendable {
  func status() async throws -> McpfsStatus
  func connect(url: String) async throws -> McpfsConnectResult
  func reconnect() async throws -> McpfsReconnectResult
  func sync() async throws -> McpfsStatus
  func disconnect() async throws -> McpfsStatus
  func oauthStart(link: String) -> URL?
  func webSettingsURL() -> URL
}

extension McpfsClient: McpfsService {}

/// The account's one `mcpfs` connection, as Settings › Integrations shows it (RFD0104).
///
/// The phone talks to `/api/v1/account/mcpfs/*` with its session token. Browser OAuth is a handoff:
/// this model names the URL, and the view opens it. Nothing here stores a credential.
@MainActor
@Observable
public final class McpfsModel {
  public enum Phase: Equatable, Sendable {
    case idle, loading, loaded
    case failed(String)
  }

  public enum Activity: Equatable, Sendable {
    case load, connect, reconnect, sync, disconnect
  }

  public struct Notice: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case done, problem }
    public let kind: Kind
    public let text: String
    public init(kind: Kind, text: String) {
      self.kind = kind
      self.text = text
    }
  }

  /// A browser sign-in the view should open. Only a validated `mcpfs` OAuth start.
  public enum Handoff: Equatable, Sendable {
    case browser(URL)
  }

  public private(set) var phase: Phase = .idle
  public private(set) var status: McpfsStatus?
  public private(set) var busy: Activity?
  public private(set) var notice: Notice?
  /// The last validated sign-in link, so Safari can open the same URL the sheet used.
  public private(set) var signInURL: URL?
  public var endpointDraft = ""
  public var editingEndpoint = false

  private let service: any McpfsService

  public init(service: any McpfsService) {
    self.service = service
  }

  public var webSettingsURL: URL { service.webSettingsURL() }

  public func dismissNotice() { notice = nil }

  public static func connectionLabel(_ state: McpfsConnectionState) -> String {
    switch state {
    case .ready: "Connected"
    case .needsSignIn: "Needs sign-in"
    case .error: "Error"
    case .disconnected: "Not connected"
    case .unknown: "Unknown"
    }
  }

  public static func serverLabel(_ state: McpfsServerSummary.State) -> String {
    switch state {
    case .ready: "Ready"
    case .needsSignIn: "Needs sign-in in mcpfs"
    case .error: "Error"
    case .unknown: "Unknown"
    }
  }

  /// `checkmark.circle` when the connection is usable, `exclamationmark.triangle` when it needs a person.
  public static func connectionIcon(_ state: McpfsConnectionState) -> String {
    state == .ready ? "checkmark.circle" : "exclamationmark.triangle"
  }

  public static func serverIcon(_ state: McpfsServerSummary.State) -> String {
    state == .ready ? "checkmark.circle" : "exclamationmark.triangle"
  }

  /// Reads status again. The first read shows as loading; a later one keeps what is on screen.
  public func refresh() async {
    guard busy == nil else { return }
    if status == nil { phase = .loading }
    busy = .load
    defer { if busy == .load { busy = nil } }
    do {
      adopt(try await service.status(), fillDraft: true)
      phase = .loaded
    } catch is CancellationError {
      if status == nil { phase = .idle }
    } catch {
      let text = Self.describe(error)
      if status == nil { phase = .failed(text) } else { notice = Notice(kind: .problem, text: text) }
    }
  }

  /// Saves the endpoint and connects. Returns a browser handoff when OAuth still has to finish.
  @discardableResult
  public func connect() async -> Handoff? {
    let candidate = endpointDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !candidate.isEmpty, busy == nil else { return nil }
    busy = .connect
    notice = nil
    defer { busy = nil }
    do {
      let result = try await service.connect(url: candidate)
      adopt(result.status, fillDraft: false)
      endpointDraft = result.status.endpointUrl ?? candidate
      editingEndpoint = false
      phase = .loaded
      return handoff(result.signInUrl, otherwise: "Connected to mcpfs.")
    } catch is CancellationError {
      return nil
    } catch {
      notice = Notice(kind: .problem, text: Self.describe(error))
      return nil
    }
  }

  /// Starts sign-in again for the saved endpoint. The browser link is part of the contract.
  @discardableResult
  public func reconnect() async -> Handoff? {
    guard busy == nil else { return nil }
    busy = .reconnect
    notice = nil
    defer { busy = nil }
    do {
      let result = try await service.reconnect()
      adopt(result.status, fillDraft: false)
      phase = .loaded
      return handoff(result.signInUrl, otherwise: nil)
    } catch is CancellationError {
      return nil
    } catch {
      notice = Notice(kind: .problem, text: Self.describe(error))
      return nil
    }
  }

  public func sync() async {
    guard busy == nil else { return }
    busy = .sync
    notice = nil
    defer { busy = nil }
    do {
      let next = try await service.sync()
      adopt(next, fillDraft: false)
      phase = .loaded
      if next.state == .ready {
        let servers = next.servers.count == 1 ? "server" : "servers"
        let tools = next.toolCount == 1 ? "tool" : "tools"
        notice = Notice(kind: .done, text: "Synced \(next.servers.count) \(servers) (\(next.toolCount) \(tools)).")
      } else if let lastError = next.lastError, !lastError.isEmpty {
        notice = Notice(kind: .problem, text: String(lastError.prefix(300)))
      }
    } catch is CancellationError {
      return
    } catch {
      notice = Notice(kind: .problem, text: Self.describe(error))
    }
  }

  public func disconnect() async {
    guard busy == nil, status?.endpointUrl != nil else { return }
    busy = .disconnect
    notice = nil
    defer { busy = nil }
    do {
      adopt(try await service.disconnect(), fillDraft: false)
      endpointDraft = ""
      editingEndpoint = false
      signInURL = nil
      phase = .loaded
      notice = Notice(kind: .done, text: "Disconnected from mcpfs.")
    } catch is CancellationError {
      return
    } catch {
      notice = Notice(kind: .problem, text: Self.describe(error))
    }
  }

  /// Applies `?mcpfs=connected` or `?error=` from the browser, then reads status again.
  public func applyReturn(_ url: URL) async {
    switch McpfsOAuth.notice(from: url) {
    case .connected:
      notice = Notice(kind: .done, text: "Connected to mcpfs.")
    case .error(let text):
      notice = Notice(kind: .problem, text: text)
    case nil:
      break
    }
    await refresh()
  }

  private func adopt(_ next: McpfsStatus, fillDraft: Bool) {
    status = next
    if fillDraft, endpointDraft.isEmpty, let endpoint = next.endpointUrl {
      endpointDraft = endpoint
    }
  }

  private func handoff(_ link: String?, otherwise message: String?) -> Handoff? {
    guard let link else {
      signInURL = nil
      if let message { notice = Notice(kind: .done, text: message) }
      return nil
    }
    guard let url = service.oauthStart(link: link) else {
      signInURL = nil
      notice = Notice(kind: .problem, text: "Received an unexpected sign-in redirect URL.")
      return nil
    }
    signInURL = url
    return .browser(url)
  }

  private static func describe(_ error: any Error) -> String {
    let text: String
    if let refusal = error as? McpfsRefusal {
      text = refusal.message
    } else if let localized = error as? LocalizedError, let description = localized.errorDescription {
      text = description
    } else {
      text = "Integrations are unavailable."
    }
    return String(text.prefix(300))
  }
}

/// The RFD name for this model. The type the phone uses is `McpfsModel`.
public typealias IntegrationsModel = McpfsModel
