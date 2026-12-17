import AxoMobileModel
import AxoProtocol
import SwiftUI

struct DirectorySessionTitle: View {
  let entry: ChatMenuEntry
  let project: AccountProject?
  var unread = false

  var body: some View {
    HStack(spacing: 10) {
      if let agent = entry.session.agent {
        Image(agent.logoName).resizable().scaledToFit().frame(width: 18, height: 18)
          .accessibilityLabel(agent.displayName)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(entry.session.displayName).font(.callout.weight(unread ? .semibold : .regular)).lineLimit(2)
        let role = project?.coordinator == entry.projectRef ? "Coordinator" : nil
        Text([role, project?.name, entry.session.folderName, entry.host.label].compactMap { $0 }.joined(separator: " · "))
          .font(.caption).foregroundStyle(.secondary).lineLimit(1)
      }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}

extension PhoneWorkbench {
  func working(_ entry: ChatMenuEntry) -> Bool {
    if entry.session.status == .working || entry.session.status == .starting { return true }
    guard selection == Selection(host: entry.host.hostId, session: entry.session.sessionId) else { return false }
    return current?.chat(entry.session.sessionId).transcript?.activity == .working
  }
}

private enum SessionScope: String, CaseIterable {
  case all = "All", pinned = "Pinned", unread = "Unread", working = "Working", waiting = "Needs input", idle = "Idle"
}

private enum DirectoryOrder: String, CaseIterable {
  case activity = "Latest activity", created = "Newest first", name = "Name"
}

private struct SessionFilters: Equatable {
  var scope = SessionScope.all
  var host: UUID?
  var agent: CodingAgent?
  var project: UUID?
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
  @State private var selecting = false
  @State private var selection = Set<ProjectSession>()
  @State private var editor: ProjectEdit?
  @State private var move: DirectoryPage?

  private func unseen(_ entry: ChatMenuEntry) -> Bool {
    prefs.seen.isUnseen(entry.session) &&
      workbench.selection != PhoneWorkbench.Selection(host: entry.host.hostId, session: entry.session.sessionId)
  }

  private func includes(_ entry: ChatMenuEntry) -> Bool {
    if let host = filters.host, host != entry.host.hostId { return false }
    if let agent = filters.agent, agent != entry.session.agent { return false }
    if let id = project?.id ?? filters.project, workbench.projects.project(of: entry.projectRef)?.id != id { return false }
    switch filters.scope {
    case .all: return true
    case .pinned: return prefs.pins.contains(entry.session.sessionId)
    case .unread: return unseen(entry)
    case .working: return workbench.working(entry)
    case .waiting: return workbench.needsInput(entry)
    case .idle: return !workbench.working(entry) && !workbench.needsInput(entry)
    }
  }

  private var matches: [ChatMenuEntry] {
    let matches = SessionQuery(query).matches(
      in: workbench.directoryEntries.filter(includes), projectsLoaded: workbench.projects.revision != nil,
      standalone: project == nil && filters.project == nil, project: workbench.projects.project(of:))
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
    .refreshable { await workbench.refreshProjects() }
    .toolbar {
      if let project {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Usage", systemImage: "chart.bar") { usage(project.id) }
            .accessibilityIdentifier("project-usage")
        }
      }
      ToolbarItem(placement: .primaryAction) {
        Menu { filterControls } label: {
          Label("Filter and sort", systemImage: filters == SessionFilters() ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
        }
      }
    }
    .safeAreaInset(edge: .bottom) { if selecting { selectionBar } }
    .sheet(item: $editor) { edit in
      MobileProjectEditor(workbench: workbench, edit: edit) { _ in editor = nil }
    }
    .sheet(item: $move) { destination in
      if case .move(let sessions) = destination {
        ProjectDestination(workbench: workbench, sessions: sessions) {
          move = nil
          selecting = false
          selection.removeAll()
        }
      }
    }
  }

  @ViewBuilder private var filterControls: some View {
    Picker("Show", selection: $filters.scope) {
      ForEach(SessionScope.allCases, id: \.self) { value in Text(value.rawValue).tag(value) }
    }
    Picker("Computer", selection: $filters.host) {
      Text("All computers").tag(nil as UUID?)
      ForEach(workbench.hosts.hosts, id: \.hostId) { host in Text(host.label).tag(Optional(host.hostId)) }
    }
    Picker("Harness", selection: $filters.agent) {
      Text("All harnesses").tag(nil as CodingAgent?)
      ForEach(CodingAgent.allCases) { agent in Label(agent.displayName, image: agent.logoName).tag(Optional(agent)) }
    }
    if project == nil {
      Picker("Project", selection: $filters.project) {
        Text("Standalone").tag(nil as UUID?)
        ForEach(workbench.projects.projects.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }) { project in
          Text(project.name).tag(Optional(project.id))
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
      Button("Restore project", systemImage: "arrow.uturn.backward") {
        workbench.updateProject(project) { $0.archived = false }
      }
    } else {
      HStack {
        Button {
          workbench.openCoordinator(project)
          open()
        } label: {
          Label("Coordinator", systemImage: project.icon.symbol)
            .font(.subheadline.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
        }.disabled(workbench.hosts.hosts.isEmpty)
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
    }
    if !project.instructions.isEmpty {
      DisclosureGroup("Project instructions") {
        Text(project.instructions).font(.callout).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
      }.font(.subheadline)
    }
  }

  private func listHeader(_ rows: [ChatMenuEntry]) -> some View {
    HStack {
      let title = filters.project.flatMap { workbench.projects.project($0)?.name }
        ?? (project == nil && !SessionQuery(query).hasProjectFilter ? "Standalone" : "Sessions")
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
        selecting.toggle()
        selection.removeAll()
      }
    }.font(.subheadline).textCase(nil)
  }

  private var selectionBar: some View {
    HStack {
      Text("\(selection.count) selected")
      Spacer()
      Button("Move to project", systemImage: "folder") { move = .move(Array(selection)) }
        .disabled(selection.isEmpty || selection.count > 4096 || workbench.projects.saving)
    }.font(.callout).padding().background(.bar)
  }

  private func row(_ entry: ChatMenuEntry) -> some View {
    let ref = entry.projectRef
    let owner = workbench.projects.project(of: ref)
    let coordinator = owner?.coordinator == ref
    let pinned = prefs.pins.contains(ref.sessionId)
    let unread = unseen(entry)
    let needs = workbench.needsInput(entry)
    let busy = workbench.working(entry)
    return Button {
      if selecting {
        if !selection.insert(ref).inserted { selection.remove(ref) }
      } else {
        workbench.select(host: ref.hostId, session: ref.sessionId)
        open()
      }
    } label: {
      HStack(spacing: 10) {
        if selecting {
          Image(systemName: selection.contains(ref) ? "checkmark.circle.fill" : "circle")
            .foregroundStyle(selection.contains(ref) ? Color.blue : .secondary)
        }
        DirectorySessionTitle(entry: entry, project: owner, unread: unread)
        if pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.secondary) }
        if busy || unread || needs {
          SessionMarker(busy: busy, needs: needs, unread: unread)
        } else {
          Text(ChatMenu.age(of: ChatMenu.activity(entry.session), now: .now)).font(.caption).foregroundStyle(.secondary)
        }
      }.frame(minHeight: 44).contentShape(Rectangle())
    }
    .buttonStyle(.plain).disabled(selecting && coordinator)
    .accessibilityIdentifier("directory-session-row")
    .accessibilityAddTraits(selection.contains(ref) ? .isSelected : [])
    .contextMenu {
      if !selecting {
        Button(pinned ? "Unpin" : "Pin to the top", systemImage: pinned ? "pin.slash" : "pin") {
          prefs.togglePin(ref.sessionId)
        }
        if !coordinator {
          Button("Move to project", systemImage: "folder") { move = .move([ref]) }
        }
        if let owner, owner.coordinator == nil, !owner.archived, let revision = workbench.projects.revision {
          Button("Make coordinator", systemImage: "person.badge.key") {
            Task { _ = await workbench.updateProjects(.coordinate(ref, in: owner.id, revision: revision)) }
          }
        }
        SessionActions(workbench: workbench, entry: entry)
      }
    }
  }
}
