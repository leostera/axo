import AxoProtocol
import Foundation
import Observation

/// A host-qualified, incrementally maintained directory. Full snapshots are a cold ingestion
/// operation; ticks touch one record, two ordered indexes and one project's counters only.
@MainActor @Observable
public final class SessionDirectory {
  struct Order: Comparable, Sendable {
    let activity: TimeInterval
    let created: Int64
    let ref: ProjectSession
    var session: String { ref.sessionId.rawValue }
    var host: String { ref.hostId.uuidString }
    init(_ entry: ChatMenuEntry) {
      activity = ChatMenu.activity(entry.session).timeIntervalSince1970
      created = entry.session.createdAt ?? 0
      ref = entry.projectRef
    }
    static func < (a: Self, b: Self) -> Bool {
      if a.activity != b.activity { return a.activity > b.activity }
      if a.created != b.created { return a.created > b.created }
      if a.session != b.session { return a.session > b.session }
      return a.host < b.host
    }
  }

  @MainActor @Observable
  public final class Row {
    public fileprivate(set) var entry: ChatMenuEntry
    @ObservationIgnored fileprivate var order: Order
    @ObservationIgnored fileprivate var unread = false
    init(_ entry: ChatMenuEntry) { self.entry = entry; order = Order(entry) }
  }

  @MainActor @Observable
  public final class Summary {
    public let id: UUID
    init(_ id: UUID) { self.id = id }
    public fileprivate(set) var count = 0
    public fileprivate(set) var revision = 0
    public fileprivate(set) var working = 0
    public fileprivate(set) var waiting = 0
    public fileprivate(set) var unread = 0
    public fileprivate(set) var latest: ChatMenuEntry?
    public fileprivate(set) var activity: Date = .distantPast
    @ObservationIgnored fileprivate var order = DirectoryOrder<Order>()
  }

  public private(set) var revision = 0
  public private(set) var count = 0
  public private(set) var unreadCount = 0
  public private(set) var projectActivityRevision = 0
  public var standaloneCount: Int { _ = revision; return standalone.count }
  @ObservationIgnored private var rows: [ProjectSession: Row] = [:]
  @ObservationIgnored private var byHost: [UUID: Set<ProjectSession>] = [:]
  @ObservationIgnored private var bySessionID: [SessionID: Set<ProjectSession>] = [:]
  @ObservationIgnored private var membership: [ProjectSession: UUID] = [:]
  @ObservationIgnored private var summaries: [UUID: Summary] = [:]
  @ObservationIgnored private var projectRecords: [UUID: AccountProject] = [:]
  @ObservationIgnored private var order = DirectoryOrder<Order>()
  @ObservationIgnored private var standalone = DirectoryOrder<Order>()
  private var standaloneRevision = 0
  @ObservationIgnored private var seen = ChatSeen(baseline: Int64(Date.now.timeIntervalSince1970))
  @ObservationIgnored private var asking: Set<ProjectSession> = []
  @ObservationIgnored public let search = DirectorySearch()
  @ObservationIgnored private var searchRevision = 0
  @ObservationIgnored private var searchUpdates: [DirectorySearch.Change] = []
  @ObservationIgnored private var searchTask: Task<Void, Never>?

  public init() {}

  public func row(_ ref: ProjectSession) -> Row? {
    // Unknown keys must become observable when the next listing introduces them.
    if let row = rows[ref] { return row }
    _ = revision
    return nil
  }
  public func entry(_ ref: ProjectSession) -> ChatMenuEntry? { row(ref)?.entry }
  public func summary(_ id: UUID) -> Summary {
    if let summary = summaries[id] { return summary }
    let summary = Summary(id)
    summaries[id] = summary
    return summary
  }
  public func entries(in project: UUID? = nil, offset: Int = 0, limit: Int = 200, standaloneOnly: Bool = false) -> [ChatMenuEntry] {
    let index: DirectoryOrder<Order>
    if let project { let summary = summary(project); _ = summary.revision; index = summary.order }
    else if standaloneOnly { _ = standaloneRevision; index = standalone }
    else { _ = revision; index = order }
    return index.window(offset: offset, limit: limit).compactMap { rows[$0.ref]?.entry }
  }
  public func sessionCount(on host: UUID) -> Int { _ = revision; return byHost[host]?.count ?? 0 }
  public func sessions(on host: UUID) -> [RemoteSession] {
    _ = revision
    return (byHost[host] ?? []).compactMap { rows[$0]?.entry.session }
  }
  public func pinned(_ pins: ChatPins) -> [ChatMenuEntry] {
    pins.ids.flatMap { id in (bySessionID[id] ?? []).compactMap { rows[$0]?.entry } }
  }

