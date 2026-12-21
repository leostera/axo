import AxoProtocol
import Foundation

/// Separate the decision from supporting detail without summarizing away approval scope.
public struct ApprovalCopy: Equatable, Sendable {
  public let headline: String
  public let detail: String?

  public init(_ message: String, title: String? = nil) {
    if let title, !title.isEmpty {
      headline = title
      detail = message.isEmpty ? nil : message
      return
    }
    guard let delimiter = message.firstIndex(where: { $0 == "?" || $0 == "\n" }) else {
      headline = message
      detail = nil
      return
    }
    let end = message.index(after: delimiter)
    headline = String(message[..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
    let remaining = String(message[end...]).trimmingCharacters(in: .whitespacesAndNewlines)
    detail = remaining.isEmpty ? nil : remaining
  }
}

/// Shared pending-request ordering and copy. Completed requests never become actionable inbox cards.
public enum RequestPresentation {
  public static func pending(_ questions: [AskedQuestion], now: Int64) -> [AskedQuestion] {
    questions.filter { $0.elicitation.expiresAt > now }.sorted {
      if $0.elicitation.createdAt != $1.elicitation.createdAt {
        return $0.elicitation.createdAt < $1.elicitation.createdAt
      }
      return $0.id < $1.id
    }
  }

  public static func heading(for request: Elicitation, inline: Bool = false) -> String {
    switch request.kind {
    case .confirm:
      if inline { return request.askedBy == .computerUse ? "Mac action · approval required" : "Approval required" }
      return request.askedBy == .computerUse ? "Axo asks before acting on your Mac" : "The agent asks you"
    case .input: return "Axo asks you to sign in on your Mac"
    case .form: return request.title.flatMap { $0.isEmpty ? nil : $0 } ?? "The agent requests details"
    case .url: return request.title.flatMap { $0.isEmpty ? nil : $0 } ?? "External action required"
    }
  }

  /// Only the destination origin belongs in the card, never a URL's token-bearing path/query.
  public static func urlOrigin(_ url: URL) -> String {
    guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return "" }
    let port = url.port.flatMap { ($0 == 443 && scheme == "https") || ($0 == 80 && scheme == "http") ? nil : ":\($0)" } ?? ""
    return "\(scheme)://\(host)\(port)"
  }

  public static func origin(host: String?, conversation: String?) -> String {
    "\(host ?? "Mac") · \(conversation ?? "New chat")"
  }
}
