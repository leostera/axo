import AxoMobileModel
import AxoProtocol
import SwiftUI

/// Search and filing are local until Send; creation reuses the existing project editor.
struct ProjectPickerSheet: View {
  let phone: PhoneWorkbench
  var voice: VoicePrompt?
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""
  @State private var creating: Creation?

  private struct Creation: Identifiable {
    let id = UUID()
    let destination: PhoneWorkbench.Selection?
    let credential: UUID
  }

  var body: some View {
    NavigationStack {
      List {
        Section {
          ForEach(MobileComposer.projectChoices(phone.projects.projects, query: query,
            activeID: phone.selection?.projectID)) { project in
            Button { choose(project.id) } label: {
              HStack(spacing: 10) {
                Image(systemName: project.icon.symbol).foregroundStyle(project.icon.color)
                Text(project.name).foregroundStyle(.primary)
                Spacer(minLength: 8)
                if project.id == phone.selection?.projectID {
                  Image(systemName: "checkmark").foregroundStyle(.tint)
                }
              }
            }
            .accessibilityLabel(project.name)
            .accessibilityAddTraits(project.id == phone.selection?.projectID ? .isSelected : [])
            .accessibilityIdentifier("draft-project-\(project.id.uuidString.lowercased())")
          }
          if MobileComposer.projectChoices(phone.projects.projects, query: query,
            activeID: phone.selection?.projectID).isEmpty {
            Text(phone.projects.revision == nil ? "Loading projects…" : "No projects found")
              .foregroundStyle(.secondary)
          }
        }
        if let error = phone.projects.error {
          Section {
            Text(error).foregroundStyle(.secondary)
            Button("Retry") { Task { await phone.refreshProjects() } }
          }
        }
        Section {
          Button("New project", systemImage: "plus") {
            creating = Creation(destination: phone.selection, credential: phone.agentDiscoveryRevision)
          }
            .disabled(phone.projects.revision == nil || phone.projects.saving)
            .accessibilityIdentifier("draft-new-project")
          Button { choose(nil) } label: {
            HStack {
              Label("Don't work in a project", systemImage: "xmark")
              Spacer(minLength: 8)
              if phone.selection?.projectID == nil { Image(systemName: "checkmark") }
            }
          }
          .accessibilityIdentifier("draft-no-project")
        }
      }
      .searchable(text: $query, prompt: "Search projects")
      .navigationTitle("Choose project")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
      .disabled(phone.isSending)
      .sheet(item: $creating) { intent in
        // Freeze intent at the tap, not when SwiftUI reevaluates the presentation's content.
        MobileProjectEditor(workbench: phone, edit: .create([])) { id in
          creating = nil
          if phone.selection == intent.destination, phone.agentDiscoveryRevision == intent.credential { choose(id) }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .task { if phone.projects.revision == nil { await phone.refreshProjects() } }
  }

  private func choose(_ id: UUID?) {
    if phone.selection?.projectID == id || phone.chooseDraftProject(id, voice: voice) { dismiss() }
  }
}
