import AxoProtocol
import Foundation

/// One finite job for a Pi fixture, not a terminal or RPC proxy. The worker opens
/// axod's real attach socket from the process tree the daemon started for this Session.
struct SessionPTYFixture: Codable {
  enum Operation: String, Codable {
    case app, exit, command, unlaidOut, replay, hidden, reject, backpressure
  }

  static let success = "AXO_SESSION_PTY_FIXTURE_OK"
  let operation: Operation
  let socketPath: String
  let session: SessionID
  let shells: [ShellID]

  static func request() throws -> Self? {
    guard let path = ProcessInfo.processInfo.environment["AXO_FIXTURE_REQUEST"] else { return nil }
    return try JSONDecoder().decode(Self.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
  }

  func run(in owner: SessionID, root: URL) async throws {
    let job = root.appendingPathComponent(owner.rawValue)
    let status = job.appendingPathExtension("status")
    let log = job.appendingPathExtension("log")
    if FileManager.default.fileExists(atPath: status.path) {
      try FileManager.default.removeItem(at: status)
    }
    try JSONEncoder().encode(self).write(to: job.appendingPathExtension("request"), options: .atomic)
    let deadline = ContinuousClock.now + .seconds(25)
    while !FileManager.default.fileExists(atPath: status.path) {
      guard ContinuousClock.now < deadline else { throw failure(log, reason: "timed out") }
      try await Task.sleep(for: .milliseconds(30))
    }
    let exit = try String(contentsOf: status, encoding: .utf8)
    let output = try String(contentsOf: log, encoding: .utf8)
    guard exit == "0\n", output.contains(Self.success) else {
      throw failure(log, reason: "exited with status \(exit.trimmingCharacters(in: .whitespacesAndNewlines))")
    }
  }

  private func failure(_ log: URL, reason: String) -> FixtureFailure {
    FixtureFailure(message: "Session PTY fixture (\(operation.rawValue)) \(reason):\n\((try? String(contentsOf: log, encoding: .utf8)) ?? "<no worker log>")")
  }
}

struct FixtureFailure: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}
