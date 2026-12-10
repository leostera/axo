import AppKit
import AxoDaemonManager
import AxoProtocol
import SwiftUI

/// A menu bar companion: approvals, setup, settings, pairing and updates. Sessions live in axod
/// and render in the person's own terminal (`axo`, `axo attach`); Axo draws no terminal.
struct AxoApp<Launch: AxoLaunchMode>: App {
  @State private var daemon: DaemonController
  @State private var sessions: SessionsModel
  @NSApplicationDelegateAdaptor(AxoURLSchemeDelegate.self) private var urlSchemeDelegate
  @State private var sleepPrevention: SleepPreventionController
  @State private var mascot: AxoMascot
  @State private var pairingLink = PairingLinkRouter.shared
  @State private var settingsSection = SettingsSection.general
  @AppStorage(AxoPreferenceKey.appearanceTheme) private var appearanceTheme: AppearanceTheme = .system
  private let environment: AxoAppEnvironment
  private let companion: AxoCompanion

  init() {
    let daemon = DaemonController()
    let environment = Launch.environment(daemon: daemon)
    _daemon = State(initialValue: daemon)
    _sessions = State(initialValue: environment.sessions)
    _sleepPrevention = State(initialValue: SleepPreventionController())
    let mascot = AxoMascot()
    _mascot = State(initialValue: mascot)
    self.environment = environment
    companion = AxoCompanion(
      sessions: environment.sessions,
      daemonIsRunning: environment.daemonIsRunning,
      daemonUnreachable: environment.daemonUnreachable)
    let startsDaemon = environment.startsDaemon
    if startsDaemon {
      let questions = environment.sessions.elicitations
      questions.pendingChanged = { ElicitationNotifications.shared.update($0) }
      ElicitationNotifications.shared.expired = { [weak questions] ids in questions?.expire(ids) }
      ElicitationNotifications.shared.openInbox = { [weak questions] in
        guard let questions else { return }
        QuestionsPanel.shared.show(questions)
      }
    }
    LaunchBoot.hold {
      mascot.start(animatesDockIcon: true)
      if startsDaemon {
        daemon.startIfNeeded()
        AppSetupModel.shared.start(daemon: daemon, foregroundLaunch: environment.opensSessionsWindow)
      }
    }
    LaunchBoot.run()
  }

  var body: some Scene {
    MenuBarExtra {
      AxoMenu(
        daemon: daemon, sessions: sessions, elicitations: sessions.elicitations,
        settingsSection: $settingsSection)
    } label: {
      AxoMenuBarLabel(
        mascot: mascot,
        elicitations: sessions.elicitations,
        pairingLink: pairingLink,
        settingsSection: $settingsSection,
        opensSessionsWindow: environment.opensSessionsWindow)
    }
    .menuBarExtraStyle(.menu)

    Window("Sessions", id: SessionsWindowRequests.windowID) {
      SessionsWindow(sessions: sessions, elicitations: sessions.elicitations)
        .preferredColorScheme(appearanceTheme.colorScheme)
    }
    .defaultSize(width: 420, height: 480)
    .commands { AxoApplicationCommands(settingsSection: $settingsSection) }

    Window("Settings", id: "settings") {
      SettingsView(
        daemon: daemon,
        sessions: sessions,
        sleepPrevention: sleepPrevention,
        settingsClient: sessions.settingsClient,
        remoteAccess: companion.remoteAccess,
        selection: $settingsSection,
        appearanceTheme: $appearanceTheme,
        pairingLink: pairingLink
      )
      .preferredColorScheme(appearanceTheme.colorScheme)
    }
    .windowResizability(.contentMinSize)
    .defaultSize(width: 1020, height: 960)
    .defaultPosition(.center)
  }
}

private struct AxoMenuBarLabel: View {
  @Environment(\.openWindow) private var openWindow
  var mascot: AxoMascot
  var elicitations: ElicitationsModel
  var pairingLink: PairingLinkRouter
  @Binding var settingsSection: SettingsSection
  let opensSessionsWindow: Bool
  @State private var didOpenWindow = false
  private let reopenRequests = SessionsWindowRequests.shared

  var body: some View {
    Label {
      Text("Axo")
    } icon: {
      if FloatingAxos.shared.menuBarIconHidden {
        // Stretched out of shape: the rubber Axo is drawn over the menu bar instead.
        Image(nsImage: Self.blank)
      } else if let image = mascot.menuBarImage {
        // A question waits: Axo takes a color until it is answered.
        Image(nsImage: elicitations.questions.isEmpty ? image : AxoMascot.tinted(image, AxoMascot.askingColor))
      } else {
        Image(systemName: "command")
      }
    }
      .task {
        FloatingAxos.shared.mark = { [mascot] in mascot.menuBarImage }
        if !didOpenWindow {
          didOpenWindow = true
          if opensSessionsWindow { openWindow(id: SessionsWindowRequests.windowID) }
        }
        if pairingLink.pendingCode != nil {
          openPairingSettings()
        }
      }
      .onChange(of: pairingLink.routeRevision) {
        openPairingSettings()
      }
      .onChange(of: reopenRequests.revision) {
        openWindow(id: SessionsWindowRequests.windowID)
        NSApp.activate(ignoringOtherApps: true)
      }
  }

