import AppKit
import SwiftUI
import AxoDaemonManager
import AxoProtocol
import AxoClient
import Darwin
import GhosttyKit
import Foundation
import XCTest

@testable import AxoMac

@MainActor
final class TerminalWorkbenchE2ETests: XCTestCase {
  // The outer Bazel runner skips this entry point. The Pi fixture independently
  // selects it in a fresh XCTest process for each finite job.
  func testSessionPTYWorker() async throws {
    guard let request = try SessionPTYFixture.request() else {
      throw XCTSkip("Run only by the Session's Pi fixture.")
    }
    let model = TerminalSessionsModel(socketPath: try UnixSocketPath(request.socketPath))
    await model.refresh()
    let session = try XCTUnwrap(model.session(for: request.session))
    let id = try XCTUnwrap(request.shells.first)
    let shell = try XCTUnwrap(session.shells.first { $0.id == id })
    switch request.operation {
    case .exit: try sendExit(to: shell)
    case .command: try assertCanRunCommand(in: shell)
    case .unlaidOut: try await unlaidOut(shell)
    case .replay: try await replay(shell)
    case .hidden: try await hidden(shell)
    case .backpressure: try await backpressuredSurface(shell)
    case .reject:
      XCTAssertThrowsError(try attach(to: shell)) {
        XCTAssertEqual($0 as? TerminalAttachmentError, .rejected(.notAllowed))
      }
    case .app:
      XCTFail("The app probe must run in the bundled executable.")
    }
    print(SessionPTYFixture.success)
  }

  func testOnlyOwningSessionCanAttachWhileAnotherSessionIsOpen() async throws {
    try await withWorkbench { model, daemon in
      let owner = try XCTUnwrap(model.selectedSessionID)
      let shell = try terminal(in: owner, of: model)
      await model.createSession()
      let other = try XCTUnwrap(model.selectedSessionID)
      XCTAssertNotEqual(owner, other)
      try await daemon.run(.reject, shell: shell, target: owner, from: other)
      try await daemon.run(.command, shell: shell, target: owner, from: owner)
    }
  }

  private func sendExit(to shell: TerminalShell) throws {
    let attachment = try attach(to: shell)
    defer { attachment.close() }
    try type("exit\n", into: attachment)
  }

  private func assertCanRunCommand(in shell: TerminalShell) throws {
    let attachment = try attach(to: shell)
    defer { attachment.close() }

    let suffix = "SHELL_\(shell.id)_READY"
    let expectedMarker = Data("AXO_E2E_\(suffix)".utf8)
    let command = "printf 'AXO_E2E_' && printf '\(suffix)\\n'\n"
    try type(command, into: attachment)

    let descriptor = attachment.outputDescriptor
    let deadline = Date().addingTimeInterval(4)
    var received = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while Date() < deadline {
      var readyDescriptor = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
      let timeout = Int32(max(1, deadline.timeIntervalSinceNow * 1_000))
      let ready = Darwin.poll(&readyDescriptor, 1, timeout)
      if ready == -1, errno == EINTR { continue }
      guard ready > 0 else { break }
      let count = buffer.withUnsafeMutableBytes {
        Darwin.read(descriptor, $0.baseAddress, $0.count)
      }
      if count == -1, errno == EINTR || errno == EAGAIN { continue }
      guard count > 0 else { break }
      received.append(contentsOf: buffer.prefix(count))
      if received.range(of: expectedMarker) != nil { return }
    }
    XCTFail(
      "Shell \(shell.id) did not execute a command after a sibling exited. PTY output: \(String(decoding: received, as: UTF8.self))"
    )
  }

  /// Attaches as the app does: output on the attach socket, input on the PTY.
  private func attach(to shell: TerminalShell) throws -> TerminalAttachment {
    try TerminalAttachment.open(
      socketPath: try UnixSocketPath(shell.attachSocketPath), shellID: shell.id)
  }

  private func type(_ text: String, into attachment: TerminalAttachment) throws {
    let bytes = Array(text.utf8)
    let written = bytes.withUnsafeBytes {
      Darwin.write(attachment.ptyDescriptor, $0.baseAddress, $0.count)
    }
    if written != bytes.count { throw E2EError.inputFailed(String(cString: strerror(errno))) }
  }

  func testProcessOutsideSessionCannotAttachToItsPane() async throws {
    try await withWorkbench { model, _ in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let shell = try terminal(in: sessionID, of: model)
      let attachSocket = try UnixSocketPath(shell.attachSocketPath)

      // The XCTest runner started axod; it is not a descendant of any Session pane.
      XCTAssertThrowsError(try TerminalAttachment.open(socketPath: attachSocket, shellID: shell.id)) {
        XCTAssertEqual($0 as? TerminalAttachmentError, .rejected(.notAllowed))
      }
    }
  }

  func testExitingOneNestedShellKeepsSiblingShellsAndLayoutUsable() async throws {
    try await withWorkbench { model, daemon in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let pi = try piShell(in: sessionID, of: model)
      let firstShell = try terminal(in: sessionID, of: model)
      model.focus(firstShell.id)

      let secondShell = try await split(.right, in: sessionID, of: model)
      let thirdShell = try await split(.down, in: sessionID, of: model)

      try await daemon.run(.exit, for: secondShell, in: model)
      try await waitUntilShellIsGone(secondShell.id, from: model)

      XCTAssertEqual(model.selectedSessionID, sessionID)
      XCTAssertEqual(model.focusedShellID, thirdShell.id)
      XCTAssertEqual(model.layout?.shellIDs, [pi.id, firstShell.id, thirdShell.id])
      try await daemon.run(.command, for: firstShell, in: model)
      try await daemon.run(.command, for: thirdShell, in: model)
    }
  }

