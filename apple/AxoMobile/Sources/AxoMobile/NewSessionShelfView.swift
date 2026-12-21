import AxoMobileModel
import AxoProtocol
import SwiftUI

/// The uncreated session's destination, tucked behind the editor rather than in its toolbar.
struct NewSessionShelfView: View {
  let phone: PhoneWorkbench
  var voice: VoicePrompt?
  @State private var showingProjects = false

  var body: some View {
    HStack(spacing: 8) {
      HostPicker(phone: phone, voice: voice, showName: true)
      Button { showingProjects = true } label: {
        HStack(spacing: 6) {
          if let project = phone.selectedProject {
            ProjectIcon(project: project)
          } else {
            Image(systemName: "folder")
          }
          Text(phone.selectedProject?.name ?? "Choose project").lineLimit(1)
          Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold))
        }
        .font(.caption)
        .foregroundStyle(phone.selectedProject == nil ? Color.secondary : Color.primary)
        .padding(.horizontal, 8)
        .frame(minHeight: 36)
        .background(Color.primary.opacity(phone.selectedProject == nil ? 0.04 : 0.08),
          in: RoundedRectangle(cornerRadius: 8))
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Project: \(phone.selectedProject?.name ?? "Choose project")")
      .accessibilityIdentifier("draft-project-picker")
      .sheet(isPresented: $showingProjects) {
        ProjectPickerSheet(phone: phone, voice: voice)
      }
      Spacer(minLength: 0)
    }
    .disabled(phone.isSending)
    .padding(.horizontal, 12).padding(.top, 7).padding(.bottom, 18)
    .background(.regularMaterial, in: UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22))
    .padding(.horizontal, 12)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("New session destination")
    .accessibilityIdentifier("new-session-shelf")
  }
}
