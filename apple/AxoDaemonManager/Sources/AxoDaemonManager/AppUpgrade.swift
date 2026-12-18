import CryptoKit
import Darwin
import Foundation
import Security

/// The exact bytes served for one artifact: its SHA-256 and size (RFD0075).
public struct ArchiveIntegrity: Decodable, Equatable, Sendable {
  /// 64 lowercase hex digits.
  public let sha256: String
  public let size: Int64

  public init(sha256: String, size: Int64) throws {
    guard sha256.count == 64, sha256.allSatisfy({ $0.isHexDigit && !$0.isUppercase }), size > 0 else {
      throw AppUpgradeError.download("invalid artifact integrity in latest.json")
    }
    self.sha256 = sha256
    self.size = size
  }

  private enum CodingKeys: String, CodingKey { case sha256, size }
  public init(from decoder: Decoder) throws {
    let value = try decoder.container(keyedBy: CodingKeys.self)
    try self.init(sha256: value.decode(String.self, forKey: .sha256), size: value.decode(Int64.self, forKey: .size))
  }
}

/// The archive a release names for this Mac, and the bytes it must be.
public struct PublishedArchive: Equatable, Sendable {
  public let url: URL
  public let integrity: ArchiveIntegrity
}

/// One captured latest.json snapshot. Artifact names bind version, commit and target.
public struct PublishedBuild: Decodable, Equatable, Sendable {
  public let build: Int
  public let axodBuild: Int
  public let commit: String
  public let version: String
  public let artifacts: [String: String]
  /// One entry per artifact, or none in a pointer published before RFD0075, whose archives this
  /// updater never downloads.
  public let integrity: [String: ArchiveIntegrity]

  public init(
    build: Int, axodBuild: Int, commit: String, version: String, artifacts: [String: String],
    integrity: [String: ArchiveIntegrity] = [:]
  ) throws {
    func matches(_ value: String, _ pattern: String) -> Bool {
      value.range(of: pattern, options: .regularExpression) == value.startIndex..<value.endIndex
    }
    guard build > 0, axodBuild > 0,
      matches(version, #"^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$"#),
      matches(commit, "^[a-f0-9]{40}$"), !artifacts.isEmpty, artifacts.count <= 32
    else { throw AppUpgradeError.download("invalid latest.json release identity") }
    let prefix = "axo-\(version)-\(commit.prefix(12))-"
    for (target, file) in artifacts {
      guard matches(target, "^[a-z0-9_]+(-[a-z0-9]+){2,4}$"),
        file == "\(prefix)\(target).zip" || (!target.hasSuffix("apple-darwin") && file == "\(prefix)\(target).tar.gz")
      else { throw AppUpgradeError.download("artifact does not match its release/target") }
    }
    guard integrity.isEmpty || Set(integrity.keys) == Set(artifacts.keys) else {
      throw AppUpgradeError.download("latest.json integrity does not match its artifacts")
    }
    self.integrity = integrity
    self.build = build
    self.axodBuild = axodBuild
    self.commit = commit
    self.version = version
    self.artifacts = artifacts
  }
  private enum CodingKeys: String, CodingKey { case build, axodBuild, commit, version, artifacts, integrity }
  public init(from decoder: Decoder) throws {
    let value = try decoder.container(keyedBy: CodingKeys.self)
    try self.init(build: value.decode(Int.self, forKey: .build),
      axodBuild: value.decode(Int.self, forKey: .axodBuild),
      commit: value.decode(String.self, forKey: .commit),
      version: value.decode(String.self, forKey: .version),
      artifacts: value.decode([String: String].self, forKey: .artifacts),
      integrity: value.decodeIfPresent([String: ArchiveIntegrity].self, forKey: .integrity) ?? [:])
  }
  public static var targetTriplet: String {
    #if arch(arm64)
    "aarch64-apple-darwin"
    #elseif arch(x86_64)
    "x86_64-apple-darwin"
    #else
    #error("Unsupported Mac update architecture")
    #endif
  }
  public static func manifestURL(origin: URL) -> URL {
    origin.appendingPathComponent("cdn/latest.json")
  }
  /// This Mac's archive: its own target's, or the universal one. Throws when there is none, or
  /// when the release does not say what its bytes must be.
  public func archive(origin: URL, target: String = Self.targetTriplet) throws -> PublishedArchive {
    let selected = artifacts[target] != nil ? target : "universal-apple-darwin"
    guard let file = artifacts[selected] else {
      throw AppUpgradeError.download("this release has no artifact for \(target)")
    }
    guard let integrity = integrity[selected] else {
      throw AppUpgradeError.download("this release does not give \(file)'s SHA-256")
    }
    return PublishedArchive(url: origin.appendingPathComponent("cdn").appendingPathComponent(file), integrity: integrity)
  }
}

/// A newer Axo this one can become, from the menu's "Upgrade to Axo v0.3".
public enum AppUpgrade: Equatable, Sendable {
  /// Already on disk over the running bundle (a `bazel build` at dist/Axo.app): just restart.
  case installed(build: Int, axodBuild: Int?, version: String? = nil)
  /// Published at axo.leostera.dev: download, check, swap in over this bundle, restart.
  case published(PublishedBuild)

