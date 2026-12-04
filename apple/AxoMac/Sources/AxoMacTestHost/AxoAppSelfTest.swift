import AxoProtocol
import AxoClient
import Darwin
import Foundation

@testable import AxoMac

/// Exercises the bundled app-to-daemon contract without registering or changing a LaunchAgent.
@MainActor
enum AxoAppSelfTest {
  private static let successMarker = "AXO_APP_SELF_TEST_PTY_OK"

  static func run() async throws {
    if let request = try SessionPTYFixture.request() {
      try await runPTYProbe(request)
      print(SessionPTYFixture.success)
      return
    }
    let environment = ProcessInfo.processInfo.environment
    guard let fixtureRoot = environment["AXO_FIXTURE_ROOT"] else {
      throw FixtureFailure(message: "The bundled self-test requires an isolated fixture root.")
    }
    let root = URL(fileURLWithPath: fixtureRoot, isDirectory: true)
    guard let socketValue = environment["AXO_SELF_TEST_SOCKET"] else {
      throw SelfTestError.missingTestSocket
    }
    let socketPath = try UnixSocketPath(socketValue)
    let axod = AxodConnection(socketPath: socketPath)
    let health = try await axod.health()
    guard health.status == "running" else {
      throw SelfTestError.daemonUnavailable
    }

    // axod opens no Session by itself (RFD0038); one opened first must outlive the next's changes.
    guard try await axod.listSessionSnapshot().sessions.isEmpty else {
      throw SelfTestError.unexpectedInitialSession
    }
    let baselineSessions = [try await axod.createSession()]
    // A new Session opens with Pi and a terminal beside it; only terminals are typed into.
    let session = try await axod.createSession()
    do {
      guard let piShell = session.shells.first(where: \.isPi),
        let firstShell = session.shells.first(where: { !$0.isPi })
      else {
        throw SelfTestError.createdShellMissing
      }
      try await verifyShells(
        [piShell, firstShell], in: session, on: axod, socket: socketPath, root: root)
      try await verifyUnchangedSessions(baselineSessions, on: axod)

      let secondShell = try await axod.createShell(inSession: session.id)
      let thirdShell = try await axod.createShell(inSession: session.id)
      try await verifyShells(
        [piShell, firstShell, secondShell, thirdShell],
        in: session,
        on: axod, socket: socketPath, root: root
      )
      try await verifyUnchangedSessions(baselineSessions, on: axod)

      for (closing, remaining) in [
        (secondShell, [piShell, firstShell, thirdShell]),
        (firstShell, [piShell, thirdShell]),
        (thirdShell, [piShell]),
      ] {
        let closed = try await axod.closeShell(closing.id, inSession: session.id)
        guard closed.archivedShellId == closing.id, closed.archivedSessionId == nil else {
          throw SelfTestError.splitShellCloseArchivedSession
        }
        try await verifyShells(remaining, in: session, on: axod, socket: socketPath, root: root)
      }
      try await verifyUnchangedSessions(baselineSessions, on: axod)

      for baselineSession in baselineSessions {
        let closedBaseline = try await axod.closeSession(baselineSession.id)
        guard closedBaseline.archivedSessionId == baselineSession.id else {
          throw SelfTestError.independentSessionCloseFailed
        }
      }

      // Closing Pi closes its Session, and nothing opens in its place (RFD0038).
      let closedPi = try await axod.closeShell(piShell.id, inSession: session.id)
      guard closedPi.archivedShellId == piShell.id,
        closedPi.archivedSessionId == session.id
      else {
        throw SelfTestError.lastShellDidNotArchiveSession
      }
      let remainingSessions = try await axod.listSessionSnapshot().sessions
      guard remainingSessions.isEmpty else {
        throw SelfTestError.closedSessionWasReplaced
      }
    } catch {
      _ = try? await axod.closeSession(session.id)
      throw error
    }
  }

  private static func verifyShells(
    _ shells: [TerminalShell],
    in session: TerminalSession,
    on axod: AxodConnection,
    socket: UnixSocketPath,
    root: URL
  ) async throws {
    let sessions = try await axod.listSessionSnapshot().sessions
    guard let listedSession = sessions.first(where: { $0.id == session.id }) else {
      throw SelfTestError.createdSessionMissing
    }
    guard Set(listedSession.shells.map(\.id)) == Set(shells.map(\.id)) else {
      throw SelfTestError.splitShellSetMismatch
    }
    let terminals = shells.filter { !$0.isPi }.map(\.id)
    guard !terminals.isEmpty else { return }
    try await SessionPTYFixture(
      operation: .app, socketPath: socket.value, session: session.id, shells: terminals
    ).run(in: session.id, root: root)
  }

