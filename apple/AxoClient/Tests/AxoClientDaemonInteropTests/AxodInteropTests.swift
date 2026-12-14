import Darwin
import Foundation
import XCTest

import AxoProtocol
@testable import AxoClient

final class AxodInteropTests: XCTestCase {
  func testRustDaemonSpeaksSwiftJsonRpcClient() async throws {
    let directory = URL(fileURLWithPath: "/tmp", isDirectory: true)
      .appendingPathComponent("axo-interop-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(
      at: directory,
      withIntermediateDirectories: true
    )
    defer { try? FileManager.default.removeItem(at: directory) }

    let socketPath = try UnixSocketPath(directory.appendingPathComponent("axod.sock").path)
    let daemon = try startAxod(socket: socketPath, in: directory)
    defer { stop(daemon) }

    try await waitForSocket(at: socketPath, from: daemon)
    let axod = AxodConnection(socketPath: socketPath)
    let negotiation = try await axod.negotiate()
    XCTAssertEqual(negotiation.protocolVersion, ProtocolNegotiation.supportedVersion)
    // Every method the app calls (negotiation itself just answered), plus the ones other
    // clients rely on.
    for method in AxodMethodName.allCases.filter({ $0 != .negotiate }).map(\.rawValue) + [
      "axo.terminal.input", "axo.terminal.resize",
    ] {
      XCTAssertTrue(negotiation.methods.contains(method), "axod should advertise \(method)")
    }
    let viewport = try XCTUnwrap(
      ClientViewport(
        terminalArea: .init(width: 1180.5, height: 742), backingScale: 2,
        cell: .init(width: 16, height: 34),
        padding: .init(top: 10, bottom: 10, left: 2, right: 2), dividerThickness: 1))
    try await axod.setViewport(viewport)
    let health = try await axod.health()
    // Axo's version rises with every publish (config.json); only its shape is stable.
    let version = try XCTUnwrap(health.version)
    XCTAssertNotNil(version.wholeMatch(of: /[0-9]+\.[0-9]+\.[0-9]+/), "version \(version)")
    XCTAssertGreaterThan(health.buildNumber, 0)
    XCTAssertEqual(health.status, "running")

    let relayStatus = try await axod.remoteAccessStatus()
    XCTAssertEqual(relayStatus.state, .disconnected)
    XCTAssertFalse(relayStatus.hostName.isEmpty)
    XCTAssertEqual(relayStatus.hostKind, "macos")

    let initialSessions = try await axod.listSessionSnapshot().sessions
    XCTAssertEqual(initialSessions.count, 0, "axod opens no Session by itself (RFD0038)")
    let baselineSession = try await axod.createSession()
    // A Session starts at home, with Pi beside a terminal.
    XCTAssertEqual(
      URL(fileURLWithPath: baselineSession.folder).resolvingSymlinksInPath(),
      directory.appendingPathComponent("home").resolvingSymlinksInPath())
    let baselineShell = try XCTUnwrap(baselineSession.shells.first { $0.role == .terminal })
    do {
      _ = try await axod.restartPi(
        shellID: baselineShell.id,
        inSession: baselineSession.id,
        automatically: false)
      XCTFail("restart must reject a terminal pane")
    } catch let error as AxoClientError {
      guard case .serverRejected(_, let message) = error else {
        return XCTFail("unexpected error: \(error)")
      }
      XCTAssertEqual(message, "This Pi pane is no longer available to restart.")
    }

    let renamedBaseline = try await axod.renameSession(
      baselineSession.id,
      to: "Sidebar label")
    XCTAssertEqual(renamedBaseline.manualName, "Sidebar label")
    XCTAssertEqual(renamedBaseline.name, baselineSession.name)

    let createdSession = try await axod.createSession(like: baselineSession.id)
    XCTAssertNotEqual(createdSession.id, baselineSession.id)
    XCTAssertEqual(createdSession.folder, baselineSession.folder, "beside the one it is like")
    let createdShell = try await axod.createShell(inSession: createdSession.id)
    let sessionsAfterCreate = try await axod.listSessionSnapshot().sessions
    XCTAssertEqual(
      Set(sessionsAfterCreate.map(\.id)), Set([baselineSession.id, createdSession.id]))
    let stream = try await axod.openEventStream(to: createdSession.id, includeTerminalOutput: true)
    let initialEvents = await stream.next() ?? []
    guard case .sessionSnapshot(let snapshot) = initialEvents.first else {
      return XCTFail("a stream should begin with a current session snapshot")
    }
    XCTAssertEqual(snapshot.id, createdSession.id)
    await stream.close()
    XCTAssertEqual(
      sessionsAfterCreate.first(where: { $0.id == createdSession.id })?.shells.map(\.id),
      createdSession.shells.map(\.id) + [createdShell.id]
    )

    let closedShell = try await axod.closeShell(
      createdShell.id,
      inSession: createdSession.id)
    XCTAssertEqual(closedShell.archivedShellId, createdShell.id)
    XCTAssertNil(closedShell.archivedSessionId)

    let closedSession = try await axod.closeSession(createdSession.id)
    XCTAssertEqual(closedSession.archivedSessionId, createdSession.id)
    let remainingSessions = try await axod.listSessionSnapshot().sessions
    XCTAssertEqual(remainingSessions.map(\.id), [baselineSession.id])
  }