  public var build: Int {
    switch self {
    case .installed(let build, _, _): build
    case .published(let published): published.build
    }
  }

  /// The semantic version: the installed bundle's, or what the published manifest says.
  public var version: String? {
    switch self {
    case .installed(_, _, let version): version
    case .published(let published): published.version
    }
  }

  /// How the menu names it: "Axo v0.3", or "Build 270" when its version is unknown.
  public var title: String {
    version.map { "Axo v\($0)" } ?? "Build \(build)"
  }

  public var axodBuild: Int? {
    switch self {
    case .installed(_, let axodBuild, _): axodBuild
    case .published(let published): published.axodBuild
    }
  }

  /// A newer build over this bundle wins: it is what launchd would start next anyway. A published
  /// one is offered only when it is newer than both, and only to an Axo signed by a team, the
  /// one a download must be signed by too.
  public static func choose(
    running: Int, installed: Int?, installedAxod: Int?, installedVersion: String? = nil,
    published: PublishedBuild?, canVerifyDownloads: Bool
  ) -> AppUpgrade? {
    if let installed, installed > running {
      return .installed(build: installed, axodBuild: installedAxod, version: installedVersion)
    }
    if canVerifyDownloads, let published, published.build > max(running, installed ?? running) {
      return .published(published)
    }
    return nil
  }
}

public enum AppUpgradeError: Error, LocalizedError, Equatable {
  case unsigned
  case download(String)
  case badArchive(String)
  case signature(String)
  case notNewer(found: Int?, running: Int)
  case install(String)

  public var errorDescription: String? {
    switch self {
    case .unsigned:
      "This Axo is not signed by a team, so it cannot check a download is Axo's."
    case .download(let reason): "The download failed: \(reason)"
    case .badArchive(let reason): "The download is not an Axo.app: \(reason)"
    case .signature(let reason): "The download is not signed as Axo: \(reason)"
    case .notNewer(let found, let running):
      "The download is build \(found.map(String.init) ?? "unknown"), not newer than build \(running)."
    case .install(let reason): "Axo could not be put in place: \(reason)"
    }
  }
}

/// Downloads the published Axo.app, checks it is this app signed by this app's team, and swaps it
/// in over the running bundle, keeping the previous one beside it as .Axo.app.previous, as
/// `install_app` does for dist/Axo.app. The caller restarts into it.
public enum AppUpgradeInstaller {
  public static let canonicalBundleName = "Axo.app"
  public static let previousBundleName = ".Axo.app.previous"
  static let stagingBundlePrefix = ".Axo.app.staging-"

