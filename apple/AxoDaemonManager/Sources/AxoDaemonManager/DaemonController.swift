import AxoProtocol
import AxoClient
import Foundation
import Observation
import OSLog
import ServiceManagement

@MainActor
@Observable
public final class DaemonController {
  public enum Status: Equatable {
    case starting
    case running(version: String, buildNumber: BuildNumber)
    case updating
    case requiresApproval
    case disabled
    case failed(String)
    /// An axod newer than this app's is running and was left running: see `DaemonBuildChange`.
    case newerDaemonRunning(running: UInt64, bundled: BuildNumber)
    /// The bundle was replaced after this process loaded it. Only the installed app may manage it.
    case appUpdateRequired

    public var isRunning: Bool {
      if case .running = self { true } else { false }
    }

    public var menuTitle: String {
      switch self {
      case .starting: "axod: Starting…"
      case .running: "axod: Running"
      case .updating: "axod: Updating…"
      case .requiresApproval: "axod: Needs Approval"
      case .disabled: "axod: Disabled"
      case .failed: "axod: Unavailable"
      case .newerDaemonRunning: "axod: Newer Than This Axo"
      case .appUpdateRequired: "Axo: Finish Updating"
      }
    }

    public var settingsTitle: String {
      switch self {
      case .starting: "Starting…"
      case .running(_, let buildNumber): "Running (build \(buildNumber))"
      case .updating: "Restarting for this app build…"
      case .requiresApproval: "Approval required in Login Items settings"
      case .disabled: "Not enabled"
      case .failed(let message): "Unavailable — \(message)"
      case .newerDaemonRunning(let running, let bundled):
        "Build \(running) is running, newer than this Axo’s build \(bundled). Update Axo; axod and its Sessions are left running."
      case .appUpdateRequired:
        "A different Axo is installed. Finish updating Axo before changing axod."
      }
    }
  }

  public private(set) var status: Status = .starting
  /// What axod last said of itself, as it came up.
  public private(set) var health: DaemonHealth?

  // Launchd can take longer than a health-check window to restore active PTYs and Pi bridges.
  private static let daemonStartupTimeout: Duration = .seconds(30)
  private static let healthPollInterval: Duration = .milliseconds(50)

  private let system: DaemonSystem
  private var service: any LoginItemService { system.service }
  private let logger = Logger(subsystem: "dev.leostera.axo", category: "daemon")
  @ObservationIgnored private var startTask: Task<Void, Never>?

  @ObservationIgnored private let defaults: UserDefaults

  public convenience init(defaults: UserDefaults = .standard) {
    self.init(defaults: defaults, system: .live)
  }

  init(defaults: UserDefaults, system: DaemonSystem) {
    self.defaults = defaults
    self.system = system
  }

  /// Publishes only real transitions; observers (menu bar, workbench) re-render on each publish.
  private func setStatus(_ newStatus: Status) {
    if status != newStatus { status = newStatus }
  }

  private func setRunning(_ health: DaemonHealth, buildNumber: BuildNumber) {
    if self.health != health { self.health = health }
    setStatus(.running(version: health.version ?? "Unknown", buildNumber: buildNumber))
  }

  public static var appBuildNumberLabel: String {
    BuildNumber(bundleValue: Bundle.main.infoDictionary?["CFBundleVersion"])?.description
      ?? "Unknown"
  }

  public static func socketPath() throws -> UnixSocketPath {
    let path = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/Application Support/Axo/run/axod.sock")
    return try UnixSocketPath(path.path)
  }

  private func makeSocketPath() throws -> UnixSocketPath {
    try Self.socketPath()
  }

  public func startIfNeeded() {
    logger.info("event=daemon.start_requested")
    guard startTask == nil else { return }
    startTask = Task {
      defer { startTask = nil }
      await start()
    }
  }

