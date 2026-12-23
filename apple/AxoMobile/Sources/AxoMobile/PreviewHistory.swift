#if DEBUG && targetEnvironment(simulator)
import AxoProtocol
import Foundation

/// Owned, paginated simulator history. Gates let UI tests finish their gesture before a page
/// arrives, without replacing the real history parser, retained feed or collection view.
final class PreviewHistory: @unchecked Sendable {
  static let shared = PreviewHistory()
  static let enabled = ProcessInfo.processInfo.environment["AXO_PHONE_PREVIEW_HISTORY"] == "1"
  private let lock = NSLock()
  private var requests = 0
  private let gate = ProcessInfo.processInfo.environment["AXO_PHONE_PREVIEW_HISTORY_GATE"]

  static let messages: [String] = (1...48).map { number in
    let lines = (0..<(number % 4 + 1)).map { "History message \(number), line \($0 + 1): keep this reading position." }
    return #"{"role":"assistant","content":"\#(lines.joined(separator: "\\n\\n"))"}"#
  }

  func opened(_ session: SessionID) -> String? {
    guard Self.enabled, session == PreviewFixture.sessionID(2) else { return nil }
    return try? page(37...48, opening: true)
  }

  func older(_ params: [String: Any]?) async -> String? {
    guard Self.enabled, params?["sessionId"] as? String == PreviewFixture.sessionID(2).rawValue,
      let before = params?["before"] as? Int, before > 1, before <= 48 else { return nil }
    let request = lock.withLock { requests += 1; return requests }
    if let gate {
      try? Data(String(request).utf8).write(to: URL(fileURLWithPath: gate + "-requests"), options: .atomic)
      let release = gate + "-\(request)"
      // Bounded even if a test fails or is cancelled. No live account or device is involved.
      for _ in 0..<600 {
        if FileManager.default.fileExists(atPath: release) { break }
        do { try await Task.sleep(for: .milliseconds(50)) } catch { return nil }
      }
      guard FileManager.default.fileExists(atPath: release) else { return nil }
    }
    return try? page(max(1, before - 12)...(before - 1))
  }

  private func page(_ range: ClosedRange<Int>, opening: Bool = false) throws -> String {
    let records: [[String: Any]] = range.map { cursor in
      let line = #"{"type":"message","id":"e\#(cursor)","message":\#(Self.messages[cursor - 1])}"#
      return ["cursor": cursor, "id": "e\(cursor)", "format": "pi/3", "line": line,
        "hash": "sha256:" + String(repeating: "0", count: 64)]
    }
    var fields: [String: Any] = ["epoch": 1, "records": records,
      "older": range.lowerBound > 1 ? range.lowerBound as Any : NSNull()]
    if opening { fields["cursor"] = range.upperBound; fields["progress"] = [] as [String] }
    return String(decoding: try JSONSerialization.data(withJSONObject: fields), as: UTF8.self)
  }
}
#endif
