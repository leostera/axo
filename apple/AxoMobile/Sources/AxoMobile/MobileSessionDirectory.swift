import AxoMobileModel
import AxoProtocol
import SwiftUI

struct DirectorySessionTitle: View, Equatable {
  let entry: ChatMenuEntry
  let projectName: String?
  let coordinator: Bool
  let unread: Bool

  init(entry: ChatMenuEntry, project: AccountProject?, unread: Bool = false) {
    self.entry = entry
    projectName = project?.name
    coordinator = project?.coordinator == entry.projectRef
    self.unread = unread
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(entry.session.displayName).font(.callout.weight(unread ? .semibold : .regular)).lineLimit(1)
      SessionDetails(session: entry.session, wrap: true)
      let role = coordinator ? "Coordinator" : nil
      Text([role, projectName, entry.session.folderName, entry.host.label].compactMap { $0 }.joined(separator: " · "))
        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}

private enum SessionScope: String, CaseIterable {
  case all = "All groups", pinned = "Pinned", active = "Active", earlier = "Earlier", unread = "Unread"
}

private enum SessionState: String, CaseIterable {
  case all = "All statuses", working = "Working", waiting = "Needs input", ready = "Ready"
  case starting = "Starting", stopped = "Stopped", offline = "Offline", unknown = "Unknown"
}

private enum DirectoryHarness: Hashable { case all, unknown, agent(CodingAgent) }

private enum Membership: Hashable { case standalone, all, project(UUID) }

private enum DirectoryOrder: String, CaseIterable {
  case workingFirst = "Working A–Z, then latest", activity = "Latest activity", created = "Newest first", name = "Name (A to Z)"
}

private struct SessionFilters: Equatable {
  var scope = SessionScope.all
  var host: UUID?
  var state = SessionState.all
  var harness = DirectoryHarness.all
  var membership = Membership.standalone
  var projectID: UUID? {
    if case .project(let id) = membership { return id }
    return nil
  }
  var order = DirectoryOrder.workingFirst
}

struct MobileSessionDirectory: View {
  let workbench: PhoneWorkbench
  let prefs: ChatListPreferences
  let project: AccountProject?
  let open: () -> Void
  @Environment(\.openProjectUsage) private var usage
  @State private var filters = SessionFilters()
  @State private var query = ""
  @State private var matches: [ChatMenuEntry] = []
  @State private var limit = 200
  @State private var requestedQuery: String?
  private enum Mode { case browse, move, chooseCoordinator }
  @State private var mode = Mode.browse
  private var selecting: Bool { mode == .move }
  @State private var promotion: Promotion?
  @State private var selection = Set<ProjectSession>()
  @State private var editor: ProjectEdit?
  @State private var move: DirectoryPage?

  private func unseen(_ entry: ChatMenuEntry) -> Bool {
    prefs.seen.isUnseen(entry.session) &&
      workbench.selection != PhoneWorkbench.Selection(host: entry.host.hostId, session: entry.session.sessionId)
  }

  private var showStandalone: Bool {
    project == nil && filters.membership == .standalone
      && (workbench.projects.revision != nil || workbench.projects.error == nil)
  }

  private struct SearchKey: Equatable {
    let query: String
    let filters: SessionFilters
    let project: UUID?
    let revision: Int
    let projects: Int?
    let limit: Int
    let seen: ChatSeen
    let pins: ChatPins
  }

  private var searchKey: SearchKey {
    let id = project?.id ?? filters.projectID
    return SearchKey(query: query, filters: filters, project: id,
      revision: id.map { workbench.hosts.directory.summary($0).revision } ?? workbench.hosts.directory.revision,
      projects: workbench.projects.revision, limit: limit, seen: prefs.seen, pins: prefs.pins)
  }

  private var searchOptions: DirectorySearch.Options {
    var options = DirectorySearch.Options()
    options.host = filters.host
    switch filters.harness {
    case .all: break
    case .unknown: options.unknownAgent = true
    case .agent(let agent): options.agent = agent
    }
    switch filters.state {
    case .all: options.state = .all
    case .working: options.state = .working
    case .waiting: options.state = .waiting
    case .ready: options.state = .ready
    case .starting: options.state = .starting
    case .stopped: options.state = .stopped
    case .offline: options.state = .offline
    case .unknown: options.state = .unknown
    }
    switch filters.scope {
    case .all: options.scope = .all
    case .pinned: options.scope = .pinned
    case .active: options.scope = .active
    case .earlier: options.scope = .earlier
    case .unread: options.scope = .unread
    }
    switch filters.order {
    case .workingFirst: options.order = .workingFirst
    case .activity: options.order = .activity
    case .created: options.order = .created
    case .name: options.order = .name
    }
    options.pins = prefs.pins; options.seen = prefs.seen
    options.now = Int64(Date.now.timeIntervalSince1970)
    options.activeWindow = prefs.settings.activeWindow
    return options
  }