  /// Nothing, the icon's size: the item keeps its place while the icon is hidden.
  private static let blank: NSImage = {
    let image = NSImage(size: AxoMascot.menuBarSize)
    image.isTemplate = true
    return image
  }()

  private func openPairingSettings() {
    settingsSection = .remoteAccess
    openWindow(id: "settings")
  }
}

private struct AxoMenu: View {
  @Environment(\.openWindow) private var openWindow
  var daemon: DaemonController
  var sessions: SessionsModel
  var elicitations: ElicitationsModel
  @Binding var settingsSection: SettingsSection

  var body: some View {
    if !elicitations.questions.isEmpty {
      let count = elicitations.questions.count
      Button {
        // After the menu closes, so the panel takes the keyboard.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
          MainActor.assumeIsolated { QuestionsPanel.shared.show(elicitations) }
        }
      } label: {
        Label("Requests (\(count))…", systemImage: "bell.badge.fill")
      }
      Divider()
    }

    Group {
      if case .running = daemon.status {
        Label {
          Text(daemon.status.menuTitle)
        } icon: {
          Circle()
            .fill(Color.green)
            .frame(width: 7, height: 7)
            .accessibilityHidden(true)
        }
      } else {
        Text(daemon.status.menuTitle)
      }
    }
    .disabled(true)
    .onAppear { AppUpgradeModel.shared.refresh() }

    AppUpgradeMenuItem(upgrades: AppUpgradeModel.shared)

    Divider()

    Button("Find Session…  ⌥Space") { QuickOpen.shared.show() }
    Button("Sessions…") {
      openWindow(id: SessionsWindowRequests.windowID)
      NSApp.activate(ignoringOtherApps: true)
    }
    if !sessions.sessions.isEmpty {
      Menu("Open in Ghostty") {
        ForEach(sessions.sessions.prefix(10)) { session in
          Button("\(session.emoji ?? "•") \(session.displayName) — \(session.folderName)") {
            sessions.openInTerminal(session.id)
          }
        }
      }
    }

    // Drag the menu bar icon to pull an Axo out; this, or dropping one back on the icon, puts
    // them away.
    if !FloatingAxos.shared.axos.isEmpty {
      Button(FloatingAxos.shared.axos.count == 1 ? "Put Axo Away" : "Put Axos Away") { FloatingAxos.shared.putAllAway() }
    }

    Button("Settings…") {
      settingsSection = .general
      openWindow(id: "settings")
    }
    .keyboardShortcut(",")

    Divider()

    Button("Quit Axo") {
      // For good: launchd does not bring it back until the next login. The daemon
      // intentionally outlives the menu-bar app.
      AppQuit.quitForGood()
    }
    .keyboardShortcut("q")
  }

}

/// A stable action label; the download window shows the captured release version.
private struct AppUpgradeMenuItem: View {
  var upgrades: AppUpgradeModel

  var body: some View {
    switch upgrades.phase {
    case .downloading:
      Text("Downloading Axo…").disabled(true)
    case .restarting:
      Text("Restarting Axo…").disabled(true)
    case .checking:
      Text("Checking for Updates…").disabled(true)
    case .idle:
      Button("Check for Updates…") { upgrades.checkForUpdates() }
    }
  }
}

private struct AxoApplicationCommands: Commands {
  @Binding var settingsSection: SettingsSection
  @Environment(\.openWindow) private var openWindow

  var body: some Commands {
    CommandGroup(replacing: .appInfo) {
      Button("About Axo") {
        showSettings(section: .about)
      }
      AppUpgradeMenuItem(upgrades: AppUpgradeModel.shared)
    }

    CommandGroup(replacing: .appSettings) {
      Button("Settings…") {
        showSettings(section: .general)
      }
      .keyboardShortcut(",")
    }

    CommandGroup(after: .appSettings) {
      Button("Setup & Permissions…") { AppSetupModel.shared.show() }
      if CLICommandInstallation.shared.status != .installed {
        Button("Install “axo” Command…") {
          showSettings(section: .general)
          Task { await CLICommandInstallation.shared.install() }
        }
        .disabled(CLICommandInstallation.shared.isInstalling)
      }
    }

    // ⌘Q leaves Axo in the menu bar; only Quit Axo quits it, and then it stays quit.
    CommandGroup(replacing: .appTermination) {
      Button("Close Axo Windows") { AppQuit.closeWindows() }
        .keyboardShortcut("q")
      Button("Quit Axo") { AppQuit.quitForGood() }
    }
  }

  private func showSettings(section: SettingsSection) {
    settingsSection = section
    openWindow(id: "settings")
  }
}