  func testAttachingAnUnlaidOutSurfaceLeavesTheRunningProgramsSizeAlone() async throws {
    try await withWorkbench { model, daemon in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let shell = try terminal(in: sessionID, of: model)
      try await daemon.run(.unlaidOut, for: shell, in: model)
    }
  }

  func testFreeingASurfaceWithBackpressuredInputDoesNotBlockTheMainThread() async throws {
    try await withWorkbench { model, daemon in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let shell = try terminal(in: sessionID, of: model)
      // The existing finite Session worker bounds a broken surface-free join in its own process.
      try await daemon.run(.backpressure, for: shell, in: model)
      await model.refresh()
      XCTAssertNotNil(model.shell(for: shell.id), "freeing the view never closes the daemon's pane")
    }
  }

  private func backpressuredSurface(_ shell: TerminalShell) async throws {
    let probe = try attach(to: shell)
    defer { probe.close() }
    // The real private shell becomes a program with blocking stdin that never reads it.
    let ready = Data("AXO_BACKPRESSURE_READY".utf8)
    try type("stty raw -echo; printf 'AXO_' && printf 'BACKPRESSURE_READY'; exec /bin/sleep 30\n", into: probe)
    var received = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    let readyDeadline = ContinuousClock.now + .seconds(5)
    while received.range(of: ready) == nil {
      guard ContinuousClock.now < readyDeadline else { throw FixtureFailure(message: "the unread-input fixture never became ready") }
      var poller = pollfd(fd: probe.outputDescriptor, events: Int16(POLLIN), revents: 0)
      guard poll(&poller, 1, 100) > 0 else { continue }
      let count = read(probe.outputDescriptor, &buffer, buffer.count)
      guard count > 0 else { throw FixtureFailure(message: "the unread-input fixture ended") }
      received.append(contentsOf: buffer[..<count])
    }
    let runtime = GhosttyRuntime()
    XCTAssertNil(runtime.errorMessage)
    let (_, view) = runtime.surfaces.presentation(
      for: shell, initialSize: CGSize(width: 800, height: 600), onFocus: {},
      onStatusChange: { _ in }, onSplit: { _ in }, onClose: {})
    let attachDeadline = ContinuousClock.now + .seconds(5)
    while view.surface == nil || view.connection != .connected {
      if let failure = view.connection.failureMessage { throw FixtureFailure(message: failure) }
      guard ContinuousClock.now < attachDeadline else { throw FixtureFailure(message: "the backpressure surface never attached") }
      try await Task.sleep(for: .milliseconds(20))
    }
    let surface = try XCTUnwrap(view.surface)
    let paste = [UInt8](repeating: UInt8(ascii: "x"), count: 128 * 1024)
    paste.withUnsafeBytes { bytes in
      ghostty_surface_text(surface, bytes.baseAddress!.assumingMemoryBound(to: CChar.self), UInt(bytes.count))
    }
    // Let the writer reach the full queue. An old blocking master then strands the join;
    // the outer finite worker fails rather than hanging the developer's XCTest process.
    try await Task.sleep(for: .milliseconds(300))
    let started = ContinuousClock.now
    runtime.reconcileSurfaces(with: [])
    XCTAssertLessThan(ContinuousClock.now - started, .seconds(1))
    XCTAssertNil(view.surface)
    XCTAssertNotEqual(fcntl(probe.ptyDescriptor, F_GETFL) & O_NONBLOCK, 0,
      "the surface must preserve the owner's nonblocking master policy")
  }

