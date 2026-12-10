import AppKit
import Darwin

/// Brings forward the terminal window already showing a Session, instead of opening another.
///
/// Axod knows which `axo` processes are attached to a Session (`axo.terminal.clients`); the
/// window belongs to the nearest ancestor of one that is a running application: Ghostty for
/// windows Axo opened (one instance each, so the instance is the window) and for `axo attach`
/// typed into any terminal app.
@MainActor
enum TerminalFocus {
  /// How far up a process's ancestry an application is looked for. A terminal, a login shell
  /// and a shell or two is typical.
  static let maxAncestry = 16

  /// The application owning `process`: the nearest ancestor (or itself) that `application`
  /// recognizes, never past launchd.
  static func application<App>(
    owning process: pid_t,
    parent: (pid_t) -> pid_t? = TerminalFocus.parent(of:),
    application: (pid_t) -> App?
  ) -> App? {
    var current = process
    for _ in 0..<maxAncestry {
      guard current > 1 else { return nil }
      if let app = application(current) { return app }
      guard let next = parent(current), next != current else { return nil }
      current = next
    }
    return nil
  }

  /// Activates the application of the most recently attached of `processes`; false if none
  /// has one (the caller opens a new terminal).
  static func bringForward(_ processes: [pid_t]) -> Bool {
    for process in processes.reversed() {
      guard
        let app = application(owning: process, application: terminalApplication(_:)),
        !app.isTerminated
      else { continue }
      app.unhide()
      if app.activate(from: .current, options: [.activateAllWindows]) { return true }
    }
    return false
  }

  /// A running app with a user interface, other than Axo itself.
  private static func terminalApplication(_ pid: pid_t) -> NSRunningApplication? {
    guard pid != getpid(), let app = NSRunningApplication(processIdentifier: pid),
      app.activationPolicy == .regular
    else { return nil }
    return app
  }

  /// The parent of `pid`, if it is still running.
  static func parent(of pid: pid_t) -> pid_t? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&name, u_int(name.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
    return info.kp_eproc.e_ppid
  }
}
