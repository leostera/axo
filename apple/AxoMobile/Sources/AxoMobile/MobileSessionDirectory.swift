import AxoMobileModel
import AxoProtocol
import SwiftUI

struct DirectorySessionTitle: View {
  let entry: ChatMenuEntry
  let project: AccountProject?
  var unread = false

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(entry.session.displayName).font(.callout.weight(unread ? .semibold : .regular)).lineLimit(1)
      SessionDetails(session: entry.session)
      let role = project?.coordinator == entry.projectRef ? "Coordinator" : nil
      Text([role, project?.name, entry.session.folderName, entry.host.label].compactMap { $0 }.joined(separator: " · "))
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
  case activity = "Latest activity", created = "Newest first", name = "Name"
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
  var order = DirectoryOrder.activity
}

struct MobileSessionDirectory: View {
  let workbench: PhoneWorkbench
  let prefs: ChatListPreferences
  let project: AccountProject?
  let open: () -> Void
  @Environment(\.openProjectUsage) private var usage
  @State private var filters = SessionFilters()
  @State private var query = ""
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

  private func includes(_ entry: ChatMenuEntry) -> Bool {
    if let host = filters.host, host != entry.host.hostId { return false }
    switch filters.harness {
    case .all: break
    case .unknown: if entry.session.agent != nil { return false }
    case .agent(let agent): if entry.session.agent != agent { return false }
    }
    if let id = project?.id ?? filters.projectID, workbench.projects.project(of: entry.projectRef)?.id != id { return false }
    if filters.scope == .all && filters.state == .all { return true }
    let state = workbench.activity(of: entry)
    switch filters.scope {
    case .all: break
    case .pinned: if !prefs.pins.contains(entry.session.sessionId) { return false }
    case .unread: if !unseen(entry) { return false }
    case .active, .earlier:
      let group = ChatGrouping.group(of: entry, pins: prefs.pins, seen: prefs.seen,
        now: Int64(Date.now.timeIntervalSince1970), settings: prefs.settings,
        asking: state.needsAttention ? [entry.key] : [], keepingActive: state.working ? entry.key : nil)
      if group != (filters.scope == .active ? .active : .earlier) { return false }
    }
    switch filters.state {
    case .all: return true
    case .working: return state.working
    case .waiting: return state.needsAttention
    case .ready: return entry.host.status == .online && entry.session.status == .ready && !state.working && !state.needsAttention
    case .starting: return entry.host.status == .online && entry.session.status == .starting
    case .stopped: return state.stopped
    case .offline: return entry.host.status == .offline
    case .unknown: return entry.session.status == nil && !state.working && !state.needsAttention
    }
  }

  private var showStandalone: Bool {
    project == nil && filters.membership == .standalone
      && (workbench.projects.revision != nil || workbench.projects.error == nil)
  }

  private var matches: [ChatMenuEntry] {
    let matches = SessionQuery(query).matches(
      in: workbench.directoryEntries.filter(includes), projectsLoaded: workbench.projects.revision != nil,
      standalone: showStandalone, project: workbench.projects.project(of:))
    switch filters.order {
    case .activity: return matches
    case .created: return matches.sorted { ($0.session.createdAt ?? 0) > ($1.session.createdAt ?? 0) }
    case .name: return matches.sorted { $0.session.displayName.localizedStandardCompare($1.session.displayName) == .orderedAscending }
    }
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
      } header: { listHeader(rows) }
    }
    .listStyle(.plain)
    .navigationTitle(project?.name ?? "Sessions").navigationBarTitleDisplayMode(.inline)
    .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search sessions or project:spock")
    .autocorrectionDisabled().textInputAutocapitalization(.never)
    .refreshable { await workbench.refresh() }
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
      ForEach(workbench.hosts.hosts, id: \.hostId) { host in Text(host.label).tag(Optional(host.hostId)) }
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
          Label("Coordinator", systemImage: project.icon.symbol)
            .font(.subheadline.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
        }.disabled(!workbench.canOpenCoordinator(project))
        Spacer()
        Button("New session", systemImage: "square.and.pencil") {
          workbench.beginNewChat(in: project.id)
          open()
        }.labelStyle(.iconOnly).disabled(workbench.hosts.hosts.isEmpty)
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
      HStack(spacing: 10) {
        if mode != .browse {
          let checked = selecting ? selection.contains(ref) : coordinator
          Image(systemName: checked ? "checkmark.circle.fill" : "circle")
            .foregroundStyle(checked ? Color.blue : .secondary)
        }
        DirectorySessionTitle(entry: entry, project: owner, unread: unread)
        if pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.secondary) }
        if state.working || unread || state.needsAttention || state.stopped {
          SessionMarker(busy: state.working, needs: state.needsAttention, unread: unread, stopped: state.stopped)
        } else {
          Text(ChatMenu.age(of: ChatMenu.activity(entry.session), now: .now)).font(.caption).foregroundStyle(.secondary)
        }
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
      let name = workbench.directoryEntries.first { $0.projectRef == current }?.session.displayName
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