  public func enableDaemon() {
    guard startTask == nil else { return }
    startTask = Task {
      defer { startTask = nil }
      await registerFromExplicitUserAction()
    }
  }

  /// Re-verifies a daemon the app believed was running, e.g. after the catalog stream failed.
  /// Reconcile the returned build too: an external update may have changed axod since startup.
  /// A newer daemon is never restarted; a slow probe alone never authorizes a restart.
  public func checkHealth() {
    guard startTask == nil, status.isRunning else { return }
    startTask = Task {
      defer { startTask = nil }
      if let socketPath = try? makeSocketPath(),
        let health = try? await system.health(socketPath),
        let bundled = system.bundledDaemonBuild()
      {
        do {
          guard try canManageInstalledDaemon() else { return }
          switch DaemonBuildChange.between(running: health.buildNumber, bundled: bundled) {
          case .none: setRunning(health, buildNumber: bundled)
          case .downgrade: keepNewerDaemon(health, bundled: bundled)
          case .upgrade: await start()
          }
        } catch {
          reportFailure(error)
        }
        return
      }
      logger.warning("event=daemon.health_recheck_failed")
      await start()
    }
  }

  /// Explicit user action only: restarts the LaunchAgent, which terminates the daemon's shells.
  public func restartDaemon() {
    guard startTask == nil else { return }
    startTask = Task {
      defer { startTask = nil }
      do {
        guard try canManageInstalledDaemon() else { return }
        setStatus(.updating)
        let daemonBuildNumber = try makeDaemonBuildNumber()
        guard
          let daemon = try await restartDaemon(at: try makeSocketPath(), expectedBuild: daemonBuildNumber)
        else { return }
        setRunning(daemon, buildNumber: daemonBuildNumber)
      } catch {
        reportFailure(error)
      }
    }
  }

  public func openLoginItemsSettings() {
    SMAppService.openSystemSettingsLoginItems()
  }

  private func start() async {
    setStatus(.starting)
    do {
      guard try await mayStartBundledDaemon(), try ensureRegistered() else { return }
      try await checkBuildAndRestartIfNeeded()
    } catch {
      logger.error(
        "event=daemon.start_failed reason=\(error.localizedDescription, privacy: .private)")
      reportFailure(error)
    }
  }

  private func ensureRegistered() throws -> Bool {
    let serviceStatus = service.status
    logger.info(
      "event=daemon.service_status value=\(Self.serviceStatusName(serviceStatus), privacy: .public)"
    )
    let decision = RegistrationDecision.resolve(
      serviceStatus: serviceStatus,
      registrationIntentRecorded: defaults.bool(forKey: DaemonPreferenceKey.registrationRequested),
      definitionBundled: currentDefinition() != nil
    )
    switch decision {
    case .alreadyEnabled:
      defaults.set(true, forKey: DaemonPreferenceKey.registrationSucceeded)
      return true
    case .approvalRequired:
      setStatus(.requiresApproval)
      return false
    case .missingService:
      throw DaemonControllerError.missingServiceDefinition
    case .userDisabled:
      setStatus(.disabled)
      return false
    case .registerOnce:
      logger.info("event=daemon.registration_started")
      defaults.set(true, forKey: DaemonPreferenceKey.registrationRequested)
      do {
        try service.register()
      } catch {
        if service.status == .requiresApproval {
          setStatus(.requiresApproval)
          return false
        }
        throw error
      }
      logger.info("event=daemon.registration_returned")
      return try recordRegistrationResult()
    case .unknown:
      throw DaemonControllerError.unknownServiceStatus
    }
  }

