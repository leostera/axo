import AxoProtocol
import AxoSearch
import Foundation

/// Repeated project qualifiers form a union. The quoted name "none" is a real project,
/// while the unquoted word means sessions without a project.
public struct SessionQuery: Sendable {
  private let projectNames: Set<String?>
  private let words: SearchQuery
  let searchWords: [String]

  public init(_ text: String) {
    var names = Set<String?>()
    let text = text.lowercased().replacing(
      #/(?:^|\s)project:(?:["“]([^"”]+)["”]|(\S+))/#) { match in
        if let quoted = match.1 {
          names.insert(String(quoted))
        } else if let plain = match.2 {
          names.insert(plain == "none" ? nil : String(plain))
        }
        return " "
      }
    projectNames = names
    words = SearchQuery(text)
    searchWords = text.split(whereSeparator: \.isWhitespace).map(String.init)
  }

  public var hasProjectFilter: Bool { !projectNames.isEmpty }
  func includes(_ name: String?) -> Bool {
    !hasProjectFilter || projectNames.contains(name?.lowercased())
  }

  public func projects(in items: [AccountProject]) -> [AccountProject] {
    let filtered = items.filter { includes($0.name) }
    guard !words.isEmpty else { return filtered }
    return SearchIndex(filtered) { SearchDocument(title: $0.name) }.search(words).map(\.item)
  }

  /// Membership is keyed by host as well as session. Unknown membership cannot satisfy
  /// project:none or the standalone directory before the first snapshot arrives.
  public func matches(
    in entries: [ChatMenuEntry], projectsLoaded: Bool, standalone: Bool = false,
    project: (ProjectSession) -> AccountProject?
  ) -> [ChatMenuEntry] {
    guard projectsLoaded || !(hasProjectFilter || standalone) else { return [] }
    let filtered = entries.filter { entry in
      let name = project(entry.projectRef)?.name
      return (hasProjectFilter || !standalone || name == nil) && includes(name)
    }
    guard !words.isEmpty else { return filtered }
    return SearchIndex(filtered) { entry in
      let keywords = [project(entry.projectRef)?.name, entry.host.label, entry.session.agent?.displayName, entry.session.sessionId.rawValue]
      return SearchDocument(title: entry.session.displayName, subtitle: entry.session.folderName ?? "",
                            keywords: keywords.compactMap { $0 })
    }.search(words)
      .sorted {
        if $0.match.score != $1.match.score { return $0.match.score > $1.match.score }
        return ChatMenu.isMoreRecent($0.item, than: $1.item)
      }
      .map(\.item)
  }
}

public enum ChatSearch {
  public static func matches(
    _ query: String, hosts: [RemoteHost], sessionsOf: (RemoteHost) -> [RemoteSession],
    projectsLoaded: Bool = true, project: (ProjectSession) -> AccountProject? = { _ in nil }
  ) -> [ChatMenuEntry] {
    let entries = ChatMenu.recent(hosts: hosts, sessionsOf: sessionsOf)
    return SessionQuery(query).matches(in: entries, projectsLoaded: projectsLoaded, project: project)
  }
}