  private static func runPTYProbe(_ request: SessionPTYFixture) async throws {
    guard request.operation == .app, !request.shells.isEmpty else {
      throw FixtureFailure(message: "Invalid bundled PTY probe.")
    }
    let axod = AxodConnection(socketPath: try UnixSocketPath(request.socketPath))
    let sessions = try await axod.listSessionSnapshot().sessions
    guard let session = sessions.first(where: { $0.id == request.session }) else {
      throw SelfTestError.createdSessionMissing
    }
    for id in request.shells {
      guard let shell = session.shells.first(where: { $0.id == id && !$0.isPi }) else {
        throw SelfTestError.createdShellMissing
      }
      try verifyPTYAttachment(shell)
    }
  }

  private static func verifyUnchangedSessions(
    _ expectedSessions: [TerminalSession],
    on axod: AxodConnection
  ) async throws {
    let activeSessions = try await axod.listSessionSnapshot().sessions
    guard expectedSessions.allSatisfy({ activeSessions.contains($0) }) else {
      throw SelfTestError.independentSessionChanged
    }
  }

  /// Attaches to `shell` as the app's terminals do, types a command and waits for its output.
  private static func verifyPTYAttachment(_ shell: TerminalShell) throws {
    let attachment = try TerminalAttachment.open(
      socketPath: try UnixSocketPath(shell.attachSocketPath), shellID: shell.id)
    defer { attachment.close() }

    let markerText = "\(successMarker)_SHELL_\(shell.id)"
    let command =
      "test -f \"$TERMINFO/78/xterm-ghostty\" && test -f \"$GHOSTTY_RESOURCES_DIR/shell-integration/zsh/ghostty-integration\" && printf '\(successMarker)' && printf '_SHELL_\(shell.id)\\n'\n"
    let bytes = Array(command.utf8)
    let written = bytes.withUnsafeBytes {
      Darwin.write(attachment.ptyDescriptor, $0.baseAddress, $0.count)
    }
    guard written == bytes.count else {
      throw SelfTestError.inputFailed(String(cString: strerror(errno)))
    }

    let outputDescriptor = attachment.outputDescriptor
    let deadline = Date().addingTimeInterval(5)
    var received = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    let marker = Data(markerText.utf8)

    while Date() < deadline {
      var descriptor = pollfd(
        fd: outputDescriptor,
        events: Int16(POLLIN),
        revents: 0
      )
      let milliseconds = Int32(max(1, deadline.timeIntervalSinceNow * 1_000))
      let ready = Darwin.poll(&descriptor, 1, milliseconds)
      if ready == -1 {
        if errno == EINTR { continue }
        throw SelfTestError.outputReadFailed(String(cString: strerror(errno)))
      }
      guard ready > 0 else { continue }

      let count = buffer.withUnsafeMutableBytes { bytes in
        Darwin.read(outputDescriptor, bytes.baseAddress, bytes.count)
      }
      if count == -1 {
        if errno == EINTR || errno == EAGAIN { continue }
        throw SelfTestError.outputReadFailed(String(cString: strerror(errno)))
      }
      guard count > 0 else {
        throw SelfTestError.attachmentClosedBeforeMarker
      }
      received.append(contentsOf: buffer.prefix(count))
      if received.range(of: marker) != nil {
        return
      }
    }

    throw SelfTestError.outputTimedOut(shell.id)
  }
}

private enum SelfTestError: Error, LocalizedError {
  case missingTestSocket
  case daemonUnavailable
  case createdSessionMissing
  case createdShellMissing
  case unexpectedInitialSession
  case independentSessionChanged
  case independentSessionCloseFailed
  case splitShellSetMismatch
  case splitShellCloseArchivedSession
  case lastShellDidNotArchiveSession
  case closedSessionWasReplaced
  case inputFailed(String)
  case attachmentClosedBeforeMarker
  case outputReadFailed(String)
  case outputTimedOut(ShellID)

  var errorDescription: String? {
    switch self {
    case .missingTestSocket:
      "Set AXO_SELF_TEST_SOCKET to an isolated daemon socket before running the app self-test."
    case .daemonUnavailable:
      "axod did not report a running status."
    case .createdSessionMissing:
      "axod did not return the session created by the self-test."
    case .createdShellMissing:
      "axod did not return a shell in the self-test session."
    case .unexpectedInitialSession:
      "axod must start with no Session before the self-test begins."
    case .independentSessionChanged:
      "Splitting or closing a shell changed an unrelated session."
    case .independentSessionCloseFailed:
      "Closing an unrelated session did not preserve the active split session."
    case .splitShellSetMismatch:
      "The shells returned by axod did not match the expected session layout."
    case .splitShellCloseArchivedSession:
      "Closing a split shell unexpectedly archived its session."
    case .lastShellDidNotArchiveSession:
      "Closing the Pi pane did not archive its session."
    case .closedSessionWasReplaced:
      "Closing the last session opened another in its place."
    case .inputFailed(let reason):
      "Could not type into the shell's PTY: \(reason)"
    case .attachmentClosedBeforeMarker:
      "The shell's attachment closed before the test command returned output."
    case .outputReadFailed(let reason):
      "Could not read PTY output: \(reason)"
    case .outputTimedOut(let shellID):
      "Shell \(shellID) did not return PTY output within five seconds."
    }
  }
}