  private func registerFromExplicitUserAction() async {
    setStatus(.starting)
    do {
      guard try await mayStartBundledDaemon() else { return }
      switch service.status {
      case .enabled:
        defaults.set(true, forKey: DaemonPreferenceKey.registrationSucceeded)
        try await checkBuildAndRestartIfNeeded()
      case .requiresApproval:
        setStatus(.requiresApproval)
      case .notFound where currentDefinition() == nil:
        throw DaemonControllerError.missingServiceDefinition
      case .notFound, .notRegistered:
        defaults.set(true, forKey: DaemonPreferenceKey.registrationRequested)
        do {
          try service.register()
        } catch {
          if service.status == .requiresApproval {
            setStatus(.requiresApproval)
            return
          }
          throw error
        }
        guard try recordRegistrationResult() else { return }
        try await checkBuildAndRestartIfNeeded()
      @unknown default:
        throw DaemonControllerError.unknownServiceStatus
      }
    } catch {
      reportFailure(error)
    }
  }

  private func recordRegistrationResult() throws -> Bool {
    switch service.status {
    case .enabled:
      defaults.set(true, forKey: DaemonPreferenceKey.registrationSucceeded)
      recordRegisteredDefinition()
      return true
    case .requiresApproval:
      setStatus(.requiresApproval)
      return false
    case .notRegistered:
      if defaults.bool(forKey: DaemonPreferenceKey.registrationSucceeded) {
        setStatus(.disabled)
        return false
      }
      throw DaemonControllerError.registrationDidNotComplete
    case .notFound:
      // register() returned without an error, and macOS can be slow to report the new job;
      // the health check that follows says whether axod really started.
      logger.warning("event=daemon.registered_status_not_found")
      defaults.set(true, forKey: DaemonPreferenceKey.registrationSucceeded)
      recordRegisteredDefinition()
      return true
    @unknown default:
      throw DaemonControllerError.unknownServiceStatus
    }
  }

  private func checkBuildAndRestartIfNeeded() async throws {
    let socketPath = try makeSocketPath()
    let daemonBuildNumber = try makeDaemonBuildNumber()

    // launchd still runs what an earlier registration gave it: another bundle, another plist, or
    // a helper signed as someone launchd no longer accepts (then axod cannot start at all, and
    // waiting for it would only time out). Register this app's definition first.
    //
    // launchd also resolves `BundleProgram` through the bundle that registered the job, not its
    // path: once an install swaps a new bundle in and the old one is deleted, the job cannot spawn
    // (`copy_bundle_path` fails, exit 78) although the definition looks unchanged.
    let definitionChanged = registeredDefinition().map { $0 != currentDefinition() } ?? false
    let launchdState = await system.launchdState()
    if launchdState.isFailingToRun || definitionChanged {
      logger.info(
        "event=daemon.reregister_needed definition_changed=\(definitionChanged, privacy: .public) launchd=\(launchdState.description, privacy: .public)"
      )
      // Another copy of Axo registered axod. If it was a newer one, its axod is still running and
      // registering this app's would downgrade it (and stop every terminal).
      if let running = await probeDaemon(at: socketPath),
        case .downgrade = DaemonBuildChange.between(running: running.buildNumber, bundled: daemonBuildNumber)
      {
        keepNewerDaemon(running, bundled: daemonBuildNumber)
        return
      }
      setStatus(.updating)
      guard
        let restartedDaemon =
          try await restartDaemon(
            at: socketPath, expectedBuild: daemonBuildNumber, forceReregister: true)
      else { return }
      setRunning(restartedDaemon, buildNumber: daemonBuildNumber)
      return
    }

    logger.info("event=daemon.health_check_started")

    // A slow daemon may be recovering many Sessions; restarting it would kill their shells.
    // Timeouts surface as `.failed` and only an explicit user action restarts the LaunchAgent.
    let daemon = try await waitForDaemon(at: socketPath, expectedBuild: nil)

    logger.info("event=daemon.health_check_succeeded build=\(daemon.buildNumber, privacy: .public)")
    switch DaemonBuildChange.between(running: daemon.buildNumber, bundled: daemonBuildNumber) {
    case .none:
      setRunning(daemon, buildNumber: daemonBuildNumber)
    case .downgrade:
      keepNewerDaemon(daemon, bundled: daemonBuildNumber)
    case .upgrade:
      setStatus(.updating)
      guard
        let restartedDaemon =
          try await restartDaemon(at: socketPath, expectedBuild: daemonBuildNumber)
      else { return }
      setRunning(restartedDaemon, buildNumber: daemonBuildNumber)
    }
  }

