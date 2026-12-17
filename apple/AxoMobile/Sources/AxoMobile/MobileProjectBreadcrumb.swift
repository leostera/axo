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
  var body: some View {
    if let project = workbench.selectedProject {
      Button { open(project.id) } label: {
        HStack(spacing: 4) {
          Image(systemName: project.icon.symbol).foregroundStyle(project.icon.color)
          Text(project.name).lineLimit(1)
          if workbench.selection?.coordinator == true || (project.coordinator != nil && project.coordinator?.hostId == workbench.selection?.host && project.coordinator?.sessionId == workbench.selection?.session) {
            Text("· Coordinator").font(.caption)
          }
          Image(systemName: "rectangle.stack").font(.caption2)
          Image(systemName: "chevron.right").font(.caption2)
        }.font(.caption.weight(.medium))
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Sessions in \(project.name)")
    }
  }
}

extension EnvironmentValues {
  @Entry var openProjectDirectory: @MainActor (UUID) -> Void = { _ in }
}