  private func unlaidOut(_ shell: TerminalShell) async throws {
    let probe = try attach(to: shell)
    defer { probe.close() }
    var size = winsize(ws_row: 37, ws_col: 101, ws_xpixel: 0, ws_ypixel: 0)
    XCTAssertEqual(ioctl(probe.ptyDescriptor, TIOCSWINSZ, &size), 0)

    let runtime = GhosttyRuntime()
    XCTAssertNil(runtime.errorMessage)
    let (_, view) = runtime.surfaces.presentation(
      for: shell, initialSize: .zero, onFocus: {}, onStatusChange: { _ in }, onSplit: { _ in },
      onClose: {})
    let deadline = ContinuousClock.now + .seconds(5)
    while view.connection != .connected {
      if let failure = view.connection.failureMessage { throw FixtureFailure(message: failure) }
      guard ContinuousClock.now < deadline else { return XCTFail("the surface never attached") }
      try await Task.sleep(for: .milliseconds(20))
    }
    // libghostty adopts the PTY on its I/O thread; give it time to act.
    try await Task.sleep(for: .milliseconds(500))

    func ptySize() -> [UInt16] {
      var observed = winsize()
      XCTAssertEqual(ioctl(probe.ptyDescriptor, TIOCGWINSZ, &observed), 0)
      return [observed.ws_row, observed.ws_col]
    }
    let surface = try XCTUnwrap(view.surface)
    func surfaceGrid() -> [UInt16] {
      let size = ghostty_surface_size(surface)
      return [size.rows, size.columns]
    }
    XCTAssertEqual(ptySize(), [37, 101])

    // Laying the surface out gives the PTY its real grid at once...
    runtime.surfaces.sizeOffscreenSurfaces(
      layouts: [.pane(shell.id)], terminalAreaSize: CGSize(width: 600, height: 400),
      backingScale: 2)
    XCTAssertNotEqual(surfaceGrid(), [37, 101])
    XCTAssertEqual(ptySize(), surfaceGrid())

    // ...and later resizes still flow through libghostty.
    runtime.surfaces.sizeOffscreenSurfaces(
      layouts: [.pane(shell.id)], terminalAreaSize: CGSize(width: 900, height: 700),
      backingScale: 2)
    let resizeDeadline = ContinuousClock.now + .seconds(3)
    while ptySize() != surfaceGrid(), ContinuousClock.now < resizeDeadline {
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTAssertEqual(ptySize(), surfaceGrid())
  }

  /// A surface parses Axod's replay as soon as it exists, before AppKit lays it out. Created at
  /// libghostty's default size, a replay written for the pane's real width soft-wraps and stays
  /// mangled after the reflow: zsh's PROMPT_SP mark (`%`, width-1 spaces, `\r \r`) survived on
  /// every restored shell. Seeded with the pane's layout size, the replay lands as written.
  func testReplayIsParsedAtThePanesWidthNotTheDefaultSurfaceSize() async throws {
    try await withWorkbench { model, daemon in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let shell = try terminal(in: sessionID, of: model)
      try await daemon.run(.replay, for: shell, in: model)
    }
  }

  private func replay(_ shell: TerminalShell) async throws {
    let runtime = GhosttyRuntime()
    XCTAssertNil(runtime.errorMessage)
    // A wide pane: the default 800x600 surface is far narrower.
    runtime.surfaces.sizeOffscreenSurfaces(
      layouts: [.pane(shell.id)], terminalAreaSize: CGSize(width: 1500, height: 700), backingScale: 2)

    @MainActor func present() async throws -> GhosttySurfaceNSView {
      let (_, view) = runtime.surfaces.presentation(
        for: shell, initialSize: .zero, onFocus: {}, onStatusChange: { _ in }, onSplit: { _ in },
        onClose: {})
      let deadline = ContinuousClock.now + .seconds(5)
      while view.connection != .connected || view.surface == nil {
        if let failure = view.connection.failureMessage { throw FixtureFailure(message: failure) }
        guard ContinuousClock.now < deadline else { throw FixtureFailure(message: "the surface never attached") }
        try await Task.sleep(for: .milliseconds(20))
      }
      return view
    }

    // The pane's grid, which the program must have been laid out for.
    let measuring = try await present()
    let columns = ghostty_surface_size(try XCTUnwrap(measuring.surface)).columns
    XCTAssertGreaterThan(columns, 120)
    runtime.reconcileSurfaces(with: [])

    // The program writes zsh's PROMPT_SP sequence for that width while nothing is attached.
    let probe = try TerminalAttachment.open(
      socketPath: try UnixSocketPath(shell.attachSocketPath), shellID: shell.id)
    defer { probe.close() }
    var size = winsize(ws_row: 30, ws_col: columns, ws_xpixel: 0, ws_ypixel: 0)
    XCTAssertEqual(ioctl(probe.ptyDescriptor, TIOCSWINSZ, &size), 0)
    let command =
      "printf '\\033[H\\033[2J\\033[7m%%\\033[0m%\(Int(columns) - 1)s\\r \\r\\033[J; %s' '' READY; cat\n"
    XCTAssertEqual(command.withCString { write(probe.ptyDescriptor, $0, strlen($0)) }, command.utf8.count)
    // Wait until the program has run it (a login shell may still be starting).
    var output = Data()
    let ready = Data("; READY".utf8)
    let outputDeadline = ContinuousClock.now + .seconds(10)
    var buffer = [UInt8](repeating: 0, count: 4096)
    while output.range(of: ready) == nil {
      guard ContinuousClock.now < outputDeadline else { return XCTFail("the command never ran") }
      var poller = pollfd(fd: probe.outputDescriptor, events: Int16(POLLIN), revents: 0)
      guard poll(&poller, 1, 100) > 0 else { continue }
      let count = read(probe.outputDescriptor, &buffer, buffer.count)
      guard count > 0 else { return XCTFail("the attach stream ended") }
      output.append(contentsOf: buffer[..<count])
    }

    // A new surface replays it.
    let view = try await present()
    var screen = view.accessibilityVisibleText()
    let parseDeadline = ContinuousClock.now + .seconds(3)
    while !screen.contains("; READY"), ContinuousClock.now < parseDeadline {
      try await Task.sleep(for: .milliseconds(50))
      screen = view.accessibilityVisibleText()
    }
    let firstLine = screen.split(separator: "\n", omittingEmptySubsequences: false).first ?? ""
    XCTAssertEqual(firstLine.trimmingCharacters(in: .whitespaces), "; READY", "screen: \(screen)")
    XCTAssertFalse(screen.contains("%"), "screen: \(screen)")
  }

  /// A fullscreen animation changes the terminal area every frame. Hidden surfaces must not
  /// follow each frame (a reflow and SIGWINCH per hidden program per frame); they follow once the
  /// geometry settles.
  func testHiddenSurfacesFollowTheWindowOnlyAfterItsGeometrySettles() async throws {
    try await withWorkbench { model, daemon in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let shell = try XCTUnwrap(model.session(for: sessionID)?.shells.first)
      try await daemon.run(.hidden, for: shell, in: model)
    }
  }

  private func hidden(_ shell: TerminalShell) async throws {
    let runtime = GhosttyRuntime()
    XCTAssertNil(runtime.errorMessage)
    let (_, view) = runtime.surfaces.presentation(
      for: shell, initialSize: .zero, onFocus: {}, onStatusChange: { _ in }, onSplit: { _ in },
      onClose: {})
    let deadline = ContinuousClock.now + .seconds(5)
    while view.connection != .connected {
      if let failure = view.connection.failureMessage { throw FixtureFailure(message: failure) }
      guard ContinuousClock.now < deadline else { return XCTFail("the surface never attached") }
      try await Task.sleep(for: .milliseconds(20))
    }
    let surface = try XCTUnwrap(view.surface)
    func surfaceGrid() -> [UInt16] {
      let size = ghostty_surface_size(surface)
      return [size.rows, size.columns]
    }

    // The first geometry applies at once: there is nothing to animate from.
    runtime.surfaces.scheduleOffscreenSizing(
      layouts: [.pane(shell.id)], terminalAreaSize: CGSize(width: 600, height: 400), backingScale: 2)
    let initialGrid = surfaceGrid()

    // An animation: many frames in quick succession leave the hidden grid alone...
    for step in 1...10 {
      runtime.surfaces.scheduleOffscreenSizing(
        layouts: [.pane(shell.id)],
        terminalAreaSize: CGSize(width: 600 + 30 * step, height: 400 + 30 * step), backingScale: 2)
      try await Task.sleep(for: .milliseconds(10))
    }
    XCTAssertEqual(surfaceGrid(), initialGrid)

    // ...and once it settles the hidden surface takes the final size, matching a direct sizing.
    try await Task.sleep(for: TerminalSurfaceRegistry.offscreenSizingSettleDelay + .milliseconds(150))
    let settledGrid = surfaceGrid()
    XCTAssertNotEqual(settledGrid, initialGrid)
    runtime.surfaces.sizeOffscreenSurfaces(
      layouts: [.pane(shell.id)], terminalAreaSize: CGSize(width: 900, height: 700), backingScale: 2)
    XCTAssertEqual(surfaceGrid(), settledGrid)
  }

  /// Times switching Sessions in the real workbench view (SwiftUI + AppKit + libghostty) hosted
  /// in an offscreen window. A benchmark, not a pass/fail bound: read `BENCH` in the test log.
  /// It takes ~5 s, so it runs only when asked:
  /// `bazel test //apple/AxoMac:TerminalWorkbenchE2ETests --test_env=AXO_RUN_BENCHMARKS=1
  /// --test_filter=testBenchmarkSwitchingSessions --test_sharding_strategy=disabled
  /// --test_output=all` (a filtered sharded run fails its empty shards).
  func testBenchmarkSwitchingSessions() async throws {
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["AXO_RUN_BENCHMARKS"] == "1",
      "Benchmarks run only with AXO_RUN_BENCHMARKS=1.")
    try await withWorkbench { model, _ in
      let runtime = GhosttyRuntime()
      try XCTSkipIf(runtime.errorMessage != nil, "libghostty unavailable: \(runtime.errorMessage ?? "")")
      for _ in 0..<7 { await model.createSession() }
      for session in model.sessions {
        model.showSession(session.id)
        await model.split(.right)
      }
      let sessionIDs = model.sessions.map(\.id)
      XCTAssertEqual(sessionIDs.count, 8)

      let suite = "axo-bench-\(UUID().uuidString)"
      let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
      defer { defaults.removePersistentDomain(forName: suite) }
      let root = TerminalWorkbenchView(
        daemon: DaemonController(defaults: defaults), sessions: model,
        isPresentingNewSessionInFolder: .constant(false), daemonIsRunningOverride: true
      ).environment(runtime)
      let window = NSWindow(
        contentRect: CGRect(x: 0, y: 0, width: 1600, height: 1000),
        styleMask: [.titled, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
      window.isReleasedWhenClosed = false
      let host = NSHostingView(rootView: root)
      window.contentView = host
      defer { window.close() }

      @MainActor func settle() {
        host.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        CATransaction.flush()
      }
      // Warm up: show every Session once and let its surfaces attach.
      for id in sessionIDs {
        model.showSession(id)
        settle()
        try await Task.sleep(for: .milliseconds(150))
        settle()
      }

      var samples: [Double] = []
      for round in 0..<5 {
        for id in (round.isMultiple(of: 2) ? sessionIDs : sessionIDs.reversed()) {
          let start = ContinuousClock.now
          model.showSession(id)
          settle()
          let elapsed = ContinuousClock.now - start
          samples.append(Double(elapsed.components.attoseconds) / 1e15 + Double(elapsed.components.seconds) * 1_000)
          try await Task.sleep(for: .milliseconds(20))
        }
      }
      samples.sort()
      let median = samples[samples.count / 2]
      let p90 = samples[samples.count * 9 / 10]
      print("BENCH session_switch_ms n=\(samples.count) p50=\(String(format: "%.1f", median)) p90=\(String(format: "%.1f", p90)) max=\(String(format: "%.1f", samples.last ?? 0))")
    }
  }

  func testRefreshFocusesTheNewestCreatedPane() async throws {
    try await withWorkbench { model, daemon in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let startingShellIDs = Set(try XCTUnwrap(model.session(for: sessionID)?.shells.map(\.id)))
      let socketPath = try UnixSocketPath(daemon.socketPath.path)

      let newestShell = try await AxodConnection.withFreshConnection(to: socketPath) {
        try await $0.createShell(inSession: sessionID)
      }
      await model.refresh()

      XCTAssertEqual(model.focusedShellID, newestShell.id)
      XCTAssertEqual(model.layout?.shellIDs, startingShellIDs.union([newestShell.id]))
    }
  }

  func testPaneHierarchySurvivesWorkbenchModelRecreation() async throws {
    let daemon = try DaemonFixture()
    defer { daemon.stop() }
    let socketPath = try UnixSocketPath(daemon.socketPath.path)
    let defaultsSuite = "axo-terminal-layout-test-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: defaultsSuite))
    defer { defaults.removePersistentDomain(forName: defaultsSuite) }
    let firstModel = TerminalSessionsModel(
      socketPath: socketPath,
      selectedSessionDefaults: defaults
    )
    await firstModel.refresh()
    await firstModel.createSession()
    let sessionID = try XCTUnwrap(firstModel.selectedSessionID)
    let firstShell = try piShell(in: sessionID, of: firstModel)

    await firstModel.split(.right)
    await firstModel.split(.down)
    if case .split(let splitID, _, _, _, _) = firstModel.layout {
      firstModel.resizeSplit(splitID, to: 0.63)
    }
    let expectedLayout = try XCTUnwrap(firstModel.layout)
    XCTAssertEqual(expectedLayout.orderedShellIDs.count, 4, "Pi, its terminal and two splits")
    try await waitUntilLayout(expectedLayout, for: sessionID, at: socketPath)

    let reopenedModel = TerminalSessionsModel(
      socketPath: socketPath,
      selectedSessionDefaults: defaults
    )
    await reopenedModel.refresh()

    XCTAssertEqual(reopenedModel.selectedSessionID, sessionID)
    XCTAssertEqual(reopenedModel.layout, expectedLayout)
    XCTAssertEqual(reopenedModel.layout?.firstShellID, firstShell.id)
  }

  func testClosingASessionStartedBesideAnotherReturnsToIt() async throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("axo-session-focus-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    try await withWorkbench { model, _ in
      await model.createSession(inFolder: directory.path)
      XCTAssertNil(model.sessionCreationError)

      let previousSessionID = try XCTUnwrap(model.selectedSessionID)
      let folder = try XCTUnwrap(model.session(for: previousSessionID)?.folder)
      XCTAssertEqual(
        URL(fileURLWithPath: folder).resolvingSymlinksInPath(), directory.resolvingSymlinksInPath())
      await model.createSessionInCurrentContext()

      let newSessionID = try XCTUnwrap(model.selectedSessionID)
      XCTAssertNotEqual(newSessionID, previousSessionID)
      XCTAssertEqual(model.session(for: newSessionID)?.folder, folder, "beside the selected one")
      let shell = try XCTUnwrap(model.session(for: newSessionID)?.shells.first)

      await model.closeShell(shell.id)

      XCTAssertEqual(model.selectedSessionID, previousSessionID)
      XCTAssertNil(model.errorMessage)
    }
  }

  func testAFolderThatIsGoneIsRefusedAndSaidSo() async throws {
    try await withWorkbench { model, _ in
      let before = model.sessions.map(\.id)
      await model.createSession(inFolder: "/nonexistent/axo-\(UUID().uuidString)")
      XCTAssertNotNil(model.sessionCreationError)
      XCTAssertEqual(model.sessions.map(\.id), before)
    }
  }

  func testNewPiSessionsOpenPiBesideATerminalWithPiFocused() async throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("axo-session-pair-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    try await withWorkbench { model, _ in
      await model.createSession(inFolder: directory.path)
      let firstSessionID = try XCTUnwrap(model.selectedSessionID)
      await model.createSessionInCurrentContext()
      let secondSessionID = try XCTUnwrap(model.selectedSessionID)

      for sessionID in [firstSessionID, secondSessionID] {
        let shells = try XCTUnwrap(model.session(for: sessionID)?.shells)
        let pi = try XCTUnwrap(shells.first(where: \.isPi))
        let terminal = try XCTUnwrap(shells.first { !$0.isPi })
        XCTAssertEqual(shells.count, 2)
        model.showSession(sessionID)
        XCTAssertEqual(model.layout?.orderedShellIDs, [pi.id, terminal.id], "Pi left, terminal right")
      }
      model.showSession(secondSessionID)
      XCTAssertTrue(model.focusedShellID.flatMap { model.shell(for: $0)?.isPi } ?? false)
      XCTAssertNil(model.errorMessage)
    }
  }

