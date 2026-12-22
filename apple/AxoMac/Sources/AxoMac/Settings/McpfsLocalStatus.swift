import AppKit
import Foundation
import SwiftUI

/// What a local `mcpfs` probe saw. File checks and `mcpfs status` run off the main thread.
struct McpfsLocalFacts: Equatable, Sendable {
  var mountDirectoryExists: Bool
  var clientScriptExists: Bool
  var socketExists: Bool
}

struct McpfsStatusCommand: Equatable, Sendable {
  var output: String?
  var failed: Bool
}

/// Fields parsed from `mcpfs status`. Raw output is not shown; it can carry more than the UI needs.
struct McpfsStatusFields: Equatable, Sendable {
  var status: String?
  var account: String?
  var dashboardURL: URL?
  var mode: String?
  var mount: String?
  var serverCount: Int?
}

enum McpfsLocalHealth: Equatable, Sendable {
  case checking
  case notProbed
  case healthy
  case unmounted
  case socketMissing
  case statusUnavailable
  case statusUnhealthy
}

struct McpfsLocalSnapshot: Equatable, Sendable {
  var health: McpfsLocalHealth
  var facts: McpfsLocalFacts
  var fields: McpfsStatusFields?
  var offersSetup: Bool

  static let checking = McpfsLocalSnapshot(
    health: .checking,
    facts: McpfsLocalFacts(mountDirectoryExists: false, clientScriptExists: false, socketExists: false),
    fields: nil, offersSetup: false)
  static let notProbed = McpfsLocalSnapshot(
    health: .notProbed,
    facts: McpfsLocalFacts(mountDirectoryExists: false, clientScriptExists: false, socketExists: false),
    fields: nil, offersSetup: false)

  static let setupCommand = "mcpfs setup"

  var title: String {
    switch health {
    case .checking: "Checking local mcpfs…"
    case .notProbed: "Not checked"
    case .healthy: "Mounted and healthy"
    case .unmounted: "Not mounted"
    case .socketMissing: "Mounted, but mcpfsd is not running"
    case .statusUnavailable: "Mounted, but mcpfs status could not be read"
    case .statusUnhealthy: "mcpfs reported a problem"
    }
  }

  var icon: String { health == .healthy ? "checkmark.circle" : "exclamationmark.triangle" }