  func reset(hosts: [RemoteHost], sessions: [ClientSession]) {
    searchTask?.cancel()
    rows.removeAll(keepingCapacity: true)
    byHost.removeAll(keepingCapacity: true)
    bySessionID.removeAll(keepingCapacity: true)
    searchUpdates = [.projects(Array(projectRecords.values))]
    let hostsByID = Dictionary(uniqueKeysWithValues: hosts.map { ($0.hostId, $0) })
    // Bulk ingestion is not N incremental UI events: construct each row/order once, build
    // balanced indexes from sorted keys, and publish each aggregate only once.
    for session in sessions where !session.metadata.archived {
      guard let host = hostsByID[session.hostId] else { continue }
      let value = RemoteSession(session)
      guard value.hasAgent != false else { continue }
      let row = Row(ChatMenuEntry(host: host, session: value))
      row.unread = seen.isUnseen(value)
      rows[row.order.ref] = row
    }
    var all: [Order] = [], unfiled: [Order] = []
    var members: [UUID: [Row]] = [:]
    var unread = 0
    all.reserveCapacity(rows.count)
    for (ref, row) in rows {
      byHost[ref.hostId, default: []].insert(ref)
      bySessionID[ref.sessionId, default: []].insert(ref)
      all.append(row.order)
      unread += row.unread ? 1 : 0
      let owner = membership[ref]
      if let owner { members[owner, default: []].append(row) }
      else { unfiled.append(row.order) }
      searchUpdates.append(.upsert(DirectorySearch.Record(row.entry,
        project: owner.flatMap { projectRecords[$0] }, pending: asking.contains(ref))))
    }
    order.replace(with: all)
    standalone.replace(with: unfiled)
    rebuildSummaries(members)
    count = rows.count; unreadCount = unread
    standaloneRevision += 1
    projectActivityRevision += 1
    searchRevision += 1
    let changes = searchUpdates, generation = searchRevision, search = search
    searchUpdates = []
    searchTask = Task { await search.replace(changes, revision: generation) }
    revision += 1
  }

  func upsert(_ session: RemoteSession, host: RemoteHost) {
    let ref = ProjectSession(hostId: session.hostId, sessionId: session.sessionId)
    guard session.hasAgent != false else { remove(ref); return }
    // Never retain a host's whole session array in each row (including in equality/search).
    let entry = ChatMenuEntry(host: host, session: session)
    let owner = membership[ref]
    let old = rows[ref]
    if let old, old.entry == entry { return }
    let row = old ?? Row(entry)
    let oldOrder = row.order, oldUnread = row.unread, oldFlags = flags(row)
    row.entry = entry
    row.order = Order(entry)
    row.unread = seen.isUnseen(session)
    rows[ref] = row
    if old == nil {
      byHost[session.hostId, default: []].insert(ref)
      bySessionID[session.sessionId, default: []].insert(ref)
      count += 1
      add(row, owner: owner)
    } else {
      if oldOrder != row.order {
        order.remove(oldOrder); order.insert(row.order)
        let index = owner.map { summary($0).order } ?? standalone
        index.remove(oldOrder); index.insert(row.order)
      }
      let nextFlags = flags(row)
      let unreadDelta = (row.unread ? 1 : 0) - (oldUnread ? 1 : 0)
      if unreadDelta != 0 { unreadCount += unreadDelta }
      if let owner {
        let summary = summary(owner)
        if oldFlags.working != nextFlags.working { summary.working += nextFlags.working ? 1 : -1 }
        if oldFlags.waiting != nextFlags.waiting { summary.waiting += nextFlags.waiting ? 1 : -1 }
        if unreadDelta != 0 { summary.unread += unreadDelta }
        updateLatest(summary)
        summary.revision += 1
      } else { standaloneRevision += 1 }
    }
    searchUpdates.append(.upsert(DirectorySearch.Record(entry, project: owner.flatMap { projectRecords[$0] }, pending: asking.contains(ref))))
    revision += 1
  }
  func remove(_ ref: ProjectSession) {
    guard let row = rows.removeValue(forKey: ref) else { return }
    subtract(row, owner: membership[ref])
    byHost[ref.hostId]?.remove(ref)
    bySessionID[ref.sessionId]?.remove(ref)
    count -= 1
    searchUpdates.append(.remove(ref))
    revision += 1
  }
  func updateHost(_ host: RemoteHost) {
    // Presence/name changes affect that host's sessions, not every host's directory.
    for ref in byHost[host.hostId] ?? [] {
      if let row = rows[ref] { upsert(row.entry.session, host: host) }
    }
    publishSearchChanges()
  }
  func removeHost(_ id: UUID) {
    for ref in byHost[id] ?? [] { remove(ref) }
    publishSearchChanges()
  }
  func publishSearchChanges() {
    guard !searchUpdates.isEmpty else { return }
    searchRevision += 1
    let generation = searchRevision, changes = searchUpdates, previous = searchTask, search = search
    searchUpdates = []
    // Preserve ingestion order even when the actor is servicing a cancelled query.
    searchTask = Task { await previous?.value; await search.apply(changes, revision: generation) }
  }
  public func searchResults(_ query: String, limit: Int = 200, project: UUID? = nil, standalone: Bool = false,
                            options: DirectorySearch.Options = .init()) async throws -> [ChatMenuEntry] {
    let pending = searchTask
    await pending?.value
    return try await search.matches(query, limit: limit, project: project, standalone: standalone, options: options)
  }

