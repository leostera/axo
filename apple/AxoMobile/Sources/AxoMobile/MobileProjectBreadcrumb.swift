import AxoMobileModel
import AxoProtocol
import SwiftUI

extension AccountProject.Icon {
  var symbol: String {
    switch self {
    case .folder: "folder"
    case .orbit: "circle.dotted.circle"
    case .bolt: "bolt"
    case .cube: "cube"
    case .layers: "square.3.layers.3d"
    case .cloud: "cloud"
    }
  }

  var color: Color {
    switch self {
    case .folder: .secondary
    case .orbit: .indigo
    case .bolt: .blue
    case .cube: .teal
    case .layers: .orange
    case .cloud: .cyan
    }
  }
}

struct MobileProjectBreadcrumb: View {
  let workbench: PhoneWorkbench
  @Environment(\.openProjectDirectory) private var open
  @Environment(\.openProjectUsage) private var usage
  @Environment(\.projectWorkspace) private var workspace
  @State private var editor: ProjectEdit?

  var body: some View {
    if let project = workbench.selectedProject {
      let lead = workbench.selection?.coordinator == true || (project.coordinator != nil
        && project.coordinator?.hostId == workbench.selection?.host
        && project.coordinator?.sessionId == workbench.selection?.session)
      HStack(spacing: 0) {
        Button { open(project.id) } label: {
          HStack(spacing: 6) {
            ProjectIcon(project: project)
            Text(project.name).lineLimit(1)
            if lead { Text("· Coordinator").foregroundStyle(.secondary).fixedSize() }
            Image(systemName: "chevron.right").font(.caption2)
          }
          .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading).contentShape(Rectangle())
        }
        .accessibilityLabel("Sessions in \(project.name)")
        if let workspace {
          Button { workspace.wrappedValue.toggle() } label: {
            Image(systemName: "sidebar.right").frame(width: 40, height: 36).contentShape(Rectangle())
          }
          .accessibilityLabel(workspace.wrappedValue ? "Close workspace" : "Open workspace")
          .accessibilityIdentifier("project-workspace-toggle")
        }
        Button { usage(project.id) } label: {
          Image(systemName: "chart.bar").frame(width: 40, height: 36).contentShape(Rectangle())
        }
        .accessibilityLabel("Project usage")
        .accessibilityIdentifier("conversation-project-usage")
        Menu {
          if !project.archived {
            Button("Coordinator", systemImage: "circle.dotted.circle") { workbench.openCoordinator(project) }
              .disabled(lead || !workbench.canOpenCoordinator(project))
            Button("New session", systemImage: "square.and.pencil") { workbench.beginNewChat(in: project.id) }
              .disabled(workbench.hosts.metadata.isEmpty)
            Button("Add sessions", systemImage: "plus") { editor = .add(project) }
          }
          ProjectSwitches(workbench: workbench, project: project)
          Button("All project sessions", systemImage: "list.bullet.rectangle") { open(project.id) }
          ProjectArchiveButton(workbench: workbench, project: project)
        } label: {
          Image(systemName: "list.bullet.rectangle").frame(width: 40, height: 36).contentShape(Rectangle())
        }
        .accessibilityLabel("Switch project session")
      }
      .font(.subheadline.weight(.medium)).buttonStyle(.plain)
      .padding(.leading, 15).padding(.trailing, 2)
      .sheet(item: $editor) { edit in
        MobileProjectEditor(workbench: workbench, edit: edit) { _ in editor = nil }
      }
    }
  }
}

private struct ProjectSwitches: View {
  let workbench: PhoneWorkbench
  let project: AccountProject

  var body: some View {
    let recent = workbench.hosts.directory.navigationEntries(in: project.id, limit: 13)
      .filter { $0.projectRef != project.coordinator }.prefix(12)
    if !recent.isEmpty {
      Section("Sessions") {
        ForEach(Array(recent), id: \.key) { entry in
          let selected = workbench.selection?.session == entry.session.sessionId && workbench.selection?.host == entry.host.hostId
          let activity = workbench.activity(of: entry)
          Button {
            workbench.select(host: entry.host.hostId, session: entry.session.sessionId)
          } label: {
            if selected { Label(entry.session.displayName, systemImage: "checkmark") }
            else if activity.needsAttention { Label(entry.session.displayName, systemImage: "questionmark.circle") }
            else if activity.working { Label(entry.session.displayName, systemImage: "hourglass") }
            else { Text(entry.session.displayName) }
          }
        }
      }
    }
  }
}

/// The transcript stays mounted as the rail is resized or opened on a narrow display.
struct MobileProjectWorkspace<Content: View>: View {
  let workbench: PhoneWorkbench
  let prefs: ChatListPreferences
  let content: Content
  @State private var closed = false
  @State private var presented = false
  @State private var fraction = ProjectWorkspaceLayout.defaultFraction
  @State private var dragStart: Double?

  init(workbench: PhoneWorkbench, prefs: ChatListPreferences, @ViewBuilder content: () -> Content) {
    self.workbench = workbench; self.prefs = prefs; self.content = content()
  }

