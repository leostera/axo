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
           systemImage: project.archived ? "clock.arrow.circlepath" : "archivebox") {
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
        Button(project.pinned ? "Unpin project" : "Pin project", systemImage: project.pinned ? "pin.fill" : "pin") {
          workbench.updateProject(project) { $0.pinned.toggle() }
        }
        Button("Edit project", systemImage: "pencil") { editor(.edit(project)) }
        Button("Add sessions", systemImage: "plus") { editor(.add(project)) }
      }
      ProjectArchiveButton(workbench: workbench, project: project)
    }.disabled(workbench.projects.saving)
  }
}

private struct ProjectListView: View {
  enum Filter: String, CaseIterable { case active = "Active", pinned = "Pinned", archived = "Archived" }
  let workbench: PhoneWorkbench
  let inspect: (UUID) -> Void
  let open: () -> Void
  @State private var query = ""
  @State private var filter = Filter.active
  @State private var byName = false
  @State private var results = DirectorySearch.ProjectResults()
  @State private var limit = 200
  @State private var requestedQuery: String?
  private struct SearchKey: Equatable {
    let query: String
    let revision: Int?
    let activity: Int
    let filter: Filter
    let byName: Bool
    let limit: Int
  }
  @State private var editor: ProjectEdit?

  private func count(_ group: Filter) -> Int {
    switch group {
    case .active: results.active
    case .pinned: results.pinned
    case .archived: results.archived
    }
  }

  var body: some View {
    let rows = results.projects
    List {
      DirectoryStatus(workbench: workbench)
      Picker("Projects", selection: $filter) {
        ForEach(Filter.allCases, id: \.self) { group in
          Text("\(group.rawValue) \(count(group))").tag(group)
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
        ProjectDirectoryRow(workbench: workbench, project: project, summary: workbench.hosts.directory.summary(project.id),
                            inspect: inspect, open: open, edit: { editor = $0 })
      }
      if results.total > rows.count { Button("Load more projects") { limit += 200 } }
    }
    .listStyle(.plain)
    .navigationTitle("Projects")
    .navigationBarTitleDisplayMode(.inline)
    .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search projects")
    .textInputAutocapitalization(.never).autocorrectionDisabled()
    .refreshable { await workbench.refreshProjects() }
    .onChange(of: query) { limit = 200 }
    .onChange(of: filter) { limit = 200 }
    .task(id: SearchKey(query: query, revision: workbench.projects.revision,
                       activity: byName ? 0 : workbench.hosts.directory.projectActivityRevision,
                       filter: filter, byName: byName, limit: limit)) {
      let debounce = requestedQuery != query
      requestedQuery = query
      do {
        if debounce && !query.isEmpty { try await Task.sleep(for: .milliseconds(120)) }
        let found = try await workbench.hosts.directory.projectSearchResults(query,
          archived: filter == .archived, pinned: filter == .pinned, byName: byName, limit: limit)
        try Task.checkCancellation()
        results = found
      } catch is CancellationError { return } catch { results = .init() }
    }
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


}
