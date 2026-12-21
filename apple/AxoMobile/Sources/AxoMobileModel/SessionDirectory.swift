import AxoProtocol
import Foundation
import Observation

/// A host-qualified, incrementally maintained directory. Full snapshots are a cold ingestion
/// operation; ticks touch one record, bounded ordered projections and one project's counters only.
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

  /// Navigation is independent of latest-activity aggregates. A rename rekeys only its row.
  struct NavigationOrder: Comparable {
    let recent: Order
    let title: String
    let working: Bool
    var ref: ProjectSession { recent.ref }
    init(_ entry: ChatMenuEntry, recent: Order? = nil, working: Bool? = nil) {
      self.recent = recent ?? Order(entry)
      let working = working ?? MobileSessionActivity(entry: entry, pending: false, running: false).working
      self.working = working
      title = working ? String(entry.session.displayName.drop(while: { $0.isWhitespace })) : ""
    }
    static func == (a: Self, b: Self) -> Bool { !(a < b) && !(b < a) }
    static func < (a: Self, b: Self) -> Bool {
      if a.working != b.working { return a.working }
      guard a.working else { return a.recent < b.recent }
      let compared = a.title.compare(b.title,
        options: [.caseInsensitive, .diacriticInsensitive, .numeric], locale: .current)
      if compared != .orderedSame { return compared == .orderedAscending }
      if a.recent.host != b.recent.host { return a.recent.host < b.recent.host }
      return a.recent.session < b.recent.session
    }
  }

  public enum WorkspaceGroup: Int, CaseIterable, Sendable {
    case needsYou, working, idle
    public var title: String {
      switch self { case .needsYou: "Needs you"; case .working: "Working"; case .idle: "Idle" }
    }
  }

  @MainActor @Observable
  public final class Row {
    public fileprivate(set) var entry: ChatMenuEntry
    @ObservationIgnored fileprivate var order: Order
    @ObservationIgnored fileprivate var unread = false
    @ObservationIgnored fileprivate var running = false
    @ObservationIgnored fileprivate var navigation: NavigationOrder
    init(_ entry: ChatMenuEntry) {
      self.entry = entry
      let order = Order(entry)
      self.order = order
      navigation = NavigationOrder(entry, recent: order)
    }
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
    @ObservationIgnored fileprivate let navigation = DirectoryOrder<NavigationOrder>()
    @ObservationIgnored fileprivate var workspace: [WorkspaceGroup: DirectoryOrder<NavigationOrder>] = [:]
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
  @ObservationIgnored private let navigation = DirectoryOrder<NavigationOrder>()
  @ObservationIgnored private let standaloneNavigation = DirectoryOrder<NavigationOrder>()
  private var standaloneRevision = 0
  @ObservationIgnored private var seen = ChatSeen(baseline: Int64(Date.now.timeIntervalSince1970))
  @ObservationIgnored private var asking: Set<ProjectSession> = []
  @ObservationIgnored private var running: Set<ProjectSession> = []
  @ObservationIgnored public let search = DirectorySearch()
  @ObservationIgnored private var searchRevision = 0
  @ObservationIgnored private var searchUpdates: [DirectorySearch.Change] = []
  @ObservationIgnored private var searchTask: Task<Void, Never>?

  @ObservationIgnored private var excludedAssistant: ProjectSession?
  private var assistantEntry: ChatMenuEntry?

  public init() {}

  /// The account assistant has its own destination, never a second ordinary session row.
  /// Keep its latest snapshot so rebinding restores the old session without a full reload.
  public func excludeAssistant(_ ref: ProjectSession?) {
    guard excludedAssistant != ref else { return }
    let previous = assistantEntry
    assistantEntry = nil
    excludedAssistant = ref
    if let previous { upsert(previous.session, host: previous.host) }
    if let ref, let entry = rows[ref]?.entry {
      remove(ref)
      assistantEntry = entry
    }
    publishSearchChanges()
  }

  public func row(_ ref: ProjectSession) -> Row? {
    // HostsModel retains the assistant for direct navigation. Observe its metadata without
    // publishing an ordinary directory row or rebuilding any sidebar/project indexes.
    if ref == excludedAssistant { _ = assistantEntry; return nil }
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
  /// Bounded indexed default order: Working A–Z, then latest. Explicit sorts use searchResults.
  public func navigationEntries(in project: UUID? = nil, offset: Int = 0, limit: Int = 200,
                                standaloneOnly: Bool = false) -> [ChatMenuEntry] {
    let index: DirectoryOrder<NavigationOrder>
    if let project { let summary = summary(project); _ = summary.revision; index = summary.navigation }
    else if standaloneOnly { _ = standaloneRevision; index = standaloneNavigation }
    else { _ = revision; index = navigation }
    return index.window(offset: offset, limit: limit).compactMap { rows[$0.ref]?.entry }
  }

  public func workspaceCount(in project: UUID, group: WorkspaceGroup) -> Int {
    let summary = summary(project); _ = summary.revision
    return summary.workspace[group]?.count ?? 0
  }

  public func workspaceEntries(in project: UUID, group: WorkspaceGroup, limit: Int = 50,
                               keeping selected: ProjectSession? = nil) -> [ChatMenuEntry] {
    let summary = summary(project); _ = summary.revision
    var result = summary.workspace[group]?.window(limit: limit).compactMap { rows[$0.ref]?.entry } ?? []
    if limit > 0, let selected, membership[selected] == project, let row = rows[selected],
       workspaceGroup(row) == group, !result.contains(where: { $0.projectRef == selected }) {
      if result.count == limit { result.removeLast() }
      result.append(row.entry)
      if group == .working { result.sort(by: ChatMenu.compareTitles) }
      else { result.sort(by: ChatMenu.isMoreRecent) }
    }
    return result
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
    assistantEntry = nil
    for session in sessions where !session.metadata.archived {
      guard let host = hostsByID[session.hostId] else { continue }
      let value = RemoteSession(session)
      guard value.hasAgent != false else { continue }
      let entry = ChatMenuEntry(host: host, session: value)
      if entry.projectRef == excludedAssistant { assistantEntry = entry; continue }
      let row = Row(entry)
      row.running = running.contains(entry.projectRef)
      if row.running { row.navigation = NavigationOrder(entry, recent: row.order, working: flags(row).working) }
      row.unread = seen.isUnseen(value)
      rows[row.order.ref] = row
    }
    running.formIntersection(rows.keys)
    var all: [Order] = []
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
      searchUpdates.append(.upsert(DirectorySearch.Record(row.entry,
        project: owner.flatMap { projectRecords[$0] }, pending: asking.contains(ref), running: running.contains(ref))))
    }
    let recentKeys = all.sorted(), navigationKeys = rows.values.map(\.navigation).sorted()
    order.replace(sorted: recentKeys)
    navigation.replace(sorted: navigationKeys)
    standalone.replace(sorted: recentKeys.filter { membership[$0.ref] == nil })
    standaloneNavigation.replace(sorted: navigationKeys.filter { membership[$0.ref] == nil })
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
    if ref == excludedAssistant { assistantEntry = ChatMenuEntry(host: host, session: session); return }
    // Never retain a host's whole session array in each row (including in equality/search).
    let entry = ChatMenuEntry(host: host, session: session)
    let owner = membership[ref]
    let old = rows[ref]
    if session.status == .unavailable || (old?.entry.session.status == .working && session.status == .ready) {
      running.remove(ref)
    }
    if let old, old.entry == entry, old.running == running.contains(ref) { return }
    let row = old ?? Row(entry)
    let oldOrder = row.order, oldUnread = row.unread, oldFlags = flags(row)
    let oldNavigation = row.navigation, oldGroup = workspaceGroup(row), oldWorkspace = workspaceKey(row)
    row.entry = entry
    row.running = running.contains(ref)
    row.order = Order(entry)
    row.navigation = NavigationOrder(entry, recent: row.order, working: flags(row).working)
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
      if oldNavigation != row.navigation {
        navigation.remove(oldNavigation); navigation.insert(row.navigation)
        let index = owner.map { summary($0).navigation } ?? standaloneNavigation
        index.remove(oldNavigation); index.insert(row.navigation)
      }
      if let owner {
        let summary = summary(owner)
        summary.workspace[oldGroup]?.remove(oldWorkspace)
        insertWorkspace(row, in: summary)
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
    searchUpdates.append(.upsert(DirectorySearch.Record(entry, project: owner.flatMap { projectRecords[$0] }, pending: asking.contains(ref), running: running.contains(ref))))
    revision += 1
  }
  func remove(_ ref: ProjectSession) {
    running.remove(ref)
    if assistantEntry?.projectRef == ref { assistantEntry = nil }
    guard let row = rows.removeValue(forKey: ref) else { return }
    subtract(row, owner: membership[ref])
    byHost[ref.hostId]?.remove(ref)
    bySessionID[ref.sessionId]?.remove(ref)
    count -= 1
    searchUpdates.append(.remove(ref))
    revision += 1
  }
  func updateHost(_ host: RemoteHost) {
    if let entry = assistantEntry, entry.host.hostId == host.hostId {
      assistantEntry = ChatMenuEntry(host: host, session: entry.session)
    }
    // Presence/name changes affect that host's sessions, not every host's directory.
    for ref in byHost[host.hostId] ?? [] {
      if let row = rows[ref] { upsert(row.entry.session, host: host) }
    }
    publishSearchChanges()
  }
  func removeHost(_ id: UUID) {
    if assistantEntry?.host.hostId == id { assistantEntry = nil }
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

  public func searchSessionRows(_ query: String, limit: Int = 50, project: UUID,
                                options: DirectorySearch.Options) async throws -> DirectorySearch.SessionResults {
    await searchTask?.value
    return try await search.sessionRows(query, limit: limit, project: project, options: options)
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
      let recent = values.map(\.order).sorted(), navigation = values.map(\.navigation).sorted()
      summary.order.replace(sorted: recent)
      summary.navigation.replace(sorted: navigation)
      var groups: [WorkspaceGroup: [NavigationOrder]] = [:]
      // Needs-you/idle retain recency; Working reuses the already-sorted title index.
      for key in recent {
        guard let row = rows[key.ref] else { continue }
        let group = workspaceGroup(row)
        if group != .working { groups[group, default: []].append(workspaceKey(row)) }
      }
      groups[.working] = navigation.filter { rows[$0.ref].map(workspaceGroup) == .working }
      for group in WorkspaceGroup.allCases {
        let index = DirectoryOrder<NavigationOrder>()
        index.replace(sorted: groups[group] ?? [])
        summary.workspace[group] = index
      }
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
            project: projectRecords[owner], pending: asking.contains(ref), running: running.contains(ref))))
        } else { unfiled.append(row.order) }
      }
      // Empty projects still need a summary available to sidebar observers.
      for project in projects { _ = summary(project.id) }
      standalone.replace(with: unfiled)
      standaloneNavigation.replace(with: unfiled.compactMap { rows[$0.ref]?.navigation })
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
        searchUpdates.append(.upsert(DirectorySearch.Record(row.entry, project: project, pending: asking.contains(ref), running: running.contains(ref))))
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
      searchUpdates.append(.upsert(DirectorySearch.Record(row.entry, project: owner.flatMap { projectRecords[$0] }, pending: asking.contains(ref), running: running.contains(ref))))
    }
    revision += 1
  }

  private func workspaceGroup(_ row: Row) -> WorkspaceGroup {
    let state = flags(row)
    return state.waiting ? .needsYou : state.working ? .working : .idle
  }
  private func workspaceKey(_ row: Row) -> NavigationOrder {
    workspaceGroup(row) == .working ? row.navigation : NavigationOrder(row.entry, recent: row.order, working: false)
  }
  private func insertWorkspace(_ row: Row, in summary: Summary) {
    let group = workspaceGroup(row)
    if summary.workspace[group] == nil { summary.workspace[group] = DirectoryOrder() }
    summary.workspace[group]?.insert(workspaceKey(row))
  }

  private func flags(_ row: Row) -> (working: Bool, waiting: Bool) {
    let state = MobileSessionActivity(entry: row.entry, pending: asking.contains(row.entry.projectRef), running: row.running)
    return (state.working, state.needsAttention)
  }
  private func subtract(_ row: Row, owner: UUID?, includingGlobal: Bool = true) {
    if includingGlobal {
      order.remove(row.order)
      navigation.remove(row.navigation)
      unreadCount -= row.unread ? 1 : 0
    }
    guard let owner else {
      standalone.remove(row.order); standaloneNavigation.remove(row.navigation); standaloneRevision += 1; return
    }
    let summary = summary(owner), flags = flags(row)
    summary.order.remove(row.order)
    summary.navigation.remove(row.navigation)
    summary.workspace[workspaceGroup(row)]?.remove(workspaceKey(row))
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
      navigation.insert(row.navigation)
      unreadCount += row.unread ? 1 : 0
    }
    guard let owner else {
      standalone.insert(row.order); standaloneNavigation.insert(row.navigation); standaloneRevision += 1; return
    }
    let summary = summary(owner), flags = flags(row)
    summary.order.insert(row.order)
    summary.navigation.insert(row.navigation)
    insertWorkspace(row, in: summary)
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

  /// Live work may precede a host's reported status. Rekey one row, not the whole directory.
  public func setRunning(_ value: Bool, in ref: ProjectSession) {
    let changed = value ? running.insert(ref).inserted : running.remove(ref) != nil
    guard changed else { return }
    if let row = rows[ref] { upsert(row.entry.session, host: row.entry.host) }
    publishSearchChanges()
  }

  func setAsking(_ next: Set<ProjectSession>) {
    let changed = asking.symmetricDifference(next)
    for ref in changed {
      guard let row = rows[ref], let owner = membership[ref] else { continue }
      summary(owner).workspace[workspaceGroup(row)]?.remove(workspaceKey(row))
      let wasWaiting = flags(row).waiting
      let willWait = next.contains(ref) || row.entry.host.status == .online && row.entry.session.status == .needsAttention
      if wasWaiting != willWait { summary(owner).waiting += willWait ? 1 : -1 }
    }
    asking = next
    for ref in changed {
      if let row = rows[ref] {
        if let owner = membership[ref] {
          insertWorkspace(row, in: summary(owner))
          summary(owner).revision += 1
        }
        searchUpdates.append(.upsert(DirectorySearch.Record(row.entry, project: membership[ref].flatMap { projectRecords[$0] }, pending: asking.contains(ref), running: running.contains(ref))))
      }
    }
    publishSearchChanges()
    if !changed.isEmpty { revision += 1 }
  }
  public func bind(_ preferences: ChatListPreferences) {
    setSeen(preferences.seen)
    preferences.seenChanged = { [weak self] seen, ids in
      self?.setSeen(seen, sessions: ids)
    }
  }
  private func setSeen(_ next: ChatSeen, sessions: Set<SessionID>? = nil) {
    seen = next
    let refs = sessions.map { ids in ids.flatMap { Array(bySessionID[$0] ?? []) } } ?? Array(rows.keys)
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
