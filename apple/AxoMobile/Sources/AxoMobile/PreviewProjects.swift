#if DEBUG && targetEnvironment(simulator)
import Foundation

/// In-memory account fixture for the simulator's built-in preview channel.
struct PreviewProjects {
  private var created = Set<String>()

  init() {
    guard ProcessInfo.processInfo.environment["AXO_PHONE_PREVIEW_COORDINATOR"] == "1" else { return }
    let members = [2, 3].map { number in
      ["hostId": PreviewFixture.studio.uuidString.lowercased(), "sessionId": PreviewFixture.sessionID(number).rawValue]
    }
    projects = [["id": UUID().uuidString.lowercased(), "name": "Axo", "pinned": true, "archived": false,
                 "icon": "orbit", "instructions": "Review the sidebar on iPad.", "sessions": members, "coordinator": members[0]]]
  }

  mutating func createSession(_ params: [String: Any]?) -> String? {
    guard ProcessInfo.processInfo.environment["AXO_PHONE_PREVIEW_PROJECTS"] == "1",
      let target = params?["target"] as? [String: Any], let host = target["hostId"] as? String else { return nil }
    let id = PreviewFixture.sessionID(901 + created.count).rawValue
    created.insert(id)
    return #"{"session":{"hostId":"\#(host)","sessionId":"\#(id)","name":"Project chat \#(created.count)","hasAgent":true,"agent":"pi","shells":[],"updatedAt":"2026-10-16T00:00:00Z"}}"#
  }

  func acceptsPrompt(_ params: [String: Any]?) -> Bool {
    guard let id = params?["sessionId"] as? String else { return false }
    return created.contains(id)
  }

  var revision = 0
  var projects = [[String: Any]]()

  func usage(_ params: [String: Any]) -> String? {
    guard params["revision"] as? Int == revision,
      let refs = params["sessions"] as? [[String: String]] else { return nil }
    let rows = refs.map { ref -> [String: Any] in
      let totals: [String: Any] = [
        "head": 8, "through": 8, "messages": 4, "assistantMessages": 2, "toolCalls": 2,
        "meteredMessages": 2, "pricedMessages": 2, "costUSD": 0.012,
        "input": 420, "output": 160, "cacheRead": 600, "cacheWrite": 20, "totalTokens": 1200,
      ]
      var row: [String: Any] = ref
      row["inherited"] = 0
      row["usage"] = totals
      return row
    }
    let result: [String: Any] = ["revision": revision, "rows": rows]
    return try? String(decoding: JSONSerialization.data(withJSONObject: result), as: UTF8.self)
  }

  mutating func respond(_ params: [String: Any]) -> String? {
    guard let op = params["op"] as? String else { return nil }
    if op != "list" {
      guard params["revision"] as? Int == revision else { return nil }
      let id = params["id"] as? String
      let refs = params["sessions"] as? [[String: String]] ?? []
      if op == "create" {
        var project = params
        project["archived"] = false
        projects.append(project)
      } else if op == "promote" {
        guard let index = projects.firstIndex(where: { $0["id"] as? String == id }),
          projects[index]["archived"] as? Bool == false, refs.count == 1, let lead = refs.first,
          let members = projects[index]["sessions"] as? [[String: String]], members.contains(lead) else { return nil }
        projects[index]["coordinator"] = lead
      } else if op == "update", let index = projects.firstIndex(where: { $0["id"] as? String == id }) {
        projects[index].merge(params) { _, next in next }
      } else {
        for index in projects.indices {
          var members = projects[index]["sessions"] as? [[String: String]] ?? []
          members.removeAll { refs.contains($0) }
          if projects[index]["id"] as? String == id {
            members.append(contentsOf: refs)
            if op == "coordinate" { projects[index]["coordinator"] = refs.first }
          }
          projects[index]["sessions"] = members
        }
      }
      revision += 1
    }
    let result: [String: Any] = ["revision": revision, "projects": projects]
    return try? String(decoding: JSONSerialization.data(withJSONObject: result), as: UTF8.self)
  }
}
#endif