  var body: some View {
    let rows = matches
    List {
      DirectoryStatus(workbench: workbench)
      if let project { projectControls(project) }
      Section {
        if rows.isEmpty && workbench.projects.revision != nil {
          if !query.isEmpty { ContentUnavailableView.search(text: query) }
          else if filters != SessionFilters() {
            ContentUnavailableView("No matching sessions", systemImage: "line.3.horizontal.decrease.circle")
          } else {
            ContentUnavailableView("No sessions", systemImage: "text.bubble",
                                   description: Text(project == nil ? "Sessions in projects are listed under Projects." : "This project has no sessions yet."))
          }
        }
        ForEach(rows, id: \.key) { entry in
          row(entry)
        }
        if rows.count == limit { Button("Load more sessions") { limit += 200 } }
      } header: { listHeader(rows) }
    }
    .listStyle(.plain)
    .navigationTitle(project?.name ?? "Sessions").navigationBarTitleDisplayMode(.inline)
    .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search sessions or project:spock")
    .autocorrectionDisabled().textInputAutocapitalization(.never)
    .refreshable { await workbench.refresh() }
    .onChange(of: query) { limit = 200 }
    .onChange(of: filters) { limit = 200 }
    .task(id: searchKey) {
      let debounce = requestedQuery != query
      requestedQuery = query
      let id = project?.id ?? filters.projectID
      if workbench.projects.revision == nil && (showStandalone || SessionQuery(query).hasProjectFilter) { matches = []; return }
      if query.isEmpty && filters.scope == .all && filters.state == .all && filters.harness == .all
        && filters.host == nil && (filters.order == .workingFirst || filters.order == .activity) {
        matches = filters.order == .workingFirst
          ? workbench.hosts.directory.navigationEntries(in: id, limit: limit, standaloneOnly: showStandalone)
          : workbench.hosts.directory.entries(in: id, limit: limit, standaloneOnly: showStandalone)
        return
      }
      do {
        if debounce && !query.isEmpty { try await Task.sleep(for: .milliseconds(120)) }
        let found = try await workbench.hosts.directory.searchResults(query, limit: limit, project: id,
          standalone: showStandalone, options: searchOptions)
        try Task.checkCancellation()
        matches = found
      } catch is CancellationError { return } catch { matches = [] }
    }
    .toolbar {
      if let project {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Usage", systemImage: "chart.bar") { usage(project.id) }
            .accessibilityIdentifier("project-usage")
        }
      }
      ToolbarItem(placement: .primaryAction) {
        Menu { filterControls.pickerStyle(.menu) } label: {
          Label("Filter and sort", systemImage: filters == SessionFilters() ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
        }
      }
    }
    .safeAreaInset(edge: .bottom) { if selecting { selectionBar(rows) } }
    .alert("Make coordinator?", isPresented: Binding(
      get: { promotion != nil }, set: { if !$0 { promotion = nil } }), presenting: promotion
    ) { change in
      Button("Make coordinator") { promote(change, draft: false) }
      Button("Promote and draft brief") { promote(change, draft: true) }
        .disabled(workbench.coordinatorBriefError(for: change.ref) != nil)
      Button("Cancel", role: .cancel) {}
    } message: { change in
      Text(change.message)
    }
    .sheet(item: $editor) { edit in
      MobileProjectEditor(workbench: workbench, edit: edit) { _ in editor = nil }
    }
    .sheet(item: $move) { destination in
      if case .move(let sessions) = destination {
        ProjectDestination(workbench: workbench, sessions: sessions) {
          move = nil
          mode = .browse
          selection.removeAll()
        }
      }
    }
  }

