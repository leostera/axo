#if DEBUG && targetEnvironment(simulator)
import AxoProtocol
import Foundation

/// Only the branch UI tests opt in. The two live entries reuse chats in PreviewFixture.listing.
struct PreviewBranches {
  private let host = PreviewFixture.studio.uuidString.lowercased()
  private var revision = 1
  private var entries: [[String: Any]] = []
  private var transcripts: [String: [String]] = [:]
  private let hash = "sha256:" + String(repeating: "0", count: 64)

  init() {
    guard ProcessInfo.processInfo.environment["AXO_PHONE_PREVIEW_BRANCHES"] == "1" else { return }
    let live = PreviewFixture.sessionID(6).rawValue
    let fork = PreviewFixture.sessionID(7).rawValue
    let saved = PreviewFixture.sessionID(806).rawValue
    let question = "Plan the next release"
    transcripts[live] = [question, "Check the app on a phone first."]
    // A branch link should land at its split even when the tip is several screens away.
    transcripts[fork] = [question, "Start with the release notes."] + (1...16).flatMap {
      ["Check step \($0)", "Completed step \($0)."]
    }
    transcripts[saved] = ["Earlier release plan", "Use the old schedule."]
    entries = [
      ["hostId": host, "sessionId": live, "branchId": live, "name": "Plan the week", "createdAt": 1],
      ["hostId": host, "sessionId": fork, "branchId": fork, "name": "Draft the release notes", "createdAt": 2,
       "parent": ["hostId": host, "sessionId": live, "cursor": 1]],
      ["hostId": host, "sessionId": saved, "branchId": live, "name": "Plan the week", "createdAt": 3,
       "version": "edit", "keep": 0, "saved": ["epoch": 1, "cursor": 2, "hash": hash]],
    ]
  }

  func opened(_ session: SessionID) -> String? {
    guard let text = transcripts[session.rawValue] else { return nil }
    let records: [[String: Any]] = text.enumerated().map { index, words in
      let id = "e\(index + 1)"
      let message = ["role": index.isMultiple(of: 2) ? "user" : "assistant", "content": words]
      let line = json(["type": "message", "id": id, "message": message])
      return ["cursor": index + 1, "id": id, "format": "pi/3", "line": line, "hash": hash]
    }
    return json(["epoch": 1, "records": records, "cursor": records.count, "older": NSNull(), "progress": []])
  }

  mutating func respond(_ params: [String: Any]) -> String? {
    guard let op = params["op"] as? String, let id = params["sessionId"] as? String else { return nil }
    guard let text = transcripts[id], params["hostId"] as? String == host else {
      return op == "list" ? #"{"revision":0,"entries":[]}"# : nil
    }
    if op == "list" { return json(["revision": revision, "entries": entries]) }
    guard op == "fork", params["revision"] as? Int == revision, params["epoch"] as? Int == 1,
      params["head"] as? Int == text.count, let name = params["name"] as? String,
      let point = params["at"] as? [String: Any], point["hash"] as? String == hash,
      let cursor = point["cursor"] as? Int, (1...text.count).contains(cursor) else { return nil }
    revision += 1
    let fork = PreviewFixture.sessionID(810 + revision).rawValue
    transcripts[fork] = Array(text.prefix(cursor))
    entries.append(["hostId": host, "sessionId": fork, "branchId": fork, "name": name, "createdAt": 3 + revision,
      "parent": ["hostId": host, "sessionId": id, "cursor": cursor]])
    return json(["revision": revision, "entries": entries, "opened": ["hostId": host, "sessionId": fork]])
  }

  private func json(_ fields: [String: Any]) -> String {
    String(decoding: try! JSONSerialization.data(withJSONObject: fields), as: UTF8.self)
  }
}
#endif
