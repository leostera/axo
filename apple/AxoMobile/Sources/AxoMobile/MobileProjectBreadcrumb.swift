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
  @State private var editor: ProjectEdit?

  var body: some View {
    if let project = workbench.selectedProject {
      let lead = workbench.selection?.coordinator == true || (project.coordinator != nil
        && project.coordinator?.hostId == workbench.selection?.host
        && project.coordinator?.sessionId == workbench.selection?.session)
      HStack(spacing: 0) {
        Button { open(project.id) } label: {
          HStack(spacing: 6) {
            Image(systemName: project.icon.symbol).foregroundStyle(project.icon.color)
            Text(project.name).lineLimit(1)
            if lead { Text("· Coordinator").foregroundStyle(.secondary).fixedSize() }
            Image(systemName: "chevron.right").font(.caption2)
          }
          .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading).contentShape(Rectangle())
        }
        .accessibilityLabel("Sessions in \(project.name)")
        Button { usage(project.id) } label: {
          Image(systemName: "chart.bar").frame(width: 40, height: 36).contentShape(Rectangle())
        }
        .accessibilityLabel("Project usage")
        .accessibilityIdentifier("conversation-project-usage")
        Menu {
          if !project.archived {
            Button("Coordinator", systemImage: "person.badge.key") { workbench.openCoordinator(project) }
              .disabled(lead || !workbench.canOpenCoordinator(project))
            Button("New session", systemImage: "square.and.pencil") { workbench.beginNewChat(in: project.id) }
              .disabled(workbench.hosts.hosts.isEmpty)
            Button("Add sessions", systemImage: "plus") { editor = .add(project) }
          }
          ProjectSwitches(workbench: workbench, project: project)
          Button("All project sessions", systemImage: "list.bullet") { open(project.id) }
          ProjectArchiveButton(workbench: workbench, project: project)
        } label: {
          Image(systemName: "rectangle.stack").frame(width: 40, height: 36).contentShape(Rectangle())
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
    let recent = workbench.directoryEntries.lazy.filter {
      $0.projectRef != project.coordinator && workbench.projects.project(of: $0.projectRef)?.id == project.id
    }.prefix(12)
    if !recent.isEmpty {
      Section("Recent sessions") {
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

extension EnvironmentValues {
  @Entry var openProjectDirectory: @MainActor (UUID) -> Void = { _ in }
}