  /// Axod pushes a change the moment it happens, on the stream's own connection.
  func testAChangeIsPushedAsItHappens() async throws {
    try await withDaemon { axod in
      let stream = try await axod.openEventStream(to: nil, includeTerminalOutput: false)
      let created = try await axod.createSession()
      let started = ContinuousClock.now
      var heard = false
      while !heard, let batch = await stream.next() {
        heard = batch.contains { event in
          if case .sessionSnapshot(let session) = event { return session.id == created.id }
          return false
        }
      }
      XCTAssertTrue(heard, "the stream ended before the new Session's event")
      XCTAssertLessThan(ContinuousClock.now - started, .seconds(2))
      await stream.close()
      let afterClose = await stream.next()
      XCTAssertNil(afterClose, "a closed stream has ended")
    }
  }

  /// Opt-in: `AXO_RUN_BENCHMARKS=1`. Sequential calls on one persistent connection against a
  /// fresh connection per call (how the client worked before `AxodConnection`).
  func testBenchmarkPersistentConnectionAgainstConnectionPerCall() async throws {
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["AXO_RUN_BENCHMARKS"] == "1",
      "Benchmarks run only with AXO_RUN_BENCHMARKS=1.")
    try await withDaemon { axod, socketPath in
      let calls = 500
      func measure(_ call: () async throws -> Void) async throws -> [Double] {
        var samples: [Double] = []
        for _ in 0..<calls {
          let start = ContinuousClock.now
          try await call()
          let elapsed = ContinuousClock.now - start
          samples.append(Double(elapsed.components.attoseconds) / 1e12 + Double(elapsed.components.seconds) * 1e6)
        }
        return samples.sorted()
      }
      _ = try await axod.negotiate()
      let persistent = try await measure { _ = try await axod.listSessionSnapshot() }
      let perCall = try await measure {
        _ = try await AxodConnection.withFreshConnection(to: socketPath) {
          try await $0.listSessionSnapshot()
        }
      }
      for (name, samples) in [("persistent", persistent), ("per_call", perCall)] {
        print(
          "BENCH session_list_us mode=\(name) n=\(calls) p50=\(Int(samples[calls / 2])) p90=\(Int(samples[calls * 9 / 10])) p99=\(Int(samples[calls * 99 / 100]))")
      }
    }
  }

  private func withDaemon(_ body: (AxodConnection) async throws -> Void) async throws {
    try await withDaemon { axod, _ in try await body(axod) }
  }

  private func withDaemon(_ body: (AxodConnection, UnixSocketPath) async throws -> Void)
    async throws
  {
    let directory = URL(fileURLWithPath: "/tmp", isDirectory: true)
      .appendingPathComponent("axo-conn-\(UUID().uuidString.prefix(8))", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let socketPath = try UnixSocketPath(directory.appendingPathComponent("axod.sock").path)
    let daemon = try startAxod(socket: socketPath, in: directory)
    defer { stop(daemon) }
    try await waitForSocket(at: socketPath, from: daemon)
    let axod = AxodConnection(socketPath: socketPath)
    try await body(axod, socketPath)
    await axod.disconnect()
  }

  func testTerminalAttachmentsShareOneShellWithoutReadingThePTY() async throws {
    let directory = URL(fileURLWithPath: "/tmp", isDirectory: true)
      .appendingPathComponent("axo-attach-\(UUID().uuidString.prefix(8))", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let socketPath = try UnixSocketPath(directory.appendingPathComponent("axod.sock").path)
    let daemon = try startAxod(socket: socketPath, in: directory)
    defer { stop(daemon) }
    try await waitForSocket(at: socketPath, from: daemon)
    let axod = AxodConnection(socketPath: socketPath)

    let session = try await axod.createSession()
    let shell = try XCTUnwrap(session.shells.first { $0.role == .terminal })
    // Only the person (the signed Axo.app) or the pane's own Session attaches to it (RFD0073):
    // this unsigned test attaches through the Session's fake Pi, which attaches from inside it.
    let attachSocket = try UnixSocketPath(
      directory.appendingPathComponent("agents/\(session.id.rawValue).attach.sock").path)
    try await waitForSocket(at: attachSocket, from: daemon)
    do {
      _ = try TerminalAttachment.open(
        socketPath: try UnixSocketPath(shell.attachSocketPath), shellID: shell.id)
      XCTFail("an unsigned process outside the Session must not attach")
    } catch let error as TerminalAttachmentError {
      XCTAssertEqual(error, .rejected(.notAllowed))
    }
    let first = try TerminalAttachment.open(socketPath: attachSocket, shellID: shell.id)
    defer { first.close() }
    let second = try TerminalAttachment.open(socketPath: attachSocket, shellID: shell.id)
    defer { second.close() }

    // Input goes to the PTY descriptor; output arrives on every attachment's stream.
    let command = Array("printf '%s%s\\n' AXO_SWIFT_ ATTACH_OK\n".utf8)
    XCTAssertEqual(command.withUnsafeBytes { write(first.ptyDescriptor, $0.baseAddress, $0.count) }, command.count)
    for attachment in [first, second] {
      XCTAssertTrue(
        readUntil(attachment.outputDescriptor, contains: "AXO_SWIFT_ATTACH_OK", timeout: 5),
        "every attachment should receive the shell's output")
    }

    let third = try TerminalAttachment.open(socketPath: attachSocket, shellID: shell.id)
    defer { third.close() }
    XCTAssertGreaterThan(third.replayByteCount, 0)
    XCTAssertTrue(
      readUntil(third.outputDescriptor, contains: "AXO_SWIFT_ATTACH_OK", timeout: 5),
      "a late attachment should replay earlier output")

    do {
      _ = try TerminalAttachment.open(socketPath: attachSocket, shellID: ShellID(rawValue: 999_999))
      XCTFail("attaching to an unknown shell must be rejected")
    } catch let error as TerminalAttachmentError {
      XCTAssertEqual(error, .rejected(.shellNotOpen))
    }
  }
}

/// Starts Axod with its catalog in `directory`. Pi panes run the fake Pi held at its startup
/// gate, never the developer's Pi or extension: without an extension Axod cannot start a
/// Session. Each fake Pi relays attachments to its Session's panes on
/// `directory/agents/<session>.attach.sock`.
private func startAxod(socket: UnixSocketPath, in directory: URL) throws -> Process {
  let home = directory.appendingPathComponent("home", isDirectory: true)
  try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
  let daemon = Process()
  daemon.executableURL = try runfile(named: "AXOD_BINARY", executable: true)
  daemon.arguments = [
    "--socket", socket.value,
    "--server-dir", directory.appendingPathComponent("server").path,
  ]
  var environment = ProcessInfo.processInfo.environment
  environment["HOME"] = home.path
  environment["AXO_PI_EXTENSION_PATH"] = try runfile(
    named: "AXO_PI_EXTENSION_PATH", executable: false
  ).path
  environment["AXO_PI_EXECUTABLE"] = try runfile(named: "AXO_TEST_FAKE_PI", executable: true).path
  let agents = directory.appendingPathComponent("agents", isDirectory: true)
  try FileManager.default.createDirectory(at: agents, withIntermediateDirectories: true)
  let gate = directory.appendingPathComponent("pi-gate")
  try "hold".write(to: gate, atomically: true, encoding: .utf8)
  environment["AXO_FAKE_PI_AGENT_SOCKETS"] = agents.path
  environment["AXO_FAKE_PI_STARTUP_GATE"] = gate.path
  environment["AXO_FAKE_PI_ATTACH_SOCKET"] =
    directory.appendingPathComponent("server/attach.sock").path
  daemon.environment = environment
  daemon.standardOutput = FileHandle.nullDevice
  daemon.standardError = FileHandle.nullDevice
  try daemon.run()
  return daemon
}

/// Locate a test binary or fixture via env var override, or fall back to Cargo's workspace paths.
private func runfile(named name: String, executable: Bool) throws -> URL {
  let environment = ProcessInfo.processInfo.environment
  let fileManager = FileManager.default
  var candidates: [URL] = []

  if let configuredPath = environment[name], !configuredPath.isEmpty {
    candidates.append(URL(fileURLWithPath: configuredPath))
  }

  let repoRoot = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
  switch name {
  case "AXOD_BINARY":
    candidates.append(repoRoot.appendingPathComponent("target/debug/axod"))
    candidates.append(repoRoot.appendingPathComponent("target/release/axod"))
  case "AXO_TEST_FAKE_PI":
    candidates.append(repoRoot.appendingPathComponent("target/debug/fake_pi"))
    candidates.append(repoRoot.appendingPathComponent("target/release/fake_pi"))
  case "AXO_PI_EXTENSION_PATH":
    candidates.append(repoRoot.appendingPathComponent("crates/axo-server/testdata/pi-extension.js"))
  default:
    break
  }

  guard
    let found = candidates.first(where: {
      executable
        ? fileManager.isExecutableFile(atPath: $0.path) : fileManager.fileExists(atPath: $0.path)
    })
  else {
    throw AxodInteropError.runfileNotFound(environment[name] ?? name)
  }
  return found
}

private func stop(_ process: Process) {
  guard process.isRunning else { return }
  let exited = DispatchSemaphore(value: 0)
  process.terminationHandler = { _ in exited.signal() }
  process.terminate()
  guard exited.wait(timeout: .now() + 3) == .timedOut else { return }

  _ = Darwin.kill(process.processIdentifier, SIGKILL)
  XCTAssertEqual(
    exited.wait(timeout: .now() + 3),
    .success,
    "axod did not exit within three seconds after SIGKILL"
  )
}

private func waitForSocket(at socketPath: UnixSocketPath, from daemon: Process) async throws {
  for _ in 0..<250 {
    if socketAcceptsConnections(atPath: socketPath.value) {
      return
    }
    guard daemon.isRunning else { throw AxodInteropError.daemonExitedEarly }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  throw AxoClientError.requestTimedOut
}

/// Whether a Unix-domain socket at `path` accepts connections. Its file exists from `bind()`,
/// before axod's `listen()`; a connect between the two is refused, so existence is not readiness.
private func socketAcceptsConnections(atPath path: String) -> Bool {
  let descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
  guard descriptor >= 0 else { return false }
  defer { Darwin.close(descriptor) }
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  let bytes = Array(path.utf8)
  guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else { return false }
  withUnsafeMutableBytes(of: &address.sun_path) { buffer in
    buffer.copyBytes(from: bytes)
  }
  address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
  return withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) == 0
    }
  }
}

private enum AxodInteropError: LocalizedError {
  case missingRunfile(String)
  case runfileNotFound(String)
  case daemonExitedEarly

  var errorDescription: String? {
    switch self {
    case .missingRunfile(let name):
      "Bazel must provide \(name) to the interop test."
    case .runfileNotFound(let path):
      "Could not resolve \(path) from Bazel runfiles."
    case .daemonExitedEarly:
      "axod exited before creating its Unix-domain socket."
    }
  }
}

private func readUntil(_ descriptor: Int32, contains needle: String, timeout: TimeInterval) -> Bool {
  let deadline = Date().addingTimeInterval(timeout)
  var received = Data()
  var buffer = [UInt8](repeating: 0, count: 4096)
  while Date() < deadline {
    var poller = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
    guard poll(&poller, 1, 100) > 0 else { continue }
    let count = buffer.withUnsafeMutableBytes { read(descriptor, $0.baseAddress, $0.count) }
    guard count > 0 else { return false }
    received.append(contentsOf: buffer[0..<count])
    if String(decoding: received, as: UTF8.self).contains(needle) { return true }
  }
  return false
}
