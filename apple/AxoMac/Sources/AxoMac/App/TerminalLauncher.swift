import AppKit
import Foundation

/// Opens the person's terminal application running the bundled `axo` CLI. Axo no longer draws
/// terminals: Ghostty (or whatever runs `axo`) renders, and axod keeps owning the Session.
enum TerminalLauncher {
  struct LaunchError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
  }

  static let ghosttyBundleID = "com.mitchellh.ghostty"

  /// Runs `arguments` (first element `axo`, replaced by the bundled CLI) in a new Ghostty window
  /// working in `folder`. Returns the reason it could not, worded for the person.
  @MainActor
  static func run(_ arguments: [String], in folder: URL) -> Error? {
    guard let ghostty = NSWorkspace.shared.urlForApplication(withBundleIdentifier: ghosttyBundleID)
    else {
      return LaunchError(message: "Install Ghostty to open Sessions from Axo, or run “axo” in any terminal.")
    }
    guard let axo = bundledCLI() else {
      return LaunchError(message: "This Axo has no bundled “axo” command.")
    }
    let command = [axo.path] + arguments.dropFirst()
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    // `-n` starts a new Ghostty instance so `-e` applies; Ghostty takes the command verbatim.
    process.arguments =
      ["-na", ghostty.path, "--args", "--working-directory=\(folder.path)", "-e"] + command
    do {
      try process.run()
      return nil
    } catch {
      return error
    }
  }

  static func bundledCLI() -> URL? {
    let url = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/axo")
    return FileManager.default.isExecutableFile(atPath: url.path) ? url : nil
  }
}
