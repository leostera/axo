import AxoProtocol
import Foundation

/// Fuzzy matches can be offered, but never silently pick a destination.
/// Speech is a draft, never permission to send a prompt or answer a question.
struct BubbleRoute: Equatable {
  enum Destination: Equatable {
    case open(SessionID)
    case create
    case choose
  }

  let destination: Destination
  let matches: [SessionID]
  let draft: String

  init(_ input: String, sessions: [TerminalSession]) {
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    let command = Self.words(text)
    let create = #/^(?:(?:start|create|open) )?(?:a )?new (?:session|chat)(?: |$)/#
    if let prefix = command.prefixMatch(of: create) {
      destination = .create
      matches = []
      draft = prefix.range.upperBound == command.endIndex ? "" : Self.afterNewSession(text)
      return
    }
    let open = #/^(?:(?:please )?(?:open|resume|find|bring up|go to|switch to|show me|show)(?: |$))(?:my |the )?(?:session (?:about |for |called |named )?(?:the )?)?/#
    let isLookup = command.prefixMatch(of: open) != nil
    var query = command.replacing(open, with: "")
    if isLookup { query = query.replacing(#/ (?:session|chat)$/#, with: "") }
    if query.isEmpty {
      destination = .choose
      matches = sessions.map(\.id)
      draft = ""
      return
    }
    let terms = Set(query.split(separator: " "))
    var exact: [SessionID] = []
    var related: [SessionID] = []
    for session in sessions {
      let title = Self.words(session.displayName)
      let folder = Self.words(session.folderName)
      if title == query { exact.append(session.id) }
      if terms.isSubset(of: (title + " " + folder).split(separator: " ")) { related.append(session.id) }
    }
    let strong = exact.isEmpty ? related : exact
    if !strong.isEmpty {
      destination = strong.count == 1 ? .open(strong[0]) : .choose
      matches = strong
      draft = ""
      return
    }
    matches = QuickOpenItem.results(for: sessions, query: query).compactMap { row in
      if case .session(let session) = row { return session.id }
      return nil
    }
    destination = !isLookup && matches.isEmpty ? .create : .choose
    draft = isLookup ? "" : text
  }

  private static func words(_ text: String) -> String {
    text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
      .components(separatedBy: CharacterSet.alphanumerics.inverted)
      .filter { !$0.isEmpty }.joined(separator: " ")
  }

  private static func afterNewSession(_ text: String) -> String {
    guard let end = text.range(of: #"(?i)\bnew\s+(?:session|chat)\b[\s,:.\-]*"#, options: .regularExpression)?.upperBound
    else { return text }
    return String(text[end...])
  }
}
