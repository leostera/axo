import AxoMobileModel
import AxoProtocol
import SwiftUI

enum DirectoryPage: Hashable, Identifiable {
  case projects
  case project(UUID)
  case usage(UUID)
  case sessions
  case move([ProjectSession])
  var id: Self { self }
}

struct MobileDirectory: View {
  let workbench: PhoneWorkbench
  let prefs: ChatListPreferences
  let page: DirectoryPage
  let showChat: () -> Void
  @Environment(\.dismiss) private var dismiss
  private enum Route: Hashable { case sessions(UUID), usage(UUID) }
  @State private var path: [Route]

  init(workbench: PhoneWorkbench, prefs: ChatListPreferences, page: DirectoryPage, showChat: @escaping () -> Void) {
    self.workbench = workbench
    self.prefs = prefs
    self.page = page
    self.showChat = showChat
    // A link from a breadcrumb can still lead back to the full directory.
    switch page {
    case .project(let id): _path = State(initialValue: [.sessions(id)])
    case .usage(let id): _path = State(initialValue: [.sessions(id), .usage(id)])
    default: _path = State(initialValue: [])
    }
  }

  var body: some View {
    Group {
      switch page {
      case .move(let refs):
        ProjectDestination(workbench: workbench, sessions: refs) { dismiss() }
      case .projects, .project, .usage, .sessions:
        NavigationStack(path: $path) {
          Group {
            if page == .sessions {
              MobileSessionDirectory(workbench: workbench, prefs: prefs, project: nil, open: open)
            } else {
              ProjectListView(workbench: workbench, inspect: { path = [.sessions($0)] }, open: open)
            }
          }
          .navigationDestination(for: Route.self) { route in
            let id = switch route { case .sessions(let id), .usage(let id): id }
            if let project = workbench.projects.project(id) {
              switch route {
              case .sessions:
                MobileSessionDirectory(workbench: workbench, prefs: prefs, project: project, open: open)
              case .usage:
                ProjectUsageView(workbench: workbench, project: project, open: open)
              }
            } else if workbench.projects.revision == nil {
              DirectoryStatus(workbench: workbench)
            } else {
              ContentUnavailableView("Project unavailable", systemImage: "folder.badge.questionmark")
            }
          }
          .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
          }
        }
        .environment(\.openProjectUsage, { path.append(.usage($0)) })
      }
    }
    .presentationDetents([.large])
  }

  private func open() {
    dismiss()
    showChat()
  }
}

struct DirectoryStatus: View {
  let workbench: PhoneWorkbench

  var body: some View {
    if let error = workbench.projects.error {
      VStack(alignment: .leading, spacing: 8) {
        Text(error).font(.callout)
        Button("Try again") { Task { await workbench.refreshProjects() } }
      }
    } else if workbench.projects.revision == nil {
      ProgressView("Loading projects…")
    } else if workbench.projects.saving {
      ProgressView("Saving changes…")
    }
  }
}

extension PhoneWorkbench {
  var directoryEntries: [ChatMenuEntry] {
    ChatMenu.recent(hosts: hosts.hosts, sessionsOf: sessions(of:))
  }

  func updateProject(_ project: AccountProject, change: (inout AccountProject) -> Void) {
    guard let revision = projects.revision, var updated = projects.project(project.id) else { return }
    change(&updated)
    Task { _ = await updateProjects(.update(updated, revision: revision)) }
  }
}

struct ProjectArchiveButton: View {
  let workbench: PhoneWorkbench
  let project: AccountProject

  var body: some View {
    Button(project.archived ? "Restore project" : "Archive project",
           systemImage: project.archived ? "arrow.uturn.backward" : "archivebox") {
      workbench.updateProject(project) { $0.archived = !project.archived }
    }
    .disabled(workbench.projects.saving)
  }
}

struct ProjectMenu: View {
  let workbench: PhoneWorkbench
  let project: AccountProject
  let editor: (ProjectEdit) -> Void
  @Environment(\.openProjectUsage) private var usage

  var body: some View {
    Button("Usage", systemImage: "chart.bar") { usage(project.id) }
    Group {
      if !project.archived {
        Button(project.pinned ? "Unpin project" : "Pin project", systemImage: project.pinned ? "pin.slash" : "pin") {
          workbench.updateProject(project) { $0.pinned.toggle() }
        }
        Button("Edit project", systemImage: "pencil") { editor(.edit(project)) }
        Button("Add sessions", systemImage: "plus") { editor(.add(project)) }
      }
      ProjectArchiveButton(workbench: workbench, project: project)
    }.disabled(workbench.projects.saving)
  }
}

private struct ProjectSummary {
  var latest: ChatMenuEntry?
  var count = 0
  var working = 0
  var waiting = 0
  var activity: Date { latest.map { ChatMenu.activity($0.session) } ?? .distantPast }
}

private struct ProjectListView: View {
  enum Filter: String, CaseIterable { case active = "Active", pinned = "Pinned", archived = "Archived" }
  let workbench: PhoneWorkbench
  let inspect: (UUID) -> Void
  let open: () -> Void
  @State private var query = ""
  @State private var filter = Filter.active
  @State private var byName = false
  @State private var editor: ProjectEdit?

