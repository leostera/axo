import AppKit
import AxoClient
import AxoDaemonManager
import AxoProtocol
import Foundation
import Observation

/// A Session command that failed for an app-level reason (no daemon, unsupported Axod, or an
/// unexpected result), worded for the user.
struct SessionCommandError: LocalizedError, Equatable {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { message }
}

/// Health of the catalog event stream, shown so a lost daemon never looks like a live one.
enum CatalogConnection: Equatable {
  case connecting
  case live
  /// The stream failed and is retrying; `reason` is the latest failure, worded for the user.
  case reconnecting(reason: String)
}

/// The companion's view of this Mac's Sessions. Axod owns every Session, process and terminal;
/// people work in their own terminal (`axo`, `axo attach`), so the app keeps no selection,
/// focus, layout or surface state. `TerminalCatalogSync` streams changes in through `apply(_:)`.
///
/// Observed properties are assigned only when their value changes: Observation notifies on every
/// write, even an equal one.
@MainActor
@Observable
final class SessionsModel {
  /// Open Sessions on this Mac, most recently active first.
  private(set) var sessions: [TerminalSession] = []
  private(set) var catalogConnection = CatalogConnection.connecting
  private(set) var errorMessage: String?
  private(set) var availableCodingAgents: [CodingAgent] = []
  private(set) var defaultCodingAgent: CodingAgent

  /// What agents and Axo's tools ask the person on this Mac (RFD0029).
  @ObservationIgnored let elicitations: ElicitationsModel

  /// The daemon client, for collaborators such as `TerminalCatalogSync`.
  var catalogClient: AxodClient? { client }
  /// The same daemon connection, for Settings (nil for in-memory test clients).
  var settingsClient: AxodSettingsClient? { client as? AxodSettingsClient }

  private let client: AxodClient?
  private let clientError: String?
  private let capabilities: AxodCapabilities?
  private let defaults: UserDefaults
  @ObservationIgnored private var catalog = SessionCatalog() {
    didSet { assign(\.sessions, SessionsModel.recentFirst(catalog.sessions)) }
  }

  /// The production model: talks to the installed Axod socket.
  convenience init() {
    do {
      self.init(client: AxodConnection(socketPath: try DaemonController.socketPath()), clientError: nil)
    } catch {
      self.init(client: nil, clientError: error.localizedDescription)
    }
  }

  init(client: AxodClient?, clientError: String? = nil, defaults: UserDefaults = .standard) {
    self.client = client
    self.clientError = clientError
    self.defaults = defaults
    capabilities = client.map(AxodCapabilities.init(client:))
    elicitations = ElicitationsModel(client: client as? AxodElicitationClient)
    defaultCodingAgent =
      defaults.string(forKey: "defaultCodingAgent").flatMap(CodingAgent.init(rawValue:)) ?? .pi
    elicitations.sessionName = { [weak self] in
      self?.catalog.session(for: $0)?.displayName ?? "a Session"
    }
    elicitations.showSession = { [weak self] in self?.openInTerminal($0) }
  }

  func session(for sessionID: SessionID) -> TerminalSession? { catalog.session(for: sessionID) }

  // MARK: - Synchronization

  /// Renegotiates (Axod may have been upgraded or restarted) and re-reads the catalog. Called by
  /// `TerminalCatalogSync` whenever it (re)subscribes; failures go back to it for retry.
  func resynchronize() async throws {
    Task { await refreshAvailableCodingAgents() }
    guard let client, let capabilities else { throw missingClient }
    capabilities.forget()
    try await capabilities.negotiate()
    catalog = SessionCatalog(try await client.listSessionSnapshot().sessions)
    assign(\.errorMessage, nil)
  }

  func setCatalogConnection(_ connection: CatalogConnection) {
    assign(\.catalogConnection, connection)
  }