  var detail: String? {
    var parts: [String] = []
    if let account = fields?.account, !account.isEmpty { parts.append(account) }
    if let count = fields?.serverCount {
      parts.append("\(count) \(count == 1 ? "server" : "servers")")
    }
    if health == .statusUnhealthy, let status = fields?.status, status != "mounted", !status.isEmpty {
      parts.append(status)
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}

enum McpfsLocalPaths {
  static let mountDirectory = URL(fileURLWithPath: "/Users/Shared/mcpfs", isDirectory: true)
  static let clientScript = mountDirectory.appendingPathComponent("client.ts")
  static func socket(home: URL) -> URL {
    home.appendingPathComponent(".config/mcpfs/mcpfsd.sock")
  }
}

/// Reads the local mount and, when asked, `mcpfs status`. Never call the blocking runner on the main actor.
struct McpfsLocalProbe: Sendable {
  var facts: @Sendable () -> McpfsLocalFacts
  var status: @Sendable () -> McpfsStatusCommand

  static var live: McpfsLocalProbe {
    McpfsLocalProbe(facts: readFacts, status: readStatus)
  }

  private static let readFacts: @Sendable () -> McpfsLocalFacts = {
    let files = FileManager.default
    let home = files.homeDirectoryForCurrentUser
    return McpfsLocalFacts(
      mountDirectoryExists: isDirectory(McpfsLocalPaths.mountDirectory, files),
      clientScriptExists: files.fileExists(atPath: McpfsLocalPaths.clientScript.path),
      socketExists: files.fileExists(atPath: McpfsLocalPaths.socket(home: home).path))
  }

  private static let readStatus: @Sendable () -> McpfsStatusCommand = {
    McpfsStatusCommandRunner.run(timeout: 2)
  }

  func snapshot() async -> McpfsLocalSnapshot {
    let facts = self.facts
    let status = self.status
    return await Task.detached(priority: .utility) {
      let seen = facts()
      let command = status()
      let fields = command.output.map(Self.parse)
      let health = Self.classify(seen, command: command, fields: fields)
      return McpfsLocalSnapshot(
        health: health, facts: seen, fields: fields,
        offersSetup: health == .unmounted || health == .socketMissing)
    }.value
  }

  static func parse(_ text: String) -> McpfsStatusFields {
    var values: [String: String] = [:]
    for line in text.split(whereSeparator: \.isNewline) {
      guard let colon = line.firstIndex(of: ":") else { continue }
      let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      guard !key.isEmpty, !value.isEmpty else { continue }
      values[key] = String(value.prefix(300))
    }
    let account = values["account"].map(accountHandle)
    let dashboard = values["dashboard"].flatMap(McpfsDashboardLink.init(raw:))?.url
    let servers = values["servers"].flatMap(Int.init) ?? values["servercount"].flatMap(Int.init)
    return McpfsStatusFields(
      status: values["status"], account: account, dashboardURL: dashboard,
      mode: values["mode"], mount: values["mount"], serverCount: servers)
  }

  static func classify(
    _ facts: McpfsLocalFacts, command: McpfsStatusCommand, fields: McpfsStatusFields?
  ) -> McpfsLocalHealth {
    guard facts.mountDirectoryExists, facts.clientScriptExists else { return .unmounted }
    guard facts.socketExists else { return .socketMissing }
    guard !command.failed, let status = fields?.status?.lowercased(), !status.isEmpty else { return .statusUnavailable }
    return status == "mounted" ? .healthy : .statusUnhealthy
  }

  private static func accountHandle(_ raw: String) -> String {
    guard let paren = raw.firstIndex(of: "(") else { return raw }
    let handle = raw[..<paren].trimmingCharacters(in: .whitespaces)
    return handle.isEmpty ? raw : handle
  }

  private static func isDirectory(_ url: URL, _ files: FileManager) -> Bool {
    var directory: ObjCBool = false
    return files.fileExists(atPath: url.path, isDirectory: &directory) && directory.boolValue
  }
}

/// https dashboard links from `mcpfs status` only. A status line is not permission to open anything else.
struct McpfsDashboardLink: Equatable, Sendable {
  var url: URL
  init?(raw: String) {
    guard let components = URLComponents(string: raw),
      components.scheme?.lowercased() == "https",
      components.user == nil, components.password == nil,
      let host = components.host, !host.isEmpty,
      let url = components.url
    else { return nil }
    self.url = url
  }
}

enum McpfsStatusCommandRunner {
  /// Blocks the calling thread until `mcpfs status` exits or `timeout` seconds pass. Call off the main actor.
  static func run(timeout: TimeInterval) -> McpfsStatusCommand {
    let process = Process()
    let pipe = Pipe()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.arguments = ["mcpfs", "status"]
    process.standardOutput = pipe
    process.standardError = pipe
    process.standardInput = FileHandle.nullDevice
    var environment = ProcessInfo.processInfo.environment
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let prefix = ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin"]
    environment["PATH"] = (prefix + [environment["PATH"] ?? "/usr/bin:/bin"]).joined(separator: ":")
    process.environment = environment
    do { try process.run() } catch { return McpfsStatusCommand(output: nil, failed: true) }
    let deadline = Date().addingTimeInterval(timeout)
    while process.isRunning, Date() < deadline {
      Thread.sleep(forTimeInterval: 0.02)
    }
    if process.isRunning {
      process.terminate()
      process.waitUntilExit()
      return McpfsStatusCommand(output: nil, failed: true)
    }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    let text = String(data: data.prefix(4096), encoding: .utf8)
    return McpfsStatusCommand(output: text, failed: process.terminationStatus != 0)
  }
}

struct McpfsStatusRow: View {
  var snapshot: McpfsLocalSnapshot

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      Image(systemName: "powerplug").font(.title3).frame(width: 24)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        Text("mcpfs").font(.headline)
        Label(snapshot.title, systemImage: snapshot.icon)
          .foregroundStyle(snapshot.health == .healthy ? Color.green : Color.secondary)
          .accessibilityIdentifier("mcpfs-local-state")
        if let detail = snapshot.detail {
          Text(detail).font(.caption).foregroundStyle(.secondary)
        }
        HStack(spacing: 12) {
          if let dashboard = snapshot.fields?.dashboardURL {
            Button("Open dashboard") { NSWorkspace.shared.open(dashboard) }
              .accessibilityIdentifier("mcpfs-open-dashboard")
          }
          if snapshot.offersSetup {
            Button("Copy mcpfs setup") { copySetup() }
              .accessibilityIdentifier("mcpfs-copy-setup")
          }
        }
        .font(.caption)
      }
      Spacer(minLength: 8)
      if snapshot.health == .checking { ProgressView().controlSize(.small) }
    }
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("mcpfs-local-status")
    .accessibilityLabel("mcpfs")
    .accessibilityValue(snapshot.title)
  }

  private func copySetup() {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(McpfsLocalSnapshot.setupCommand, forType: .string)
  }
}