  func testPaneNavigationCyclesInLayoutOrder() async throws {
    try await withWorkbench { model, _ in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let pi = try piShell(in: sessionID, of: model)
      let firstShell = try terminal(in: sessionID, of: model)
      model.focus(firstShell.id)

      let secondShell = try await split(.right, in: sessionID, of: model)
      let thirdShell = try await split(.down, in: sessionID, of: model)
      XCTAssertEqual(
        model.layout?.orderedShellIDs, [pi.id, firstShell.id, secondShell.id, thirdShell.id])

      model.focusPreviousPane()
      XCTAssertEqual(model.focusedShellID, secondShell.id)
      model.focusPreviousPane()
      XCTAssertEqual(model.focusedShellID, firstShell.id)
      model.focusPreviousPane()
      XCTAssertEqual(model.focusedShellID, pi.id)
      model.focusPreviousPane()
      XCTAssertEqual(model.focusedShellID, thirdShell.id)
      model.focusNextPane()
      XCTAssertEqual(model.focusedShellID, pi.id)
    }
  }

  func testSessionNavigationCyclesInSessionOrder() async throws {
    try await withWorkbench { model, daemon in
      let firstSessionID = try XCTUnwrap(model.selectedSessionID)
      await model.createSession()
      let secondSessionID = try XCTUnwrap(model.selectedSessionID)
      XCTAssertNotEqual(firstSessionID, secondSessionID)
      let secondSession = try XCTUnwrap(model.session(for: secondSessionID))
      XCTAssertEqual(
        URL(fileURLWithPath: secondSession.folder).resolvingSymlinksInPath(),
        daemon.homeDirectory.resolvingSymlinksInPath(), "a Session nobody placed starts at home")

      model.showNextSession()
      XCTAssertEqual(model.selectedSessionID, firstSessionID)
      model.showNextSession()
      XCTAssertEqual(model.selectedSessionID, secondSessionID)
      model.showPreviousSession()
      XCTAssertEqual(model.selectedSessionID, firstSessionID)
      model.showPreviousSession()
      XCTAssertEqual(model.selectedSessionID, secondSessionID)
    }
  }

