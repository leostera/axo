import AxoMobileModel
import AxoProtocol
import SwiftUI

/// A row observes only its project's counters and lightweight latest-session snapshot.
struct ProjectDirectoryRow: View {
  let workbench: PhoneWorkbench
  let project: AccountProject
  let summary: SessionDirectory.Summary
  let inspect: (UUID) -> Void
  let open: () -> Void
  let edit: (ProjectEdit) -> Void

  var body: some View {
    HStack(spacing: 12) {
      Button {
        if !workbench.canOpenCoordinator(project) { inspect(project.id) }
        else { workbench.openCoordinator(project); open() }
      } label: {
        HStack(alignment: .top, spacing: 12) {
          ProjectIcon(project: project).frame(width: 20)
          VStack(alignment: .leading, spacing: 4) {
            HStack {
              Text(project.name).font(.body.weight(.medium)).lineLimit(1)
              if project.pinned && !project.archived { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.secondary) }
              Spacer(minLength: 0)
              if summary.latest != nil {
                Text(ChatMenu.age(of: summary.activity, now: .now)).font(.caption).foregroundStyle(.secondary)
              }
              SessionMarker(busy: summary.working > 0, needs: summary.waiting > 0, unread: summary.unread > 0)
            }
            if let latest = summary.latest {
              VStack(alignment: .leading, spacing: 2) {
                Text(latest.session.displayName).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                SessionDetails(session: latest.session, wrap: true)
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
        Image(systemName: "sidebar.right").frame(width: 44, height: 44).contentShape(Rectangle())
      }
      .accessibilityLabel("Sessions in \(project.name)")
    }
    .buttonStyle(.plain)
    .contextMenu {
      Button("View sessions", systemImage: "list.bullet") { inspect(project.id) }
      ProjectMenu(workbench: workbench, project: project) { edit($0) }
    }
    .swipeActions(allowsFullSwipe: false) {
      Button("Sessions", systemImage: "list.bullet.rectangle") { inspect(project.id) }.tint(.blue)
      if !project.archived {
        Button(project.pinned ? "Unpin" : "Pin", systemImage: project.pinned ? "pin.fill" : "pin") {
          workbench.updateProject(project) { $0.pinned.toggle() }
        }.tint(.orange)
      }
    }
  }
}
