import AxoProtocol
import Foundation

/// The conversation's rows, top to bottom, as one list: what is recorded, the person's messages on
/// their way, and the reply being written.
///
/// Messages only ever append: each row keeps its place as the conversation goes on. A message sent
/// while the agent was idle starts the next reply, so it shows above that reply's first words
/// (which may reach the phone before its record does); one sent while the agent was busy waits
/// behind the reply being written, so it shows below it. A pending message and its record share a
/// key, so it does not move, or vanish from under the reader, when the record arrives.
///
/// What the log holds as queued (RFD0033) waits where it was sent: after the reply that was being
/// written then (its `at`), with what the run writes later below it, rather than sinking below
/// every new reply. Until that reply is recorded it has no place yet, and is the newest thing.
public enum ConversationRow: Identifiable, Equatable, Sendable {
  case message(ConversationReveal.Shown)
  case pending(HostWorkbenchModel.PendingPrompt)
  case queued(QueuedPrompt)

  public var id: String {
    switch self {
    case .message(let shown): shown.id
    case .pending(let prompt): prompt.key
    case .queued(let prompt): prompt.key
    }
  }

  /// A host receipt replaces the optimistic pending item under the same command ID.
  /// The phone presents these on its queue shelf. Watch still renders them inline.
  public var queuedPrompt: QueuedPrompt? {
    switch self {
    case .queued(let prompt): return prompt
    case .pending(let prompt) where prompt.state == .queued:
      return QueuedPrompt(commandId: prompt.id.uuidString.lowercased(), delivery: prompt.delivery,
        text: prompt.text, attachments: prompt.attachments.map(\.name))
    default: return nil
    }
  }

  /// `shown` is the conversation's messages in order, then the reply being written; it may stop
  /// short of them all (a reply still being let out holds back what follows it).
  public static func rows(
    shown: [ConversationReveal.Shown], pending: [HostWorkbenchModel.PendingPrompt], queued: [QueuedPrompt] = []
  ) -> [ConversationRow] {
    let recordedKeys = Set(shown.map(\.id))
    let queued = queued.filter { !recordedKeys.contains($0.key) }
    let held = recordedKeys.union(queued.map(\.key))
    let waiting = pending.filter { !held.contains($0.key) }
    let anchored = queued.filter { $0.at != nil }.sorted { $0.at! < $1.at! }
    var rows: [ConversationRow] = []
    var next = anchored.startIndex
    var startedReply = false
    for (index, message) in shown.enumerated() {
      if message.isLive, !startedReply {
        // A message sent while idle starts the reply being written: above its first words.
        rows += waiting.filter { !$0.behindReply }.map(Self.pending)
        startedReply = true
      }
      while next < anchored.endIndex, anchored[next].at! <= index {
        rows.append(.queued(anchored[next]))
        next += 1
      }
      rows.append(.message(message))
    }
    if !startedReply { rows += waiting.filter { !$0.behindReply }.map(Self.pending) }
    rows += anchored[next...].map(Self.queued)
    return rows
      + queued.filter { $0.at == nil }.map(Self.queued)
      + waiting.filter(\.behindReply).map(Self.pending)
  }
}


/// Full-detail Chat info copy, deliberately separate from single-line navigation previews.
public enum ConversationInfo {
  public struct ContextRow: Equatable, Sendable {
    public let label: String
    public let text: String
  }

  public static func context(_ session: RemoteSession) -> [ContextRow] {
    [("Purpose", session.purpose), ("Current status", session.statusText)].compactMap { label, value in
      guard let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
      return ContextRow(label: label, text: text)
    }
  }

  public static func hostLabel(_ host: RemoteHost?) -> String {
    host.map(HostPresentation.isKnownMac) == true ? "Mac" : "Host"
  }

  /// Match Web/fleet's service names, including normalization, reserved names and collisions.
  /// A host UUID is a valid qualifier when the directory has not supplied its name.
  public static func agentID(hostID: UUID, sessionID: SessionID, hosts: [RemoteHost]) -> String {
    var taken: Set<String> = ["self"]
    for host in hosts.sorted(by: { $0.hostId.uuidString < $1.hostId.uuidString }) {
      let slug = host.label.decomposedStringWithCompatibilityMapping.lowercased()
        .replacingOccurrences(of: "[^a-z0-9]+", with: "_", options: .regularExpression)
        .trimmingCharacters(in: CharacterSet(charactersIn: "_"))
      let short = String(slug.prefix(48))
      let base = short.isEmpty ? "mac" : short.first?.isNumber == true ? "mac_" + short : short
      var name = base
      var suffix = 2
      while taken.contains(name) {
        name = "\(base)_\(suffix)"
        suffix += 1
      }
      taken.insert(name)
      if host.hostId == hostID { return "\(name):\(sessionID.rawValue)" }
    }
    return "\(hostID.uuidString.lowercased()):\(sessionID.rawValue)"
  }
}
