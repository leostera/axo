import AxoProtocol
import AxoClient
import Foundation

/// The daemon operations the session catalog depends on. Production uses `AxodConnection`;
/// tests inject in-memory fakes, so catalog/selection/layout logic is
/// testable without sockets or processes.
@MainActor
protocol AxodClient: AnyObject {
  func negotiate() async throws -> ProtocolNegotiation
  /// Includes whether Axod has finished starting (`ready`).
  func health() async throws -> DaemonHealth
  func availableCodingAgents() async throws -> [CodingAgent]
  func listSessionSnapshot() async throws -> TerminalSessionListSnapshot

  /// The catalog's events as axod pushes them, until the stream ends.
  func openCatalogEvents() async throws -> any CatalogEvents

  func createSession() async throws -> TerminalSession
  func createSession(inFolder folder: String, agent: CodingAgent) async throws -> TerminalSession
  func createSession(like sessionID: SessionID) async throws -> TerminalSession
  /// Running `agent`, beside `sessionID` or at home (RFD0072).
  func createSession(agent: CodingAgent, like sessionID: SessionID?) async throws -> TerminalSession
  func planSessionFork(_ sessionID: SessionID, to destinationHostID: UUID) async throws -> SessionForkPlan
  func forkSession(_ sessionID: SessionID, to destinationHostID: UUID, requestID: UUID, folder: String?, agent: CodingAgent?) async throws -> RemoteSession
  func closeSession(_ sessionID: SessionID) async throws -> ClosedTerminalSession
  func reopenClosedSession() async throws -> TerminalSession
  func renameSession(_ sessionID: SessionID, to name: String) async throws -> TerminalSession
  /// Terminal processes on this Mac attached to the Session, oldest first (Axo.app only).
  func attachedTerminalProcesses(of sessionID: SessionID) async throws -> [pid_t]

  func createShell(inSession sessionID: SessionID) async throws -> TerminalShell
  func closeShell(_ shellID: ShellID, inSession sessionID: SessionID) async throws -> ClosedTerminalShell
  func shellBusy(_ shellID: ShellID, inSession sessionID: SessionID) async throws -> TerminalShellBusy
  func setLayout(_ layout: SessionLayout, forSession sessionID: SessionID) async throws
  func setViewport(_ viewport: ClientViewport) async throws

  func restartPi(shellID: ShellID, inSession sessionID: SessionID, automatically: Bool) async throws
    -> TerminalSession

  /// Other Macs' Sessions (RFD0024).
  func listPeerSessions() async throws -> PeerSessionList
  func openPeerSession(_ sessionID: SessionID, on hostID: String) async throws -> PeerSession
  func closePeerSession(_ sessionID: SessionID, on hostID: String) async throws
}

/// The daemon operations Settings depends on, separate from the catalog so settings views never
/// talk to the socket directly and stay testable with fakes.
@MainActor
protocol AxodSettingsClient: AnyObject {
  func configValue(for key: AxoConfigKey) async throws -> AxoConfigValue
  func setConfigValue(_ value: String, for key: AxoConfigKey) async throws -> AxoConfigValue
  func remoteAccessStatus() async throws -> RemoteAccessStatus
  func requestRemoteAccessConnection() async throws
  func linkHost(using code: HostPairingCode) async throws -> HostPairingResult
}

/// Production's client: one persistent connection to the local Axod (see `AxoClient`). The
/// remaining methods already match.
extension AxodConnection: AxodClient, AxodSettingsClient {
  func openCatalogEvents() async throws -> any CatalogEvents {
    try await openEventStream(to: nil, includeTerminalOutput: false)
  }
}

/// A stream of catalog events: batches in order, `nil` once it ended.
protocol CatalogEvents: AnyObject, Sendable {
  func next() async -> [TerminalSessionEvent]?
  func close() async
}

extension AxodEventStream: CatalogEvents {}