  private var project: AccountProject? {
    workbench.selectedProject.flatMap { $0.archived ? nil : $0 }
  }

  var body: some View {
    GeometryReader { geometry in
      let wide = ProjectWorkspaceLayout.canSplit(width: geometry.size.width)
      let split = project != nil && wide && !closed
      HStack(spacing: 0) {
        content
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .environment(\.projectWorkspace, project == nil ? nil : Binding(
            get: { split || presented },
            set: { if wide { closed = !$0 } else { presented = $0 } }))
        if split, let project {
          Rectangle().fill(.separator).frame(width: 6).contentShape(Rectangle())
            .gesture(DragGesture().onChanged { value in
              if dragStart == nil { dragStart = fraction }
              fraction = ProjectWorkspaceLayout.fraction((dragStart ?? fraction) - value.translation.width / geometry.size.width)
            }.onEnded { _ in dragStart = nil })
            .onTapGesture(count: 2) { fraction = ProjectWorkspaceLayout.defaultFraction }
            .accessibilityLabel("Resize workspace")
            .accessibilityValue("\(Int(fraction * 100)) percent")
            .accessibilityAdjustableAction { direction in
              fraction = ProjectWorkspaceLayout.fraction(fraction + (direction == .increment ? 0.02 : -0.02))
            }
          MobileProjectRail(workbench: workbench, prefs: prefs, project: project,
            close: { closed = true }, opened: { presented = false })
            .frame(width: geometry.size.width * fraction)
        }
      }
      .sheet(isPresented: $presented) {
        if let project {
          MobileProjectRail(workbench: workbench, prefs: prefs, project: project,
            close: { presented = false }, opened: { presented = false })
            .presentationDetents([.large])
        }
      }
      .onChange(of: wide) { _, wide in if wide { presented = false } }
    }
    .onChange(of: project?.id) { closed = false; presented = false }
    .onChange(of: workbench.selection) { presented = false }
  }
}

/// Windows and counters come from maintained per-project indexes, never a scan of all sessions.
private struct MobileProjectRail: View {
  let workbench: PhoneWorkbench
  let prefs: ChatListPreferences
  let project: AccountProject
  let close: () -> Void
  let opened: () -> Void
  @Environment(\.openProjectDirectory) private var openDirectory
  @Environment(\.openProjectUsage) private var usage
  @State private var query = ""
  @State private var folded: Set<SessionDirectory.WorkspaceGroup> = []
  @State private var matches: [SessionDirectory.WorkspaceGroup: [ChatMenuEntry]] = [:]
  @State private var matchCounts: [SessionDirectory.WorkspaceGroup: Int] = [:]
  @State private var editor: ProjectEdit?
  private struct SearchKey: Equatable {
    let query: String; let revision: Int; let project: UUID; let name: String; let selected: ProjectSession?
  }
  private var selected: ProjectSession? {
    guard let destination = workbench.selection, let session = destination.session else { return nil }
    return ProjectSession(hostId: destination.host, sessionId: session)
  }
  private var directory: SessionDirectory { workbench.hosts.directory }