  public func projectSearchResults(_ query: String, archived: Bool = false, pinned: Bool = false,
                                   byName: Bool = false, limit: Int = 200) async throws -> DirectorySearch.ProjectResults {
    await searchTask?.value
    return try await search.projectRows(query, archived: archived, pinned: pinned, byName: byName, limit: limit)
  }

  private func rebuildSummaries(_ members: [UUID: [Row]]) {
    for id in Set(summaries.keys).union(members.keys) {
      let summary = summary(id), values = members[id] ?? []
      var working = 0, waiting = 0, unread = 0
      for row in values {
        let flags = flags(row)
        working += flags.working ? 1 : 0
        waiting += flags.waiting ? 1 : 0
        unread += row.unread ? 1 : 0
      }
      summary.order.replace(with: values.map(\.order))
      summary.count = values.count
      summary.working = working; summary.waiting = waiting; summary.unread = unread
      summary.latest = summary.order.first.flatMap { rows[$0.ref]?.entry }
      summary.activity = summary.order.first.map { Date(timeIntervalSince1970: $0.activity) } ?? .distantPast
      summary.revision += 1
      searchUpdates.append(.projectActivity(id, summary.activity.timeIntervalSince1970))
    }
  }

  func setProjects(_ projects: [AccountProject]) {
    // Initial membership is a cold snapshot, not 10k individual filing actions. Keep
    // already-created Summary objects alive while constructing their balanced indexes.
    if projectRecords.isEmpty && projects.reduce(0, { $0 + $1.sessions.count }) > 256 {
      projectRecords = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) })
      for project in projects {
        for ref in project.sessions { membership[ref] = project.id }
      }
      var members: [UUID: [Row]] = [:], unfiled: [Order] = []
      for (ref, row) in rows {
        if let owner = membership[ref] {
          members[owner, default: []].append(row)
          searchUpdates.append(.upsert(DirectorySearch.Record(row.entry,
            project: projectRecords[owner], pending: asking.contains(ref))))
        } else { unfiled.append(row.order) }
      }
      // Empty projects still need a summary available to sidebar observers.
      for project in projects { _ = summary(project.id) }
      standalone.replace(with: unfiled)
      rebuildSummaries(members)
      standaloneRevision += 1
      projectActivityRevision += 1
      revision += 1
      searchUpdates.append(.projects(projects))
      publishSearchChanges()
      return
    }
    let nextIDs = Set(projects.map(\.id))
    for id in projectRecords.keys where !nextIDs.contains(id) {
      for ref in projectRecords[id]?.sessions ?? [] { move(ref, to: nil) }
      projectRecords[id] = nil
    }
    for project in projects { setProject(project, publishProject: false) }
    searchUpdates.append(.projects(projects))
    publishSearchChanges()
  }
  func applyProjects(changed: [AccountProject], removed: [UUID]) {
    for id in removed {
      for ref in projectRecords[id]?.sessions ?? [] where membership[ref] == id { move(ref, to: nil) }
      projectRecords[id] = nil
      searchUpdates.append(.removeProject(id))
    }
    for project in changed { setProject(project) }
    publishSearchChanges()
  }
  /// Work is proportional to the affected project's membership, not all sessions/projects.
  func setProject(_ project: AccountProject, publishProject: Bool = true) {
    let previous = projectRecords[project.id]
    guard previous != project else { return }
    let members = Set(project.sessions)
    for ref in previous?.sessions ?? [] where !members.contains(ref) && membership[ref] == project.id { move(ref, to: nil) }
    projectRecords[project.id] = project
    if publishProject { searchUpdates.append(.project(project)) }
    for ref in project.sessions {
      let alreadyFiled = membership[ref] == project.id
      move(ref, to: project.id)
      if alreadyFiled, let row = rows[ref] {
        searchUpdates.append(.upsert(DirectorySearch.Record(row.entry, project: project, pending: asking.contains(ref))))
      }
    }
    revision += 1
  }
  private func move(_ ref: ProjectSession, to owner: UUID?) {
    guard membership[ref] != owner else { return }
    if let row = rows[ref] { subtract(row, owner: membership[ref], includingGlobal: false) }
    membership[ref] = owner
    if let row = rows[ref] {
      add(row, owner: owner, includingGlobal: false)
      searchUpdates.append(.upsert(DirectorySearch.Record(row.entry, project: owner.flatMap { projectRecords[$0] }, pending: asking.contains(ref))))
    }
    revision += 1
  }

  private func flags(_ row: Row) -> (working: Bool, waiting: Bool) {
    let online = row.entry.host.status == .online
    return (online && (row.entry.session.status == .working || row.entry.session.status == .starting),
            asking.contains(row.entry.projectRef) || online && row.entry.session.status == .needsAttention)
  }
  private func subtract(_ row: Row, owner: UUID?, includingGlobal: Bool = true) {
    if includingGlobal {
      order.remove(row.order)
      unreadCount -= row.unread ? 1 : 0
    }
    guard let owner else { standalone.remove(row.order); standaloneRevision += 1; return }
    let summary = summary(owner), flags = flags(row)
    summary.order.remove(row.order)
    summary.count -= 1
    summary.revision += 1
    if flags.working { summary.working -= 1 }
    if flags.waiting { summary.waiting -= 1 }
    if row.unread { summary.unread -= 1 }
    updateLatest(summary)
  }
  private func add(_ row: Row, owner: UUID?, includingGlobal: Bool = true) {
    if includingGlobal {
      order.insert(row.order)
      unreadCount += row.unread ? 1 : 0
    }
    guard let owner else { standalone.insert(row.order); standaloneRevision += 1; return }
    let summary = summary(owner), flags = flags(row)
    summary.order.insert(row.order)
    summary.count += 1
    summary.revision += 1
    if flags.working { summary.working += 1 }
    if flags.waiting { summary.waiting += 1 }
    if row.unread { summary.unread += 1 }
    updateLatest(summary)
  }
  private func updateLatest(_ summary: Summary) {
    let first = summary.order.first
    let latest = first.flatMap { rows[$0.ref]?.entry }
    if summary.latest != latest { summary.latest = latest }
    let activity = first.map { Date(timeIntervalSince1970: $0.activity) } ?? .distantPast
    if summary.activity != activity {
      summary.activity = activity
      searchUpdates.append(.projectActivity(summary.id, activity.timeIntervalSince1970))
      projectActivityRevision += 1
    }
  }

  func setAsking(_ next: Set<ProjectSession>) {
    let changed = asking.symmetricDifference(next)
    for ref in changed {
      guard let row = rows[ref], let owner = membership[ref] else { continue }
      let wasWaiting = flags(row).waiting
      let willWait = next.contains(ref) || row.entry.host.status == .online && row.entry.session.status == .needsAttention
      if wasWaiting != willWait { summary(owner).waiting += willWait ? 1 : -1 }
    }
    asking = next
    for ref in changed {
      if let row = rows[ref] {
        searchUpdates.append(.upsert(DirectorySearch.Record(row.entry, project: membership[ref].flatMap { projectRecords[$0] }, pending: asking.contains(ref))))
      }
    }
    publishSearchChanges()
    if !changed.isEmpty { revision += 1 }
  }
  public func bind(_ preferences: ChatListPreferences) {
    setSeen(preferences.seen)
    preferences.seenChanged = { [weak self] seen, id in
      guard let self else { return }
      if let id { self.setSeen(seen, session: id) } else { self.setSeen(seen) }
    }
  }
  private func setSeen(_ next: ChatSeen, session: SessionID? = nil) {
    seen = next
    let refs = session.map { Array(bySessionID[$0] ?? []) } ?? Array(rows.keys)
    for ref in refs {
      guard let row = rows[ref] else { continue }
      let nextUnread = next.isUnseen(row.entry.session)
      guard row.unread != nextUnread else { continue }
      let delta = nextUnread ? 1 : -1
      unreadCount += delta
      if let owner = membership[ref] { summary(owner).unread += delta }
      row.unread = nextUnread
    }
  }
}
