import Foundation

/// App-lifetime coordination: the daemon connection, the Session catalog, Remote Access,
/// and the unified Ask Axo window + global voice shortcut.
/// Created once per process, so opening or closing windows never starts duplicate loops.
@MainActor
final class AxoCompanion {
  let sessions: SessionsModel
  let remoteAccess: RemoteAccessModel
  let askAxoController: AskAxoController
  private let catalogSync: TerminalCatalogSync?
  private var observations: [ObservationLoop] = []

  func installAssistantShortcut() { AssistantShortcut.shared.install(askAxoController) }
  func askAxo() { askAxoController.show() }

  init(
    sessions: SessionsModel,
    daemonIsRunning: @escaping @MainActor () -> Bool,
    daemonUnreachable: @escaping @MainActor () -> Void = {},
    askAxoController: AskAxoController? = nil
  ) {
    self.sessions = sessions
    self.askAxoController = askAxoController ?? AskAxoController()
    let remoteAccess = RemoteAccessModel(client: sessions.settingsClient)
    self.remoteAccess = remoteAccess
    catalogSync = sessions.catalogClient.map {
      TerminalCatalogSync(
        sessions: sessions, remoteAccess: remoteAccess, client: $0,
        onUnreachable: daemonUnreachable)
    }
    QuickOpen.shared.install(sessions: sessions)
    SpotlightSessions.sessions = sessions
    observations = [
      ObservationLoop.observe({ sessions.sessions }) { SpotlightSessions.shared.update($0) },
      ObservationLoop.observe(daemonIsRunning) { [weak self] connected in
        guard let self else { return }
        if connected {
          self.catalogSync?.start()
        } else {
          self.catalogSync?.stop()
          self.remoteAccess.reset()
        }
      }
    ]
  }
}
