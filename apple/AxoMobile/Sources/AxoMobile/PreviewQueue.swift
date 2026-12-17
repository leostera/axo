#if DEBUG && targetEnvironment(simulator)
  import Foundation

  /// The simulator's preview account holds follow-ups indefinitely for the composer controls.
  struct PreviewQueue {
    private var revision = 0
    private var items: [[String: Any]] = []

    mutating func respond(_ request: [String: Any]) -> String? {
      guard let op = request["op"] as? String else { return nil }
      if op != "list" {
        guard request["revision"] as? Int == revision, let id = request["id"] as? String else { return nil }
        if op == "enqueue" {
          var item = request.filter { ["id", "text", "attachments", "skill"].contains($0.key) }
          item["editing"] = false
          item["state"] = "queued"
          item["delivery"] = "followUp"
          items.append(item)
        } else {
          guard let index = items.firstIndex(where: { $0["id"] as? String == id }) else { return nil }
          switch op {
          case "delete", "steer": items.remove(at: index)
          case "edit", "cancel": items[index]["editing"] = op == "edit"
          case "save":
            items[index]["editing"] = false
            items[index]["text"] = request["text"]
          case "move":
            let moved = items.remove(at: index)
            let target = request["beforeId"] as? String
            let before = items.firstIndex { $0["id"] as? String == target } ?? items.count
            items.insert(moved, at: before)
          default: return nil
          }
        }
        revision += 1
      }
      let snapshot: [String: Any] = ["revision": revision, "items": items]
      return (try? JSONSerialization.data(withJSONObject: snapshot)).map { String(decoding: $0, as: UTF8.self) }
    }
  }
#endif