  /// Whether `name` is one of the updater's own backup or staging bundle names.
  public static func isTransientBundleName(_ name: String) -> Bool {
    name.caseInsensitiveCompare(previousBundleName) == .orderedSame
      || name.lowercased().hasPrefix(stagingBundlePrefix.lowercased())
  }

  /// The canonical installation destination for a running Axo bundle.
  /// When Axo was launched from a stale `.Axo.app.previous` or `.Axo.app.staging-*` backup,
  /// updates and relaunches target the sibling `Axo.app` instead of mutating the hidden backup.
  public static func installationBundleURL(for runningBundle: URL) -> URL {
    let standardized = runningBundle.standardizedFileURL
    guard isTransientBundleName(standardized.lastPathComponent) else { return standardized }
    return standardized.deletingLastPathComponent()
      .appendingPathComponent(canonicalBundleName)
      .standardizedFileURL
  }

  /// The team the running Axo is signed by; `nil` when it is ad hoc.
  public static func runningTeam() -> String? {
    var code: SecCode?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else {
      return nil
    }
    var information: CFDictionary?
    guard
      SecCodeCopySigningInformation(
        staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess,
      let information = information as? [String: Any]
    else { return nil }
    return information[kSecCodeInfoTeamIdentifier as String] as? String
  }

  public static func fetchPublished(origin: URL, session: URLSession = .shared) async throws
    -> PublishedBuild
  {
    var request = URLRequest(url: PublishedBuild.manifestURL(origin: origin))
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.timeoutInterval = 15
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
      throw AppUpgradeError.download(
        "\(request.url?.absoluteString ?? "manifest") answered \((response as? HTTPURLResponse)?.statusCode ?? 0)")
    }
    guard data.count <= 65536 else { throw AppUpgradeError.download("latest.json exceeds 64 KiB") }
    let published = try JSONDecoder().decode(PublishedBuild.self, from: data)
    _ = try published.archive(origin: origin) // Do not offer an unsupported or unchecked archive.
    return published
  }

  /// Puts the published build at `bundle` and returns its build number. Throws, leaving `bundle`
  /// as it was, unless the download is this app (`bundleIdentifier`), signed by `team` and newer
  /// than `running`. The authorization callback runs on the main actor immediately before
  /// atomic replacement. Cancellation after replacement cannot retract the installed build.
  public static func install(
    origin: URL, published: PublishedBuild, over bundle: URL, bundleIdentifier: String, team: String, running: Int,
    session: URLSession = .shared,
    authorizeInstallation: @escaping @MainActor @Sendable () throws -> Void = {}
  ) async throws -> Int {
    let selected = try published.archive(origin: origin)
    let work = try FileManager.default.url(
      for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: bundle, create: true)
    defer { try? FileManager.default.removeItem(at: work) }

    let archive = work.appendingPathComponent("Axo.app.zip")
    try await downloadArchive(
      selected.url, to: archive, maximumBytes: min(selected.integrity.size, maximumArchiveBytes),
      configuration: session.configuration)
    // Nothing reads the archive until it is exactly the bytes the release names.
    try checkIntegrity(of: archive, is: selected.integrity)

    let unpacked = work.appendingPathComponent("unpacked")
    try run("/usr/bin/ditto", ["-x", "-k", archive.path, unpacked.path]) {
      AppUpgradeError.badArchive("it does not unzip")
    }
    let app = unpacked.appendingPathComponent("Axo.app")
    guard FileManager.default.fileExists(atPath: app.appendingPathComponent("Contents/Info.plist").path)
    else { throw AppUpgradeError.badArchive("it has no Axo.app in it") }
    // Nothing downloaded this way is quarantined, but a copy that is would be translocated and
    // could not register its LaunchAgents.
    _ = try? run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", app.path]) { .install("") }
    // Ensure unpacked folders are user-writable so future atomic swaps and cleanup cannot fail
    // on read-only archive modes.
    _ = try? run("/bin/chmod", ["-R", "u+w", app.path]) { .install("") }

    try Task.checkCancellation()
    try verify(app, bundleIdentifier: bundleIdentifier, team: team)
    let found = bundleBuild(of: app)
    guard let found, found > running else {
      throw AppUpgradeError.notNewer(found: found, running: running)
    }
    try verifyReleaseMetadata(app, published: published)
    try Task.checkCancellation()
    let staged = try stage(app, beside: bundle)
    do {
      try await commitStaged(staged, over: bundle, authorizeInstallation: authorizeInstallation)
    } catch {
      removeBundle(at: staged)
      throw error
    }
    preservePrevious(staged, beside: bundle)
    registerWithLaunchServices(bundle)
    return found
  }

