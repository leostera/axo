import AxoDaemonManager
import Foundation

/// Process-level launch configuration. The shipped app uses `ProductionLaunch`; the separate
/// `AxoMacTestHost` entry target (Sources/AxoMacTestHost) supplies fixture launch modes.
@MainActor
struct AxoAppEnvironment {
  var sessions: SessionsModel
  /// Whether Axod is reachable; read under observation tracking, so it must read observable state.
  var daemonIsRunning: @MainActor () -> Bool
  /// Re-verifies the daemon when the catalog stream keeps failing.
  var daemonUnreachable: @MainActor () -> Void = {}
  /// Whether to register/connect the installed LaunchAgent helper.
  var startsDaemon = true
  /// Whether launching opens the Sessions window automatically.
  var opensSessionsWindow = true

  /// Launch argument for unattended starts (login, a launchd restart): Axod and the menu bar
  /// item come up, the Sessions window stays closed until asked for, unless the Axo the person
  /// opened handed over to this one (`AppLaunchHandover`).
  static let backgroundLaunchArgument = "--background"

  static func production(daemon: DaemonController) -> AxoAppEnvironment {
    var environment = AxoAppEnvironment(
      sessions: SessionsModel(),
      daemonIsRunning: { daemon.status.isRunning },
      daemonUnreachable: { daemon.checkHealth() })
    environment.opensSessionsWindow =
      !ProcessInfo.processInfo.arguments.contains(backgroundLaunchArgument)
      || AppLaunchHandover.showTerminalRequested
    return environment
  }
}

/// Chooses the environment an `AxoApp` launches with. Each executable picks one at its entry
/// point, so test-only modes never exist in the shipped binary.
protocol AxoLaunchMode {
  @MainActor static func environment(daemon: DaemonController) -> AxoAppEnvironment
}

enum ProductionLaunch: AxoLaunchMode {
  static func environment(daemon: DaemonController) -> AxoAppEnvironment {
    .production(daemon: daemon)
  }
}

/// The shipped app's entry point, called from the `AxoMacMain` target.
public enum AxoAppEntryPoint {
  @MainActor public static func main(mascot: (any MascotAnimation)? = nil) {
    AxoMascot.installedAnimation = mascot
    // May exit: an Axo the person opens hands over to launchd's Axo.
    AppLaunchHandover.run()
    AxoApp<ProductionLaunch>.main()
  }
}