  private var summaries: [UUID: ProjectSummary] {
    var result: [UUID: ProjectSummary] = [:]
    for entry in workbench.directoryEntries {
      guard let id = workbench.projects.project(of: entry.projectRef)?.id else { continue }
      var value = result[id] ?? ProjectSummary()
      if value.latest == nil { value.latest = entry }
      value.count += 1
      let state = workbench.activity(of: entry)
      if state.working { value.working += 1 }
      if state.needsAttention { value.waiting += 1 }
      result[id] = value
    }
    return result
  }

  private func includes(_ project: AccountProject, in group: Filter) -> Bool {
    switch group {
    case .active: !project.archived
    case .pinned: project.pinned && !project.archived
    case .archived: project.archived
    }
  }

  var body: some View {
    let stats = summaries
    let matches = SessionQuery(query).projects(in: workbench.projects.projects)
    let rows = matches.filter { includes($0, in: filter) }.sorted { left, right in
      let lhs = stats[left.id]?.activity ?? .distantPast
      let rhs = stats[right.id]?.activity ?? .distantPast
      if !byName && lhs != rhs { return lhs > rhs }
      return left.name.localizedStandardCompare(right.name) == .orderedAscending
    }
    List {
      DirectoryStatus(workbench: workbench)
      Picker("Projects", selection: $filter) {
        ForEach(Filter.allCases, id: \.self) { group in
          Text("\(group.rawValue) \(matches.count { includes($0, in: group) })").tag(group)
        }
      }
      .pickerStyle(.segmented).listRowSeparator(.hidden)
      if rows.isEmpty && workbench.projects.revision != nil {
        if !query.isEmpty { ContentUnavailableView.search(text: query) }
        else {
          ContentUnavailableView("No \(filter.rawValue.lowercased()) projects", systemImage: "folder",
                                 description: Text("Create a project to group sessions across computers."))
        }
      }
      ForEach(rows) { project in
        projectRow(project, summary: stats[project.id] ?? ProjectSummary())
      }
    }
    .listStyle(.plain)
    .navigationTitle("Projects")
    .navigationBarTitleDisplayMode(.inline)
    .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search projects")
    .textInputAutocapitalization(.never).autocorrectionDisabled()
    .refreshable { await workbench.refreshProjects() }
    .toolbar {
      ToolbarItem(placement: .topBarLeading) {
        Menu {
          Picker("Sort by", selection: $byName) {
            Text("Latest activity").tag(false)
            Text("Name").tag(true)
          }
        } label: { Label("Sort projects", systemImage: "arrow.up.arrow.down") }
      }
      ToolbarItem(placement: .primaryAction) {
        Button("New project", systemImage: "plus") { editor = .create([]) }
          .disabled(workbench.projects.revision == nil || workbench.projects.saving)
          .accessibilityIdentifier("new-project")
      }
    }
    .sheet(item: $editor) { edit in
      MobileProjectEditor(workbench: workbench, edit: edit) { id in
        editor = nil
        if case .create = edit { inspect(id) }
      }
    }
  }

  private func projectRow(_ project: AccountProject, summary: ProjectSummary) -> some View {
    HStack(spacing: 12) {
      Button {
        if !workbench.canOpenCoordinator(project) { inspect(project.id) }
        else { workbench.openCoordinator(project); open() }
      } label: {
        HStack(alignment: .top, spacing: 12) {
          Image(systemName: project.icon.symbol).foregroundStyle(project.icon.color).frame(width: 20)
          VStack(alignment: .leading, spacing: 4) {
            HStack {
              Text(project.name).font(.body.weight(.medium)).lineLimit(1)
              if project.pinned && !project.archived { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.secondary) }
              Spacer(minLength: 0)
              if summary.latest != nil {
                Text(ChatMenu.age(of: summary.activity, now: .now)).font(.caption).foregroundStyle(.secondary)
              }
            }
            if let latest = summary.latest {
              VStack(alignment: .leading, spacing: 2) {
                Text(latest.session.displayName).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                SessionDetails(session: latest.session)
              }
            }
            HStack(spacing: 10) {
              Text("\(summary.count) \(summary.count == 1 ? "session" : "sessions")")
              if summary.working > 0 { Text("\(summary.working) working").foregroundStyle(.blue) }
              if summary.waiting > 0 { Text("\(summary.waiting) waiting").foregroundStyle(.red) }
            }.font(.caption).foregroundStyle(.secondary)
          }
        }.contentShape(Rectangle())
      }
      .accessibilityHint(workbench.canOpenCoordinator(project) ? "Open coordinator" : "Show sessions")
      .accessibilityIdentifier("project-row")
      Button { inspect(project.id) } label: {
        Image(systemName: "list.bullet").frame(width: 44, height: 44).contentShape(Rectangle())
      }
      .accessibilityLabel("Sessions in \(project.name)")
    }
    .buttonStyle(.plain)
    .contextMenu {
      Button("View sessions", systemImage: "list.bullet") { inspect(project.id) }
      ProjectMenu(workbench: workbench, project: project) { editor = $0 }
    }
    .swipeActions(allowsFullSwipe: false) {
      Button("Sessions", systemImage: "list.bullet") { inspect(project.id) }.tint(.blue)
      if !project.archived {
        Button(project.pinned ? "Unpin" : "Pin", systemImage: project.pinned ? "pin.slash" : "pin") {
          workbench.updateProject(project) { $0.pinned.toggle() }
        }.tint(.orange)
      }
    }
  }
}