  /// The largest archive an update downloads, whatever size a release names: several times a
  /// release's (about 100 MB), and far short of filling a disk.
  static let maximumArchiveBytes: Int64 = 1 << 30

  static func downloadArchive(
    _ url: URL, to archive: URL, maximumBytes: Int64 = maximumArchiveBytes,
    configuration: URLSessionConfiguration
  ) async throws {
    do {
      try await CappedDownload.fetch(url, to: archive, maximumBytes: maximumBytes, configuration: configuration)
    } catch CappedDownload.Failure.status(let status) {
      throw AppUpgradeError.download("the server answered \(status)")
    } catch CappedDownload.Failure.tooLarge(let limit) {
      throw AppUpgradeError.download("the archive is larger than \(limit / (1 << 20)) MiB")
    } catch CappedDownload.Failure.transport(let reason) {
      throw AppUpgradeError.download(reason)
    }
  }

  static func checkIntegrity(of archive: URL, is expected: ArchiveIntegrity) throws {
    let size = (try? FileManager.default.attributesOfItem(atPath: archive.path)[.size] as? Int64) ?? -1
    guard size == expected.size else {
      throw AppUpgradeError.badArchive("it is \(size) bytes, not the \(expected.size) the release names")
    }
    guard let file = FileHandle(forReadingAtPath: archive.path) else {
      throw AppUpgradeError.badArchive("it cannot be read")
    }
    defer { try? file.close() }
    var hasher = SHA256()
    while let chunk = try file.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
    let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    guard digest == expected.sha256 else {
      throw AppUpgradeError.badArchive("its SHA-256 is not the release's")
    }
  }

  static func verifyReleaseMetadata(_ app: URL, published: PublishedBuild) throws {
    guard bundleBuild(of: app) == published.build, bundleVersion(of: app) == published.version,
      bundleBuild(of: app, key: "AXODBuildNumber") == published.axodBuild,
      let embedded = bundleInfo(of: app)?["AXOGitCommit"] as? String,
      embedded.count >= 7, published.commit.hasPrefix(embedded)
    else { throw AppUpgradeError.badArchive("bundle metadata does not match the selected release") }
  }

  /// The whole bundle, nested code (axod, frameworks) included, is intact and signed as
  /// `bundleIdentifier` by `team` under an Apple-issued certificate.
  static func verify(_ app: URL, bundleIdentifier: String, team: String) throws {
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code else {
      throw AppUpgradeError.signature("it has no signature")
    }
    var requirement: SecRequirement?
    let text =
      "anchor apple generic and identifier \"\(bundleIdentifier)\" and certificate leaf[subject.OU] = \"\(team)\""
    guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess,
      let requirement
    else { throw AppUpgradeError.signature("Axo could not state what to check") }
    let flags = SecCSFlags(
      rawValue: kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate)
    var failure: Unmanaged<CFError>?
    let status = SecStaticCodeCheckValidityWithErrors(code, flags, requirement, &failure)
    guard status == errSecSuccess else {
      let reason = failure.map { CFErrorCopyDescription($0.takeRetainedValue()) as String }
      throw AppUpgradeError.signature(reason ?? "status \(status)")
    }
  }