  func testSessionNavigationFollowsTheSidebarsOrder() async throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("axo-sidebar-order-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    try await withWorkbench { model, _ in
      let firstHomeID = try XCTUnwrap(model.selectedSessionID)
      await model.createSession(inFolder: directory.path)
      let firstProjectSessionID = try XCTUnwrap(model.selectedSessionID)
      await model.createSessionInCurrentContext()
      let secondProjectSessionID = try XCTUnwrap(model.selectedSessionID)
      await model.createSession()
      let secondHomeID = try XCTUnwrap(model.selectedSessionID)

      // One list, latest activity first, whatever folder each Session is in.
      let ordered = model.sidebarOrderedSessions.map(\.id)
      XCTAssertEqual(
        Set(ordered), [firstHomeID, secondHomeID, firstProjectSessionID, secondProjectSessionID])
      model.showSession(ordered[0])
      model.showNextSession()
      XCTAssertEqual(model.selectedSessionID, ordered[1])
      model.showNextSession()
      XCTAssertEqual(model.selectedSessionID, ordered[2])
      model.showPreviousSession()
      XCTAssertEqual(model.selectedSessionID, ordered[1])
      model.showSession(ordered[0])
      model.showPreviousSession()
      XCTAssertEqual(model.selectedSessionID, ordered[3])
    }
  }

  func testClosingTheLastSessionAsksNothingAndLeavesNone() async throws {
    try await withWorkbench { model, _ in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      XCTAssertEqual(model.sessions.map(\.id), [sessionID])

      await model.requestCloseSession(sessionID)

      XCTAssertNil(model.session(for: sessionID))
      XCTAssertTrue(model.sessions.isEmpty, "nothing replaces it (RFD0038)")
      XCTAssertNil(model.selectedSessionID)
      XCTAssertNil(model.errorMessage)
    }
  }

  func testCommandWClosureCollapsesNestedPaneWithoutKillingSiblings() async throws {
    try await withWorkbench { model, daemon in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let pi = try piShell(in: sessionID, of: model)
      let firstShell = try terminal(in: sessionID, of: model)
      model.focus(firstShell.id)
      let secondShell = try await split(.right, in: sessionID, of: model)
      let thirdShell = try await split(.down, in: sessionID, of: model)
      XCTAssertEqual(model.focusedShellID, thirdShell.id)

      await model.closeShell(try XCTUnwrap(model.focusedShellID))

      XCTAssertEqual(model.layout?.shellIDs, [pi.id, firstShell.id, secondShell.id])
      XCTAssertEqual(model.focusedShellID, secondShell.id)
      try await daemon.run(.command, for: firstShell, in: model)
      try await daemon.run(.command, for: secondShell, in: model)
    }
  }

  func testClosingPiClosesItsSessionAndShowsTheOneBeforeIt() async throws {
    try await withWorkbench { model, daemon in
      let earlierSessionID = try XCTUnwrap(model.selectedSessionID)
      let earlierTerminal = try terminal(in: earlierSessionID, of: model)
      await model.createSession()
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let pi = try piShell(in: sessionID, of: model)

      // Closing Pi closes its Session; nothing opens in its place.
      await model.closeShell(pi.id)
      try await waitUntilSessionIsGone(sessionID, from: model)

      XCTAssertEqual(model.sessions.map(\.id), [earlierSessionID])
      XCTAssertEqual(model.selectedSessionID, earlierSessionID)
      try await daemon.run(.command, for: earlierTerminal, in: model)
    }
  }

  func testExitingUnselectedSessionPaneDoesNotResurrectItOnReturn() async throws {
    try await withWorkbench { model, daemon in
      let firstSessionID = try XCTUnwrap(model.selectedSessionID)
      let pi = try piShell(in: firstSessionID, of: model)
      let firstShell = try terminal(in: firstSessionID, of: model)
      model.focus(firstShell.id)
      let secondShell = try await split(.right, in: firstSessionID, of: model)
      let thirdShell = try await split(.down, in: firstSessionID, of: model)

      await model.createSession()
      let otherSessionID = try XCTUnwrap(model.selectedSessionID)
      XCTAssertNotEqual(otherSessionID, firstSessionID)

      try await daemon.run(.exit, for: secondShell, in: model)
      try await waitUntilShellIsGone(secondShell.id, from: model)
      XCTAssertEqual(model.selectedSessionID, otherSessionID)

      model.showSession(firstSessionID)
      XCTAssertEqual(model.layout?.shellIDs, [pi.id, firstShell.id, thirdShell.id])
      XCTAssertFalse(model.layout?.contains(shellID: secondShell.id) ?? true)
      try await daemon.run(.command, for: firstShell, in: model)
      try await daemon.run(.command, for: thirdShell, in: model)
    }
  }

  func testExitingAllTerminalsInOneSessionLeavesOtherSessionsIntact() async throws {
    try await withWorkbench { model, daemon in
      let originalSessionID = try XCTUnwrap(model.selectedSessionID)
      let originalSession = try XCTUnwrap(model.session(for: originalSessionID))
      let originalLayout = model.layout
      let originalTerminal = try terminal(in: originalSessionID, of: model)

      await model.createSession()
      let otherSessionID = try XCTUnwrap(model.selectedSessionID)
      let otherPi = try piShell(in: otherSessionID, of: model)
      let firstExitedShell = try terminal(in: otherSessionID, of: model)
      model.focus(firstExitedShell.id)
      let lastExitedShell = try await split(.right, in: otherSessionID, of: model)

      try await daemon.run(.exit, for: firstExitedShell, in: model)
      try await waitUntilShellIsGone(firstExitedShell.id, from: model)
      XCTAssertEqual(model.selectedSessionID, otherSessionID)
      try await daemon.run(.exit, for: lastExitedShell, in: model)
      try await waitUntilShellIsGone(lastExitedShell.id, from: model)

      // Pi keeps its Session open once its terminals are gone.
      XCTAssertEqual(model.selectedSessionID, otherSessionID)
      XCTAssertEqual(model.layout, .pane(otherPi.id))
      model.showSession(originalSessionID)
      XCTAssertEqual(model.layout, originalLayout)
      XCTAssertEqual(model.session(for: originalSessionID)?.shells, originalSession.shells)
      try await daemon.run(.command, for: originalTerminal, in: model)
    }
  }

  func testRepeatedNestedShellExitsCollapseOnlyTheirOwnBranches() async throws {
    try await withWorkbench { model, daemon in
      let sessionID = try XCTUnwrap(model.selectedSessionID)
      let pi = try piShell(in: sessionID, of: model)
      let initialShell = try terminal(in: sessionID, of: model)
      model.focus(initialShell.id)

      let secondShell = try await split(.right, in: sessionID, of: model)
      let thirdShell = try await split(.down, in: sessionID, of: model)
      let fourthShell = try await split(.right, in: sessionID, of: model)

      try await daemon.run(.exit, for: thirdShell, in: model)
      try await waitUntilShellIsGone(thirdShell.id, from: model)
      try await daemon.run(.exit, for: secondShell, in: model)
      try await waitUntilShellIsGone(secondShell.id, from: model)

      XCTAssertEqual(model.layout?.shellIDs, [pi.id, initialShell.id, fourthShell.id])
      try await daemon.run(.command, for: initialShell, in: model)
      try await daemon.run(.command, for: fourthShell, in: model)
    }
  }

  private func waitUntilLayout(
    _ expected: TerminalLayout,
    for sessionID: SessionID,
    at socketPath: UnixSocketPath
  ) async throws {
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline {
      let sessions = try await AxodConnection.withFreshConnection(to: socketPath) {
        try await $0.listSessionSnapshot().sessions
      }
      if let storedLayout = sessions.first(where: { $0.id == sessionID })?.layout,
        TerminalLayout(storedLayout) == expected
      {
        return
      }
      try await Task.sleep(for: .milliseconds(50))
    }
    XCTFail("axod did not persist the session pane hierarchy")
  }

  private func withWorkbench(
    _ test: (TerminalSessionsModel, DaemonFixture) async throws -> Void
  ) async throws {
    let daemon = try DaemonFixture()
    defer { daemon.stop() }
    let socketPath = try UnixSocketPath(daemon.socketPath.path)
    let model = TerminalSessionsModel(socketPath: socketPath)
    await model.refresh()
    XCTAssertNil(model.errorMessage)
    if model.sessions.isEmpty { await model.createSession() }
    XCTAssertNotNil(model.selectedSessionID)

    try await test(model, daemon)
  }

  /// The Session's Pi pane; every new Session opens with Pi on the left.
  private func piShell(in sessionID: SessionID, of model: TerminalSessionsModel) throws
    -> TerminalShell
  {
    try XCTUnwrap(model.session(for: sessionID)?.shells.first(where: \.isPi))
  }

  /// The Session's first terminal pane, which opens beside Pi.
  private func terminal(in sessionID: SessionID, of model: TerminalSessionsModel) throws
    -> TerminalShell
  {
    try XCTUnwrap(model.session(for: sessionID)?.shells.first { !$0.isPi })
  }

  /// Splits the focused pane and returns the new one, which takes focus.
  private func split(
    _ direction: TerminalSplitDirection, in sessionID: SessionID, of model: TerminalSessionsModel
  ) async throws -> TerminalShell {
    let before = Set(try XCTUnwrap(model.session(for: sessionID)?.shells.map(\.id)))
    await model.split(direction)
    let created = try XCTUnwrap(
      model.session(for: sessionID)?.shells.first { !before.contains($0.id) })
    XCTAssertEqual(model.focusedShellID, created.id)
    return created
  }

  private func waitUntilShellIsGone(
    _ shellID: ShellID,
    from model: TerminalSessionsModel
  ) async throws {
    let deadline = Date().addingTimeInterval(6)
    while Date() < deadline {
      await model.refresh()
      if !model.sessions.flatMap(\.shells).contains(where: { $0.id == shellID }) {
        return
      }
      try await Task.sleep(for: .milliseconds(100))
    }
    XCTFail("Shell \(shellID) was not reaped within six seconds")
  }

  private func waitUntilSessionIsGone(
    _ sessionID: SessionID,
    from model: TerminalSessionsModel
  ) async throws {
    let deadline = Date().addingTimeInterval(6)
    while Date() < deadline {
      await model.refresh()
      if model.session(for: sessionID) == nil {
        return
      }
      try await Task.sleep(for: .milliseconds(100))
    }
    XCTFail("Session \(sessionID) was not reaped within six seconds")
  }
}