  /// Cached build metadata must never drive lifecycle operations on a replaced bundle. Otherwise
  /// kickstart launches the installed helper while this process keeps waiting for its old build.
  private func canManageInstalledDaemon() throws -> Bool {
    let bundled = try makeDaemonBuildNumber()
    guard let installed = system.installedDaemonBuild() else {
      throw DaemonControllerError.invalidDaemonBuild
    }
    guard installed == bundled else {
      logger.warning(
        "event=daemon.app_bundle_changed running=\(bundled.value, privacy: .public) installed=\(installed.value, privacy: .public)")
      setStatus(.appUpdateRequired)
      return false
    }
    return true
  }

  /// Check live daemon truth before registering anything, even if launchd's state is stale.
  private func mayStartBundledDaemon() async throws -> Bool {
    guard try canManageInstalledDaemon() else { return false }
    let bundled = try makeDaemonBuildNumber()
    let running = await probeDaemon(at: try makeSocketPath())
    guard try canManageInstalledDaemon() else { return false }
    if let running,
      case .downgrade = DaemonBuildChange.between(running: running.buildNumber, bundled: bundled)
    {
      keepNewerDaemon(running, bundled: bundled)
      return false
    }
    return true
  }

  private func keepNewerDaemon(_ health: DaemonHealth, bundled: BuildNumber) {
    logger.warning(
      "event=daemon.newer_running running=\(health.buildNumber, privacy: .public) bundled=\(bundled.value, privacy: .public)")
    if self.health != health { self.health = health }
    setStatus(.newerDaemonRunning(running: health.buildNumber, bundled: bundled))
  }

  private func reportFailure(_ error: Error) {
    if case DaemonControllerError.appBundleChanged = error {
      setStatus(.appUpdateRequired)
    } else {
      setStatus(.failed(error.localizedDescription))
    }
  }

  /// One health check, for whether an axod is up at all; `nil` when none answers.
  private func probeDaemon(at socketPath: UnixSocketPath) async -> DaemonHealth? {
    try? await system.health(socketPath)
  }

  private func restartDaemon(
    at socketPath: UnixSocketPath,
    expectedBuild: BuildNumber,
    forceReregister: Bool = false
  ) async throws -> DaemonHealth? {
    guard try canManageInstalledDaemon() else { return nil }
    let method =
      forceReregister
      ? .reregister
      : RestartMethod.decide(registered: registeredDefinition(), current: currentDefinition())
    logger.info("event=daemon.restart_started method=\(String(describing: method), privacy: .public)")
    if method == .kickstart {
      do {
        try await system.kickstart()
        logger.info("event=daemon.restart_kickstarted")
        let daemon = try await waitForDaemon(at: socketPath, expectedBuild: expectedBuild)
        logger.info("event=daemon.restart_succeeded")
        return daemon
      } catch let error as DaemonControllerError {
        // A kickstart that launchd refused, or whose axod never came back with this build:
        // registering again is the one remaining way to hand launchd this app's helper.
        switch error {
        case .kickstartFailed, .restartTimedOut: break
        default: throw error
        }
        logger.warning(
          "event=daemon.kickstart_failed reason=\(error.localizedDescription, privacy: .public)")
      }
    }
    guard try canManageInstalledDaemon() else { return nil }
    try await service.unregister()
    guard try canManageInstalledDaemon() else { return nil }
    do {
      try service.register()
    } catch {
      if service.status == .requiresApproval {
        logger.warning("event=daemon.restart_requires_approval")
        setStatus(.requiresApproval)
        return nil
      }
      throw error
    }
    guard try recordRegistrationResult() else { return nil }

    logger.info("event=daemon.restart_registered")
    let daemon = try await waitForDaemon(at: socketPath, expectedBuild: expectedBuild)
    logger.info("event=daemon.restart_succeeded")
    return daemon
  }