  /// Copies `app` beside `bundle` and swaps the two atomically, so a running Axo or Finder never
  /// sees a half-copied bundle; the previous one ends up at .Axo.app.previous.
  static func swapIn(_ app: URL, over bundle: URL) throws {
    let staged = try stage(app, beside: bundle)
    do { try replaceStaged(staged, over: bundle) }
    catch { removeBundle(at: staged); throw error }
    preservePrevious(staged, beside: bundle)
  }

  static func stage(_ app: URL, beside bundle: URL) throws -> URL {
    let staged = bundle.deletingLastPathComponent()
      .appendingPathComponent("\(stagingBundlePrefix)\(UUID().uuidString)")
    do {
      try run("/usr/bin/ditto", [app.path, staged.path]) {
        AppUpgradeError.install("could not copy it beside \(bundle.path)")
      }
    } catch {
      removeBundle(at: staged)
      throw error
    }
    return staged
  }

  /// The consent check and replacement share one main-actor turn; Settings cannot interleave.
  @MainActor
  static func commitStaged(_ staged: URL, over bundle: URL,
    authorizeInstallation: @MainActor () throws -> Void) throws {
    try Task.checkCancellation()
    try authorizeInstallation()
    try replaceStaged(staged, over: bundle)
  }

  private static func replaceStaged(_ staged: URL, over bundle: URL) throws {
    if renameatx_np(AT_FDCWD, staged.path, AT_FDCWD, bundle.path, UInt32(RENAME_SWAP)) == 0 {
      return
    }
    let swapErrno = errno
    if swapErrno == ENOENT,
      FileManager.default.fileExists(atPath: staged.path),
      !FileManager.default.fileExists(atPath: bundle.path)
    {
      if renameatx_np(AT_FDCWD, staged.path, AT_FDCWD, bundle.path, UInt32(RENAME_EXCL)) == 0 {
        return
      }
      let placeErrno = errno
      removeBundle(at: staged)
      throw AppUpgradeError.install("could not put it in place: \(String(cString: strerror(placeErrno)))")
    }
    removeBundle(at: staged)
    throw AppUpgradeError.install("could not swap it in: \(String(cString: strerror(swapErrno)))")
  }

  /// Post-commit housekeeping runs off the main actor. If rotation fails, retain the old bundle
  /// in its unique staging directory rather than deleting the last recoverable copy.
  static func preservePrevious(_ staged: URL, beside bundle: URL) {
    let resolvedBundle = bundle.standardizedFileURL
    let previous = resolvedBundle.deletingLastPathComponent()
      .appendingPathComponent(previousBundleName)
      .standardizedFileURL
    // Never delete or overwrite the installation target itself when a caller installs directly
    // over `.Axo.app.previous` (case-insensitive on APFS).
    guard previous.path.caseInsensitiveCompare(resolvedBundle.path) != .orderedSame else {
      removeBundle(at: staged)
      return
    }
    guard FileManager.default.fileExists(atPath: staged.path) else { return }
    removeBundle(at: previous)
    try? FileManager.default.moveItem(at: staged, to: previous)
  }