@MainActor
private final class DaemonFixture {
  let executableURL: URL
  let socketPath: URL
  /// The daemon's `HOME`, where a Session nobody placed starts.
  let homeDirectory: URL
  private let root: URL
  private let daemon: Process

  init() throws {
    executableURL = try Self.runfile(named: "AXOD_TEST_BINARY")
    root = URL(fileURLWithPath: "/tmp", isDirectory: true)
      .appendingPathComponent(
        "axo-wb-\(ProcessInfo.processInfo.processIdentifier)-\(UUID().uuidString.prefix(8))",
        isDirectory: true
      )
    socketPath = root.appendingPathComponent("axod.sock")
    let serverDirectory = root.appendingPathComponent("server", isDirectory: true)
    homeDirectory = root.appendingPathComponent("home", isDirectory: true)
    try FileManager.default.createDirectory(
      at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    try FileManager.default.createDirectory(at: serverDirectory, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: homeDirectory, withIntermediateDirectories: true)

    daemon = Process()
    daemon.executableURL = executableURL
    daemon.arguments = [
      "--socket", socketPath.path,
      "--server-dir", serverDirectory.path,
      "--host-credentials", "files",
      "--relay-url", "http://127.0.0.1:9",
    ]
    // Pi panes run the declared inert fixtures, never the developer's Pi or extension.
    var environment = ProcessInfo.processInfo.environment
    environment["HOME"] = homeDirectory.path
    environment["AXO_FIXTURE_ROOT"] = root.path
    environment["AXO_FIXTURE_XCTEST"] = try XCTUnwrap(Bundle.main.executableURL).path
    environment["AXO_PI_EXTENSION_PATH"] = try Self.runfile(
      named: "AXO_PI_EXTENSION_PATH", executable: false
    ).path
    environment["AXO_PI_EXECUTABLE"] = try Self.runfile(named: "AXO_TEST_PI_EXECUTABLE").path
    daemon.environment = environment
    daemon.standardOutput = FileHandle.nullDevice
    daemon.standardError = FileHandle.nullDevice
    try daemon.run()
    try waitForSocket()
  }

  func run(
    _ operation: SessionPTYFixture.Operation, for shell: TerminalShell, in model: TerminalSessionsModel
  ) async throws {
    let owner = try XCTUnwrap(model.sessions.first { $0.shells.contains { $0.id == shell.id } })
    try await run(operation, shell: shell, target: owner.id, from: owner.id)
  }

  func run(
    _ operation: SessionPTYFixture.Operation, shell: TerminalShell, target: SessionID,
    from caller: SessionID
  ) async throws {
    try await SessionPTYFixture(
      operation: operation, socketPath: socketPath.path, session: target, shells: [shell.id]
    ).run(in: caller, root: root)
  }

  func stop() {
    stop(daemon)
    try? FileManager.default.removeItem(at: root)
  }

  private func waitForSocket() throws {
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline {
      if socketAcceptsConnections(atPath: socketPath.path) { return }
      guard daemon.isRunning else {
        let logPath = root.appendingPathComponent("server/stderr.log").path
        let log = (try? String(contentsOfFile: logPath, encoding: .utf8)) ?? "<no server log>"
        throw E2EError.daemonExitedEarly(executableURL.path, daemon.terminationStatus, log)
      }
      Thread.sleep(forTimeInterval: 0.02)
    }
    throw E2EError.daemonTimedOut
  }

  private func stop(_ process: Process) {
    guard process.isRunning else { return }
    process.terminate()
    let gracefulDeadline = Date().addingTimeInterval(2)
    while process.isRunning && Date() < gracefulDeadline {
      Thread.sleep(forTimeInterval: 0.02)
    }
    guard process.isRunning else { return }
    _ = Darwin.kill(process.processIdentifier, SIGKILL)
    let killDeadline = Date().addingTimeInterval(2)
    while process.isRunning && Date() < killDeadline {
      Thread.sleep(forTimeInterval: 0.02)
    }
  }

  private static func runfile(named variable: String, executable: Bool = true) throws -> URL {
    guard let relativePath = ProcessInfo.processInfo.environment[variable] else {
      throw E2EError.missingRunfile(variable)
    }
    let fileManager = FileManager.default
    var candidates = [URL(fileURLWithPath: relativePath)]
    if let root = ProcessInfo.processInfo.environment["RUNFILES_DIR"]
      ?? ProcessInfo.processInfo.environment["TEST_SRCDIR"]
    {
      let runfiles = URL(fileURLWithPath: root, isDirectory: true)
      candidates.append(runfiles.appendingPathComponent(relativePath))
      if let workspace = ProcessInfo.processInfo.environment["TEST_WORKSPACE"] {
        candidates.append(
          runfiles.appendingPathComponent(workspace).appendingPathComponent(relativePath))
      }
      candidates.append(
        runfiles.appendingPathComponent("_main").appendingPathComponent(relativePath))
    }
    guard
      let file = candidates.first(where: {
        executable
          ? fileManager.isExecutableFile(atPath: $0.path)
          : fileManager.fileExists(atPath: $0.path)
      })
    else {
      throw E2EError.runfileNotFound(relativePath)
    }
    return file
  }
}

private enum E2EError: Error, LocalizedError {
  case missingRunfile(String)
  case runfileNotFound(String)
  case daemonExitedEarly(String, Int32, String)
  case daemonTimedOut
  case inputFailed(String)

  var errorDescription: String? {
    switch self {
    case .missingRunfile(let name): "Missing Bazel runfile environment variable \(name)."
    case .runfileNotFound(let path): "Could not find executable Bazel runfile \(path)."
    case .daemonExitedEarly(let path, let status, let log):
      "The isolated axod process at \(path) exited with status \(status) before creating its socket. Log: \(log)"
    case .daemonTimedOut: "The isolated axod process did not create its socket within five seconds."
    case .inputFailed(let why): "Typing into the shell's PTY failed: \(why)."
    }
  }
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
