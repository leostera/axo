import Foundation

/// App-lifetime coordination: the daemon connection, the Session catalog and Remote Access.
/// Created once per process, so opening or closing windows never starts duplicate loops.
@MainActor
final class AxoCompanion {
  let sessions: SessionsModel
  let remoteAccess: RemoteAccessModel
  private let bubbles: BubbleWindows
  private let catalogSync: TerminalCatalogSync?
  private var observations: [ObservationLoop] = []

  func installAssistantShortcut() { AssistantShortcut.shared.install(bubbles) }
  func askAxo() { bubbles.askAxo() }

  init(
    sessions: SessionsModel,
    daemonIsRunning: @escaping @MainActor () -> Bool,
    daemonUnreachable: @escaping @MainActor () -> Void = {}
  ) {
    self.sessions = sessions
    let bubbles = BubbleWindows(sessions: sessions)
    self.bubbles = bubbles
    FloatingAxos.shared.openLauncher = { [weak bubbles] point in bubbles?.show(at: point) }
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