  private func entries(_ group: SessionDirectory.WorkspaceGroup) -> [ChatMenuEntry] {
    if query.isEmpty { return directory.workspaceEntries(in: project.id, group: group, keeping: selected) }
    return matches[group] ?? []
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 4) {
        Button { openDirectory(project.id) } label: {
          Label("Sessions · \(directory.summary(project.id).count)", systemImage: "list.bullet.rectangle")
            .lineLimit(1).font(.subheadline.weight(.semibold)).labelStyle(.titleAndIcon)
        }
        Spacer(minLength: 0)
        Button("Add sessions", systemImage: "plus") { editor = .add(project) }
          .disabled(workbench.projects.revision == nil || workbench.projects.saving)
        Button("New session", systemImage: "square.and.pencil") { workbench.beginNewChat(in: project.id); opened() }
          .disabled(workbench.hosts.metadata.isEmpty || workbench.projects.saving)
        Button("Usage", systemImage: "chart.bar") { usage(project.id) }
        Button("Close workspace", systemImage: "sidebar.right") { close() }
          .accessibilityIdentifier("project-workspace-close")
        Button("Project settings", systemImage: "gearshape") { editor = .edit(project) }
      }
      .labelStyle(.iconOnly).buttonStyle(.plain).padding(.horizontal, 12).frame(minHeight: 48)
      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
        TextField("Search sessions", text: $query).textInputAutocapitalization(.never).autocorrectionDisabled()
          .accessibilityLabel("Search workspace sessions")
        if !query.isEmpty { Button("Clear search", systemImage: "xmark.circle.fill") { query = "" }.labelStyle(.iconOnly) }
      }
      .font(.subheadline).padding(10).background(.quaternary, in: RoundedRectangle(cornerRadius: 10)).padding(10)
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 2) {
          if project.coordinator == nil && query.isEmpty {
            Button("Coordinator", systemImage: "circle.dotted.circle") {
              workbench.openCoordinator(project); opened()
            }.disabled(!workbench.canOpenCoordinator(project)).padding(12)
          }
          ForEach(SessionDirectory.WorkspaceGroup.allCases, id: \.self) { group in
            let rows = entries(group)
            let count = query.isEmpty ? directory.workspaceCount(in: project.id, group: group) : matchCounts[group] ?? 0
            if count > 0 {
              Button {
                if !folded.insert(group).inserted { folded.remove(group) }
              } label: {
                HStack {
                  Text("\(group.title) · \(count)")
                  Spacer()
                  Image(systemName: folded.contains(group) ? "chevron.right" : "chevron.down").font(.caption2)
                }.font(.footnote.weight(.semibold)).foregroundStyle(.secondary).padding(12)
              }.buttonStyle(.plain).accessibilityAddTraits(.isHeader)
              if !folded.contains(group) {
                ForEach(rows, id: \.key) { entry in member(entry) }
              }
            }
          }
          if SessionDirectory.WorkspaceGroup.allCases.allSatisfy({ entries($0).isEmpty }) {
            Text(query.isEmpty ? "Start a session or add one to this project." : "No matching sessions")
              .font(.callout).foregroundStyle(.secondary).padding()
          }
          if SessionDirectory.WorkspaceGroup.allCases.contains(where: { directory.workspaceCount(in: project.id, group: $0) > 50 }) {
            Button("Show all \(directory.summary(project.id).count) sessions") { openDirectory(project.id) }.padding()
          }
        }
      }
    }
    .background(ChatColors.background)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("project-workspace")
    .task(id: SearchKey(query: query, revision: directory.summary(project.id).revision,
                        project: project.id, name: project.name, selected: selected)) {
      guard !query.isEmpty else { matches = [:]; matchCounts = [:]; return }
      do {
        try await Task.sleep(for: .milliseconds(120))
        var found: [SessionDirectory.WorkspaceGroup: [ChatMenuEntry]] = [:], counts: [SessionDirectory.WorkspaceGroup: Int] = [:]
        for group in SessionDirectory.WorkspaceGroup.allCases {
          var options = DirectorySearch.Options()
          options.workspaceGroup = group
          options.order = group == .working ? .name : .activity
          let result = try await directory.searchSessionRows(query, project: project.id, options: options)
          var entries = result.entries
          counts[group] = result.total
          if let selected, !entries.contains(where: { $0.projectRef == selected }) {
            options.session = selected
            let kept = try await directory.searchResults(query, limit: 1, project: project.id, options: options)
            if let entry = kept.first {
              if entries.count == 50 { entries.removeLast() }
              entries.append(entry)
              entries.sort(by: group == .working ? ChatMenu.compareTitles : ChatMenu.isMoreRecent)
            }
          }
          found[group] = entries
        }
        try Task.checkCancellation()
        matches = found; matchCounts = counts
      } catch is CancellationError { return } catch { matches = [:]; matchCounts = [:] }
    }
    .onChange(of: query) { folded = [] }
    .sheet(item: $editor) { edit in
      MobileProjectEditor(workbench: workbench, edit: edit) { _ in editor = nil }
    }
  }

  private func member(_ entry: ChatMenuEntry) -> some View {
    let state = workbench.activity(of: entry)
    let unread = prefs.seen.isUnseen(entry.session) && selected != entry.projectRef
    let subtitle = [entry.projectRef == project.coordinator ? "Coordinator" : nil,
      entry.session.agent?.displayName, entry.host.label, entry.session.folderName].compactMap { $0 }.joined(separator: " · ")
    return Button {
      if entry.projectRef == project.coordinator { workbench.openCoordinator(project) }
      else { workbench.select(host: entry.host.hostId, session: entry.session.sessionId) }
      opened()
    } label: {
      HStack(alignment: .top, spacing: 8) {
        SessionIcon(session: entry.session)
        VStack(alignment: .leading, spacing: 3) {
          Text(entry.session.displayName).font(.callout.weight(unread ? .semibold : .regular)).lineLimit(1)
          SessionDetails(session: entry.session, wrap: true)
          Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }.frame(maxWidth: .infinity, alignment: .leading)
        HStack(spacing: 8) {
          Text(ChatMenu.age(of: ChatMenu.activity(entry.session), now: .now)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
          SessionMarker(busy: state.working, needs: state.needsAttention, unread: unread, stopped: state.stopped)
        }.frame(height: 18)
      }
      .padding(10).background(selected == entry.projectRef ? Color.primary.opacity(0.07) : .clear,
        in: RoundedRectangle(cornerRadius: 9)).contentShape(Rectangle())
    }
    .buttonStyle(.plain).padding(.horizontal, 4)
    .accessibilityAddTraits(selected == entry.projectRef ? .isSelected : [])
    .contextMenu {
      Button(prefs.pins.contains(entry.session.sessionId) ? "Unpin" : "Pin to the top",
             systemImage: prefs.pins.contains(entry.session.sessionId) ? "pin.fill" : "pin") {
        prefs.togglePin(entry.session.sessionId)
      }
      SessionActions(workbench: workbench, entry: entry)
    }
  }
}

extension EnvironmentValues {
  @Entry var projectWorkspace: Binding<Bool>?
  @Entry var openProjectDirectory: @MainActor (UUID) -> Void = { _ in }
}