  /// Removes stale `.Axo.app.previous` backups (and old orphaned `.Axo.app.staging-*` directories)
  /// beside a live canonical `bundle` once no running Axo instance is executing from them.
  /// Leaving `.Axo.app.previous` in `/Applications` keeps the old bundle's inode and LaunchServices
  /// registration alive, allowing Dock bookmarks or LaunchServices to relaunch the old build.
  public static func cleanupStaleArtifacts(
    beside bundle: URL,
    activeBundlePaths: Set<String> = [],
    stagingMaxAge: TimeInterval = 10 * 60,
    now: Date = Date(),
    unregisterRemoved: Bool = false
  ) {
    let resolvedBundle = bundle.standardizedFileURL
    guard !isTransientBundleName(resolvedBundle.lastPathComponent),
      bundleBuild(of: resolvedBundle) != nil
    else { return }

    let normalizedActive = Set(activeBundlePaths.flatMap { path -> [String] in
      let url = URL(fileURLWithPath: path)
      return [
        url.standardizedFileURL.path,
        url.resolvingSymlinksInPath().standardizedFileURL.path,
      ]
    })
    let canonicalPaths: Set<String> = [
      resolvedBundle.path,
      resolvedBundle.resolvingSymlinksInPath().standardizedFileURL.path,
    ]

    let parent = resolvedBundle.deletingLastPathComponent()
    guard let entries = try? FileManager.default.contentsOfDirectory(
      at: parent, includingPropertiesForKeys: [.contentModificationDateKey], options: []
    ) else { return }

    for entry in entries {
      let name = entry.lastPathComponent
      guard isTransientBundleName(name) else { continue }
      let entryStandard = entry.standardizedFileURL.path
      let entryReal = entry.resolvingSymlinksInPath().standardizedFileURL.path
      if canonicalPaths.contains(entryStandard) || canonicalPaths.contains(entryReal) { continue }
      if normalizedActive.contains(entryStandard) || normalizedActive.contains(entryReal) { continue }
      if name.lowercased().hasPrefix(stagingBundlePrefix.lowercased()) {
        let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? now
        guard now.timeIntervalSince(modified) >= stagingMaxAge else { continue }
      }
      if unregisterRemoved {
        unregisterFromLaunchServices(entry)
      }
      removeBundle(at: entry)
    }
  }

  private static func removeBundle(at url: URL) {
    guard FileManager.default.fileExists(atPath: url.path) else { return }
    if (try? FileManager.default.removeItem(at: url)) != nil { return }
    _ = try? run("/bin/chmod", ["-R", "u+w", url.path]) { .install("") }
    try? FileManager.default.removeItem(at: url)
  }

  private static let lsregisterPath =
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

  private static func registerWithLaunchServices(_ bundle: URL) {
    guard FileManager.default.isExecutableFile(atPath: lsregisterPath) else { return }
    _ = try? run(lsregisterPath, ["-f", bundle.path]) { .install("") }
  }

  private static func unregisterFromLaunchServices(_ bundle: URL) {
    guard FileManager.default.isExecutableFile(atPath: lsregisterPath) else { return }
    _ = try? run(lsregisterPath, ["-u", bundle.path]) { .install("") }
  }

  /// Never replace the frontend by reopening an old/moved bundle while claiming the requested
  /// update started. The caller pins the installation path before swapping the bundle.
  public static func relaunchURL(for build: Int, installedAt bundle: URL) throws -> URL {
    guard bundleBuild(of: bundle) == build else {
      throw AppUpgradeError.install("the app at the installation path is not build \(build); check for updates again")
    }
    return bundle
  }

  /// `CFBundleVersion` of the bundle on disk, as a number.
  public static func bundleBuild(of bundle: URL, key: String = "CFBundleVersion") -> Int? {
    let value = bundleInfo(of: bundle)?[key]
    return (value as? String).flatMap(Int.init) ?? value as? Int
  }

  /// The semantic version of the bundle on disk (`CFBundleShortVersionString`).
  public static func bundleVersion(of bundle: URL) -> String? {
    bundleInfo(of: bundle)?["CFBundleShortVersionString"] as? String
  }

  private static func bundleInfo(of bundle: URL) -> [String: Any]? {
    let plist = bundle.appendingPathComponent("Contents/Info.plist")
    guard let data = try? Data(contentsOf: plist) else { return nil }
    return try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any]
  }

  private static func run(
    _ tool: String, _ arguments: [String], failure: () -> AppUpgradeError
  ) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = arguments
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do {
      try process.run()
      process.waitUntilExit()
    } catch {
      throw failure()
    }
    guard process.terminationStatus == 0 else { throw failure() }
  }
}