  @ViewBuilder private var filterControls: some View {
    Picker("Show", selection: $filters.scope) {
      ForEach(SessionScope.allCases, id: \.self) { value in Text(value.rawValue).tag(value) }
    }
    Picker("Status", selection: $filters.state) {
      ForEach(SessionState.allCases, id: \.self) { value in Text(value.rawValue).tag(value) }
    }
    Picker("Computer", selection: $filters.host) {
      Text("All computers").tag(nil as UUID?)
      ForEach(workbench.hosts.metadata, id: \.hostId) { host in Text(host.label).tag(Optional(host.hostId)) }
    }
    Picker("Harness", selection: $filters.harness) {
      Text("All harnesses").tag(DirectoryHarness.all)
      Text("Unknown harness").tag(DirectoryHarness.unknown)
      ForEach(CodingAgent.allCases) { agent in Label(agent.displayName, image: agent.logoName).tag(DirectoryHarness.agent(agent)) }
    }
    if project == nil {
      Picker("Project", selection: $filters.membership) {
        Text("Standalone").tag(Membership.standalone)
        Text("All sessions").tag(Membership.all)
        ForEach(workbench.projects.projects.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }) { project in
          Text(project.name).tag(Membership.project(project.id))
        }
      }
    }
    Picker("Sort by", selection: $filters.order) {
      ForEach(DirectoryOrder.allCases, id: \.self) { value in Text(value.rawValue).tag(value) }
    }
    Divider()
    Button("Clear filters", systemImage: "xmark.circle") { filters = SessionFilters(); query = "" }
  }