  /// Applies one catalog event. Returns `false` when the stream lagged and the caller must
  /// resubscribe and resynchronize.
  @discardableResult
  func apply(_ event: TerminalSessionEvent) async -> Bool {
    switch event {
    case .sessionSnapshot(let session):
      catalog = catalog.upserting(session)
    case .sessionRemoved(let sessionID):
      if catalog.session(for: sessionID) != nil { catalog = catalog.removing([sessionID]) }
    case .subscriptionLagged:
      return false
    case .sessionFocus, .peerSessionsChanged, .shellActivity, .terminalOutput, .relayStatus,
      .elicitationRequested, .elicitationResolved, .daemonReady, .unknown:
      // Focus belongs to the terminal that asked for it (`axo.terminal.follow`), not to this app.
      break
    }
    return true
  }

  // MARK: - Commands

  func refreshAvailableCodingAgents() async {
    guard let client else { return }
    assign(\.availableCodingAgents, (try? await client.availableCodingAgents()) ?? [])
  }

  func selectDefaultAgent(_ agent: CodingAgent) {
    guard availableCodingAgents.contains(agent) else { return }
    defaultCodingAgent = agent
    defaults.set(agent.rawValue, forKey: "defaultCodingAgent")
  }

  /// Starts `axo` in the person's terminal, in their home folder, as every new Session from the
  /// app does. `name` goes to the CLI as one argument, never through a shell.
  func startSession(named name: String?) {
    report(
      TerminalLauncher.run(
        Self.newSessionArguments(named: name),
        in: FileManager.default.homeDirectoryForCurrentUser))
  }

  /// The creation reply may arrive before the catalog event. Both upsert by ID.
  func createChat() async throws -> SessionID {
    guard let client else { throw missingClient }
    let session = try await client.createSession(agent: defaultCodingAgent, like: nil)
    if catalog.session(for: session.id) == nil { catalog = catalog.upserting(session) }
    return session.id
  }

  static func newSessionArguments(named name: String?) -> [String] {
    ["axo"] + (name.map { ["--name=\($0)"] } ?? [])
  }

  /// Attaches the person's terminal to an open Session, without a question on this Mac
  /// (RFD0100).
  /// A terminal already attached to it comes forward instead (`TerminalFocus`).
  func openInTerminal(_ sessionID: SessionID) {
    guard let session = catalog.session(for: sessionID) else { return }
    SpotlightSessions.shared.recordOpened(session)
    Task {
      if TerminalFocus.bringForward(await attachedTerminals(sessionID)) {
        report(nil)
        return
      }
      report(
        TerminalLauncher.run(
          ["axo", "attach", sessionID.rawValue], in: URL(fileURLWithPath: session.folder)))
    }
  }

  /// The processes axod says are attached to the Session; none when it cannot say (an older
  /// axod, a lost connection), so a terminal opens as before.
  private func attachedTerminals(_ sessionID: SessionID) async -> [pid_t] {
    guard let client, let capabilities,
      (try? await capabilities.supports(.terminalClients)) == true
    else { return [] }
    return (try? await client.attachedTerminalProcesses(of: sessionID)) ?? []
  }

  private func report(_ error: Error?) {
    assign(\.errorMessage, error?.localizedDescription)
  }

  private var missingClient: SessionCommandError {
    SessionCommandError(clientError ?? "Axo can’t locate axod’s socket.")
  }

  private func assign<Value: Equatable>(
    _ keyPath: ReferenceWritableKeyPath<SessionsModel, Value>, _ value: Value
  ) {
    if self[keyPath: keyPath] != value { self[keyPath: keyPath] = value }
  }

  /// Latest activity first; a Session that never spoke sorts by when it was created.
  static func recentFirst(_ sessions: [TerminalSession]) -> [TerminalSession] {
    sessions.sorted {
      let left = $0.lastMessageAt ?? $0.createdAt ?? 0
      let right = $1.lastMessageAt ?? $1.createdAt ?? 0
      return left != right ? left > right : $0.id.rawValue < $1.id.rawValue
    }
  }
}
