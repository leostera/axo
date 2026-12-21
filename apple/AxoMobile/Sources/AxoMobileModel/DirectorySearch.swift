import AxoProtocol
import Foundation
import FuzzyMatch

/// Search owns its corpus on a separate executor. Queries never capture/copy the main-actor
/// directory, normalize 10k documents again, or publish an unbounded result list.
public actor DirectorySearch {
  public struct Options: Equatable, Sendable {
    public enum State: Sendable { case all, working, waiting, ready, starting, stopped, offline, unknown }
    public enum Scope: Sendable { case all, pinned, active, earlier, unread }
    public enum Order: Sendable { case relevance, workingFirst, activity, created, name }
    public var host: UUID?
    public var session: ProjectSession?
    public var agent: CodingAgent?
    public var unknownAgent = false
    public var state = State.all
    public var scope = Scope.all
    public var order = Order.relevance
    public var pins = ChatPins()
    public var seen = ChatSeen(baseline: 0)
    public var now: Int64 = 0
    public var activeWindow: Int64 = 180
    public var keepingActive: ProjectSession?
    public var running: ProjectSession?
    public var excludingProject: UUID?
    public var excludeCoordinators = false
    public var workspaceGroup: SessionDirectory.WorkspaceGroup?
    public init() {}
  }
  struct Record: Sendable {
    let entry: ChatMenuEntry
    var title: String
    var fields: [String]
    let workspaceFields: [String]
    var projectName: String?
    let projectID: UUID?
    let activity: TimeInterval
    let pending: Bool
    let running: Bool
    let coordinator: Bool
    var sortName = ""
    let sortTitle: String
    var titleBytes: [UInt8] = []
    var fieldBytes: [[UInt8]] = []
    var workspaceBytes: [[UInt8]] = []
    init(_ entry: ChatMenuEntry, project: AccountProject?, pending: Bool = false, running: Bool = false) {
      self.pending = pending
      self.running = running
      coordinator = project?.coordinator == entry.projectRef
      self.entry = entry
      title = entry.session.displayName
      sortTitle = String(entry.session.displayName.drop(while: { $0.isWhitespace }))
      fields = [entry.session.folderName, entry.host.label, entry.session.agent?.displayName,
                entry.session.sessionId.rawValue, project?.name].compactMap { $0 }
      let state = MobileSessionActivity(entry: entry, pending: pending, running: running)
      workspaceFields = [state.needsAttention ? "Needs you" : state.working ? "Working" : "Idle",
                         coordinator ? "Coordinator" : ""]
      projectName = project?.name
      projectID = project?.id
      activity = ChatMenu.activity(entry.session).timeIntervalSince1970
    }
    static func normalize(_ text: String) -> String {
      text.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
    }
  }
  public struct SessionResults: Sendable {
    public let entries: [ChatMenuEntry]
    public let total: Int
    public init(entries: [ChatMenuEntry] = [], total: Int = 0) { self.entries = entries; self.total = total }
  }
  public struct ProjectResults: Sendable {
    public var projects: [AccountProject] = []
    public var active = 0
    public var pinned = 0
    public var archived = 0
    public var total = 0
    public init() {}
  }
  enum Change: Sendable {
    case upsert(Record), remove(ProjectSession)
    case projects([AccountProject])
    case project(AccountProject)
    case removeProject(UUID)
    case projectActivity(UUID, TimeInterval)
  }
  private var projects: [UUID: AccountProject] = [:]
  private var projectNames: [UUID: String] = [:]
  private var projectActivity: [UUID: TimeInterval] = [:]
  private var records: [ProjectSession: Record] = [:]
  private var byProject: [UUID: Set<ProjectSession>] = [:]
  private var standaloneRefs: Set<ProjectSession> = []
  private let matcher = FuzzyMatcher(config: .smithWaterman)
  private var revision = -1
  func replace(_ changes: [Change], revision: Int) {
    guard revision > self.revision else { return }
    records.removeAll(keepingCapacity: true)
    byProject.removeAll(keepingCapacity: true)
    standaloneRefs.removeAll(keepingCapacity: true)
    projectActivity.removeAll(keepingCapacity: true)
    apply(changes, revision: revision)
  }
  func apply(_ changes: [Change], revision: Int) {
    guard revision > self.revision else { return }
    for change in changes {
      let ref: ProjectSession
      switch change {
      case .upsert(let record): ref = record.entry.projectRef
      case .remove(let value): ref = value
      case .projects(let projects):
        self.projects = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) })
        projectNames = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, Self.sortName($0.name)) })
        continue
      case .project(let project):
        projects[project.id] = project
        projectNames[project.id] = Self.sortName(project.name)
        continue
      case .removeProject(let id):
        projects[id] = nil; projectNames[id] = nil; projectActivity[id] = nil
        continue
      case .projectActivity(let id, let activity): projectActivity[id] = activity; continue
      }
      if let previous = records[ref]?.projectID { byProject[previous]?.remove(ref) }
      else { standaloneRefs.remove(ref) }
      switch change {
      case .upsert(var record):
        // Normalize only at ingestion, and on the search actor rather than the UI executor.
        record.titleBytes = Array(record.title.utf8)
        record.fieldBytes = record.fields.map { Array($0.utf8) }
        record.workspaceBytes = record.workspaceFields.map { Array($0.utf8) }
        record.title = Record.normalize(record.title)
        record.projectName = record.projectName.map(Record.normalize)
        record.sortName = Self.numericKey(record.title)
        records[ref] = record
        if let id = record.projectID { byProject[id, default: []].insert(ref) }
        else { standaloneRefs.insert(ref) }
      case .remove(let ref): records[ref] = nil
      case .projects, .project, .removeProject, .projectActivity: break
      }
    }
    self.revision = revision
  }
  private struct Match {
    let record: Record
    let score: Double
    let order: Options.Order
    let working: Bool
    func titleBefore(_ other: Match) -> Bool {
      let result = record.sortTitle.compare(other.record.sortTitle,
        options: [.caseInsensitive, .diacriticInsensitive, .numeric], locale: .current)
      if result != .orderedSame { return result == .orderedAscending }
      let a = record.entry, b = other.record.entry
      if a.host.hostId != b.host.hostId { return a.host.hostId.uuidString < b.host.hostId.uuidString }
      return a.session.sessionId.rawValue < b.session.sessionId.rawValue
    }
    func better(than other: Match) -> Bool {
      switch order {
      case .relevance:
        if score != other.score { return score > other.score }
      case .workingFirst:
        if working != other.working { return working }
        if working { return titleBefore(other) }
      case .activity: break
      case .created:
        let lhs = record.entry.session.createdAt ?? 0, rhs = other.record.entry.session.createdAt ?? 0
        if lhs != rhs { return lhs > rhs }
      case .name: return titleBefore(other)
      }
      if record.activity != other.record.activity { return record.activity > other.record.activity }
      let created = record.entry.session.createdAt ?? 0, otherCreated = other.record.entry.session.createdAt ?? 0
      if created != otherCreated { return created > otherCreated }
      if record.entry.session.sessionId != other.record.entry.session.sessionId {
        return record.entry.session.sessionId.rawValue > other.record.entry.session.sessionId.rawValue
      }
      return record.entry.host.hostId.uuidString < other.record.entry.host.hostId.uuidString
    }
  }
  public func matches(_ text: String, limit: Int = 200, project: UUID? = nil, standalone: Bool = false,
                      options: Options = .init()) throws -> [ChatMenuEntry] {
    try sessionRows(text, limit: limit, project: project, standalone: standalone, options: options).entries
  }

  public func sessionRows(_ text: String, limit: Int = 200, project: UUID? = nil, standalone: Bool = false,
                          options: Options = .init()) throws -> SessionResults {
    let limit = max(0, min(limit, 10_000))
    guard limit > 0 else { return SessionResults() }
    let query = SessionQuery(Record.normalize(text))
    let needles = query.searchWords.map(matcher.prepare)
    var buffer = matcher.makeBuffer()
    var heap: [Match] = []
    heap.reserveCapacity(limit)
    var visited = 0, total = 0
    let pins = Set(options.pins.ids)
    let refs: AnySequence<ProjectSession>
    if let session = options.session { refs = AnySequence(CollectionOfOne(session)) }
    else if let project { refs = AnySequence(byProject[project] ?? []) }
    else if standalone && !query.hasProjectFilter { refs = AnySequence(standaloneRefs) }
    else { refs = AnySequence(records.keys) }
    for ref in refs {
      guard let record = records[ref] else { continue }
      visited += 1
      if visited % 64 == 0 { try Task.checkCancellation() }
      if let project, record.projectID != project { continue }
      if standalone && !query.hasProjectFilter && record.projectID != nil { continue }
      guard query.includes(record.projectName), Self.includes(record, options: options, pins: pins) else { continue }
      var score = 0.0
      var matched = true
      for needle in needles {
        guard let termScore = Self.score(needle, in: record, workspace: options.workspaceGroup != nil, matcher: matcher, buffer: &buffer) else { matched = false; break }
        score += termScore
      }
      guard matched else { continue }
      total += 1
      let working = MobileSessionActivity(entry: record.entry, pending: record.pending,
        running: record.running || options.running == ref).working
      let next = Match(record: record, score: score, order: options.order, working: working)
      if heap.count < limit {
        heap.append(next)
        var index = heap.count - 1
        while index > 0 {
          let parent = (index - 1) / 2
          guard heap[parent].better(than: heap[index]) else { break }
          heap.swapAt(index, parent); index = parent
        }
      } else if next.better(than: heap[0]) {
        heap[0] = next
        var index = 0
        while index * 2 + 1 < heap.count {
          var child = index * 2 + 1
          if child + 1 < heap.count && heap[child].better(than: heap[child + 1]) { child += 1 }
          guard heap[index].better(than: heap[child]) else { break }
          heap.swapAt(index, child); index = child
        }
      }
    }
    try Task.checkCancellation()
    return SessionResults(entries: heap.sorted { $0.better(than: $1) }.map(\.record.entry), total: total)
  }
  public func projectRows(_ text: String, archived: Bool = false, pinned: Bool = false,
                          byName: Bool = false, limit: Int = 200) throws -> ProjectResults {
    try Task.checkCancellation()
    let matches = SessionQuery(text).projects(in: Array(projects.values))
    var result = ProjectResults()
    for project in matches {
      if project.archived { result.archived += 1 }
      else { result.active += 1; if project.pinned { result.pinned += 1 } }
    }
    let filtered = matches.filter { $0.archived == archived && (!pinned || $0.pinned) }
    result.total = filtered.count
    result.projects = Array(filtered.sorted { left, right in
      let lhs = projectActivity[left.id] ?? -Double.greatestFiniteMagnitude
      let rhs = projectActivity[right.id] ?? -Double.greatestFiniteMagnitude
      if !byName && lhs != rhs { return lhs > rhs }
      let lhsName = projectNames[left.id] ?? "", rhsName = projectNames[right.id] ?? ""
      if lhsName != rhsName { return lhsName < rhsName }
      return left.id.uuidString < right.id.uuidString
    }.prefix(max(0, limit)))
    try Task.checkCancellation()
    return result
  }

  private static func includes(_ record: Record, options: Options, pins: Set<SessionID>) -> Bool {
    let entry = record.entry, session = entry.session, ref = entry.projectRef
    if let host = options.host, host != entry.host.hostId { return false }
    if let agent = options.agent, agent != session.agent { return false }
    if options.unknownAgent && session.agent != nil { return false }
    if let excluded = options.excludingProject, excluded == record.projectID { return false }
    if options.excludeCoordinators && record.coordinator { return false }
    if options.scope == .all && options.state == .all && options.workspaceGroup == nil { return true }
    let online = entry.host.status == .online
    let waiting = record.pending || online && session.status == .needsAttention
    let working = online && session.status != .unavailable && (session.status == .working || session.status == .starting || record.running || options.running == ref)
    if let group = options.workspaceGroup {
      let actual: SessionDirectory.WorkspaceGroup = waiting ? .needsYou : working ? .working : .idle
      if actual != group { return false }
    }
    let unread = record.activity > Double(options.seen.seenAt[session.sessionId] ?? options.seen.baseline)
    let active = waiting || working || online && options.keepingActive == ref || Double(options.now) - record.activity < Double(options.activeWindow)
    let pinned = pins.contains(session.sessionId)
    switch options.scope {
    case .all: break
    case .pinned: if !pinned { return false }
    case .unread: if !unread { return false }
    case .active: if pinned || !active { return false }
    case .earlier: if pinned || active { return false }
    }
    switch options.state {
    case .all: return true
    case .working: return working
    case .waiting: return waiting
    case .ready: return online && session.status == .ready && !working && !waiting
    case .starting: return online && session.status == .starting
    case .stopped: return online && session.status == .unavailable
    case .offline: return !online
    case .unknown: return session.status == nil && !working && !waiting
    }
  }
  /// Preserve the shared search engine's Smith-Waterman ranking, but reuse prepared query
  /// buffers and cached UTF-8. Highlights and complete result sorting are not needed here.
  private static func score(_ needle: FuzzyQuery, in record: Record, workspace: Bool,
                            matcher: FuzzyMatcher, buffer: inout ScoringBuffer) -> Double? {
    var best = record.titleBytes.withUnsafeBufferPointer {
      matcher.score(utf8: $0, against: needle, buffer: &buffer)?.score ?? 0
    }
    for field in record.fieldBytes {
      let score = field.withUnsafeBufferPointer {
        matcher.score(utf8: $0, against: needle, buffer: &buffer)?.score ?? 0
      }
      best = max(best, score * 0.5)
    }
    if workspace {
      for field in record.workspaceBytes {
        let score = field.withUnsafeBufferPointer { matcher.score(utf8: $0, against: needle, buffer: &buffer)?.score ?? 0 }
        best = max(best, score * 0.5)
      }
    }
    return best > 0 ? best : nil
  }
  private static func sortName(_ text: String) -> String { numericKey(Record.normalize(text)) }
  private static func numericKey(_ text: String) -> String {
    let bytes = Array(text.utf8)
    var result: [UInt8] = []
    result.reserveCapacity(bytes.count + 20)
    var index = 0
    while index < bytes.count {
      if (48...57).contains(bytes[index]) {
        let start = index
        while index < bytes.count && (48...57).contains(bytes[index]) { index += 1 }
        result.append(contentsOf: repeatElement(48, count: max(0, 20 - (index - start))))
        result.append(contentsOf: bytes[start..<index])
      } else {
        result.append(bytes[index])
        index += 1
      }
    }
    return String(decoding: result, as: UTF8.self)
  }

}