  // MARK: - Restarting in place

  private func currentDefinition() -> LaunchAgentDefinition? {
    system.bundledDefinition()
  }

  private func registeredDefinition() -> LaunchAgentDefinition? {
    defaults.data(forKey: DaemonPreferenceKey.registeredDefinition)
      .flatMap { try? JSONDecoder().decode(LaunchAgentDefinition.self, from: $0) }
  }

  private func recordRegisteredDefinition() {
    guard let definition = currentDefinition(),
      let data = try? JSONEncoder().encode(definition)
    else {
      defaults.removeObject(forKey: DaemonPreferenceKey.registeredDefinition)
      return
    }
    defaults.set(data, forKey: DaemonPreferenceKey.registeredDefinition)
  }

  private func makeDaemonBuildNumber() throws -> BuildNumber {
    guard let buildNumber = system.bundledDaemonBuild() else {
      throw DaemonControllerError.invalidDaemonBuild
    }
    return buildNumber
  }

  private func waitForDaemon(
    at socketPath: UnixSocketPath,
    expectedBuild: BuildNumber?
  ) async throws -> DaemonHealth {
    let clock = ContinuousClock()
    let deadline = clock.now.advanced(by: Self.daemonStartupTimeout)
    while clock.now < deadline {
      guard try canManageInstalledDaemon() else { throw DaemonControllerError.appBundleChanged }
      do {
        let health = try await system.health(socketPath)
        guard try canManageInstalledDaemon() else { throw DaemonControllerError.appBundleChanged }
        if let expectedBuild, health.buildNumber != expectedBuild.value {
          try await Task.sleep(for: Self.healthPollInterval)
          continue
        }
        return health
      } catch let error as AxoClientError {
        switch error {
        case .connectionFailed, .connectionClosed, .requestTimedOut:
          break
        case .invalidSocketPath, .invalidResponse, .serverRejected, .untrustedPeer:
          throw error
        }
      }
      try await Task.sleep(for: Self.healthPollInterval)
    }

    if let expectedBuild {
      throw DaemonControllerError.restartTimedOut(expectedBuild)
    }
    throw DaemonControllerError.startupTimedOut
  }

  private static func serviceStatusName(_ status: SMAppService.Status) -> String {
    switch status {
    case .enabled: "enabled"
    case .requiresApproval: "requires-approval"
    case .notFound: "not-found"
    case .notRegistered: "not-registered"
    @unknown default: "unknown"
    }
  }
}

enum DaemonControllerError: Error, LocalizedError {
  case appBundleChanged
  case invalidDaemonBuild
  case missingServiceDefinition
  case registrationDidNotComplete
  case restartTimedOut(BuildNumber)
  case startupTimedOut
  case unknownServiceStatus
  case kickstartFailed(String)

  var errorDescription: String? {
    switch self {
    case .appBundleChanged:
      "A different Axo is installed; finish updating Axo before changing axod"
    case .invalidDaemonBuild:
      "the app bundle has no valid numeric axod build number"
    case .missingServiceDefinition:
      "the bundled axod LaunchAgent definition is missing"
    case .registrationDidNotComplete:
      "axod did not register; check Login Items settings"
    case .restartTimedOut(let buildNumber):
      "axod did not restart with build \(buildNumber)"
    case .startupTimedOut:
      "axod did not become ready; it may still be recovering Sessions"
    case .unknownServiceStatus:
      "macOS returned an unknown axod service status"
    case .kickstartFailed(let reason):
      "launchd could not restart axod in place: \(reason)"
    }
  }
}