  @ViewBuilder private func projectControls(_ project: AccountProject) -> some View {
    if project.archived {
      ProjectArchiveButton(workbench: workbench, project: project)
    } else if mode != .chooseCoordinator {
      HStack {
        Button {
          workbench.openCoordinator(project)
          open()
        } label: {
          HStack(spacing: 6) { ProjectIcon(project: project); Text("Coordinator") }
            .font(.subheadline.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
        }.disabled(!workbench.canOpenCoordinator(project))
        Spacer()
        Button("New session", systemImage: "square.and.pencil") {
          workbench.beginNewChat(in: project.id)
          open()
        }.labelStyle(.iconOnly).disabled(workbench.hosts.metadata.isEmpty)
        Button("Add sessions", systemImage: "plus") { editor = .add(project) }.labelStyle(.iconOnly)
        Menu {
          ProjectMenu(workbench: workbench, project: project) { editor = $0 }
        } label: { Label("Project actions", systemImage: "ellipsis.circle").labelStyle(.iconOnly) }
      }.buttonStyle(.borderless)
        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
      if !selecting {
        HStack {
          if project.sessions.contains(where: { $0 != project.coordinator }) {
            Button(project.coordinator == nil ? "Choose coordinator" : "Change coordinator") {
              mode = .chooseCoordinator
            }.disabled(workbench.projects.saving)
            Spacer()
          }
          ProjectArchiveButton(workbench: workbench, project: project)
        }.font(.subheadline).buttonStyle(.borderless)
          .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
      }
      if !workbench.canOpenCoordinator(project) {
        Text(project.coordinator == nil ? "Pair a computer in Settings to start the coordinator."
          : "The coordinator is unavailable. Choose another session or check Machines in Settings.")
          .font(.subheadline).foregroundStyle(.secondary)
      }
    }
    if !project.instructions.isEmpty {
      DisclosureGroup("Project instructions") {
        Text(project.instructions).font(.callout).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
      }.font(.subheadline)
    }
  }

  @ViewBuilder private func listHeader(_ rows: [ChatMenuEntry]) -> some View {
    if mode == .chooseCoordinator {
      HStack {
        Text("Choose a coordinator")
        Spacer()
        Button("Cancel") { mode = .browse }
      }.font(.subheadline).textCase(nil)
    } else {
      selectionHeader(rows)
    }
  }

  private func selectionHeader(_ rows: [ChatMenuEntry]) -> some View {
    HStack {
      let title = filters.projectID.flatMap { workbench.projects.project($0)?.name }
        ?? (showStandalone && !SessionQuery(query).hasProjectFilter ? "Standalone" : "Sessions")
      Text("\(title) · \(rows.count)").lineLimit(1)
      Spacer()
      if selecting {
        let eligible = Set(rows.map(\.projectRef).filter { workbench.projects.project(of: $0)?.coordinator != $0 })
        let all = eligible.isSubset(of: selection)
        Button(all ? "Deselect all" : "Select all") {
          if all { selection.subtract(eligible) } else { selection.formUnion(eligible) }
        }.disabled(eligible.isEmpty)
      }
      Button(selecting ? "Cancel" : "Select") {
        mode = selecting ? .browse : .move
        selection.removeAll()
      }
    }.font(.subheadline).textCase(nil)
  }

  private func selectionBar(_ rows: [ChatMenuEntry]) -> some View {
    let active = workbench.projects.movable(selection, in: rows)
    return HStack {
      Text("\(active.count) selected")
      Spacer()
      Button("Move to project", systemImage: "folder") { move = .move(active) }
        .disabled(active.isEmpty || active.count > 4096 || workbench.projects.saving)
    }.font(.callout).padding().background(.bar)
  }

  private func row(_ entry: ChatMenuEntry) -> some View {
    let ref = entry.projectRef
    let owner = workbench.projects.project(of: ref)
    let coordinator = owner?.coordinator == ref
    let pinned = prefs.pins.contains(ref.sessionId)
    let unread = unseen(entry)
    let state = workbench.activity(of: entry)
    return Button {
      switch mode {
      case .move:
        if !selection.insert(ref).inserted { selection.remove(ref) }
      case .chooseCoordinator:
        if let owner { confirmPromotion(entry, in: owner) }
      case .browse:
        workbench.select(host: ref.hostId, session: ref.sessionId)
        open()
      }
    } label: {
      HStack(alignment: .top, spacing: 10) {
        if mode != .browse {
          let checked = selecting ? selection.contains(ref) : coordinator
          Image(systemName: checked ? "checkmark.circle.fill" : "circle")
            .foregroundStyle(checked ? Color.blue : .secondary)
        }
        SessionIcon(session: entry.session)
        DirectorySessionTitle(entry: entry, project: owner, unread: unread).equatable()
        if pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.secondary) }
        HStack(spacing: 8) {
          Text(ChatMenu.age(of: ChatMenu.activity(entry.session), now: .now)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
          SessionMarker(busy: state.working, needs: state.needsAttention, unread: unread, stopped: state.stopped)
        }.frame(height: 18)
      }.frame(minHeight: 44).contentShape(Rectangle())
    }
    .buttonStyle(.plain).disabled(mode != .browse && coordinator)
    .accessibilityIdentifier("directory-session-row")
    .accessibilityAddTraits(selection.contains(ref) ? .isSelected : [])
    .contextMenu {
      if mode == .browse {
        Button(pinned ? "Unpin" : "Pin to the top", systemImage: pinned ? "pin.slash" : "pin") {
          prefs.togglePin(ref.sessionId)
        }
        if !coordinator {
          Button("Move to project", systemImage: "folder") { move = .move([ref]) }
        }
        if let owner, !coordinator, !owner.archived {
          Button("Make coordinator", systemImage: "person.badge.key") { confirmPromotion(entry, in: owner) }
            .disabled(workbench.projects.saving)
        }
        SessionActions(workbench: workbench, entry: entry)
      }
    }
  }

  private struct Promotion {
    let id: UUID
    let ref: ProjectSession
    let revision: Int
    let message: String
  }

  private func confirmPromotion(_ entry: ChatMenuEntry, in owner: AccountProject) {
    guard let revision = workbench.projects.revision, !owner.archived,
      owner.coordinator != entry.projectRef, !workbench.projects.saving else { return }
    var message = "Use “\(entry.session.displayName)” on \(entry.host.label) to coordinate \(owner.name)?"
    if let current = owner.coordinator {
      let name = workbench.hosts.directory.entry(current)?.session.displayName
      let previous = name.map { "“\($0)”" } ?? "The previous coordinator"
      message += " \(previous) stays in the project. Both sessions keep their history."
    }
    let hint = workbench.coordinatorBriefError(for: entry.projectRef)
      ?? "You can review a draft with the project instructions before sending."
    message += "\n\n" + hint
    promotion = Promotion(id: owner.id, ref: entry.projectRef, revision: revision, message: message)
  }

  private func promote(_ change: Promotion, draft: Bool) {
    mode = .browse
    Task {
      guard await workbench.updateProjects(.promote(change.ref, in: change.id, revision: change.revision)) else { return }
      if draft, workbench.draftCoordinatorBrief(for: change.ref, in: change.id) { open() }
    }
  }
}
