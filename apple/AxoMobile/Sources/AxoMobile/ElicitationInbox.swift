import AxoMobileModel
import AxoProtocol
import SwiftUI

struct RequestsBell: View {
  var phone: PhoneWorkbench
  var open: () -> Void

  var body: some View {
    let count = phone.pendingQuestions.count
    Group {
      Button(action: open) {
        Image(systemName: count > 0 ? "bell.badge.fill" : "bell")
          .frame(width: 44, height: 44)
          .foregroundStyle(.primary)
          .overlay(alignment: .topTrailing) {
            if count > 0 { Text("\(count)").font(.caption2.bold()).padding(4).background(.red, in: Capsule()).foregroundStyle(.white) }
          }
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Requests, \(count) pending")
      .accessibilityIdentifier("elicitation-bell")
    }
  }
}

/// Answer in place, or open the originating session for context.
struct RequestsInbox: View {
  var phone: PhoneWorkbench
  var openConversation: (UUID, SessionID) -> Void
  @State private var showingSettings = false

  private func request(_ question: AskedQuestion) -> some View {
    let host = phone.hosts.hosts.first { $0.hostId == question.hostID }
    let id = question.elicitation.sessionId
    let session = host.flatMap { phone.sessions(of: $0).first { $0.sessionId == id } }
    let project = phone.projects.project(of: ProjectSession(hostId: question.hostID, sessionId: id))
    let online = phone.link == .connected && host?.status == .online
    return VStack(alignment: .leading, spacing: 0) {
      Button { openConversation(question.hostID, id) } label: {
        HStack(spacing: 10) {
          if let agent = session?.agent {
            Image(agent.logoName).resizable().scaledToFit().frame(width: 20, height: 20)
          }
          VStack(alignment: .leading, spacing: 2) {
            Text(session?.displayName ?? "Conversation").font(.subheadline.weight(.medium))
            Text([project?.name, host?.label, online ? nil : "Offline"].compactMap { $0 }.joined(separator: " · "))
              .font(.caption).foregroundStyle(.secondary)
          }.lineLimit(1)
          Spacer(minLength: 0)
          Image(systemName: "arrow.up.right").font(.footnote).foregroundStyle(.secondary)
        }.frame(minHeight: 44).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityIdentifier("request-conversation")
      ElicitationCards(phone: phone, questions: [question], canAnswer: online)
    }
  }
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 12) {
          if phone.pendingQuestions.isEmpty {
            ContentUnavailableView("You’re all caught up.", systemImage: "tray")
              .accessibilityIdentifier("requests-empty")
          }
          ForEach(phone.pendingQuestions) { question in
            request(question)
          }
        }
        .frame(maxWidth: 640).padding(.horizontal, 18).padding(.vertical, 12)
      }
      .accessibilityIdentifier("requests-list")
      .navigationTitle("Requests")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button("Settings", systemImage: "gearshape") { showingSettings = true }
            .accessibilityIdentifier("notification-settings")
        }
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
      .sheet(isPresented: $showingSettings) {
        NavigationStack {
          NotificationPreferencesView()
            .toolbar { ToolbarItem(placement: .confirmationAction) {
              Button("Done") { showingSettings = false }.accessibilityIdentifier("notification-settings-done")
            } }
        }
      }
    }
  }
}
