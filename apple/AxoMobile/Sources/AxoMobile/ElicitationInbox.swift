import AxoMobileModel
import AxoProtocol
import SwiftUI

struct RequestsBell: View {
  var phone: PhoneWorkbench
  var open: () -> Void
  var showsLabel = false

  var body: some View {
    let count = phone.pendingQuestions.count
    Group {
      Button(action: open) {
        HStack(spacing: 11) {
          Image(systemName: "bell")
            .foregroundStyle(count > 0 ? Color.orange : Color.secondary)
            .frame(width: showsLabel ? 18 : 44, height: showsLabel ? 37 : 44)
            .overlay(alignment: .topTrailing) {
              if !showsLabel, count > 0 { badge(count) }
            }
          if showsLabel {
            Text("Requests")
            Spacer()
            if count > 0 { badge(count) }
          }
        }
        .font(.callout)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(count == 0)
      .accessibilityLabel("Requests, \(count) pending")
      .accessibilityIdentifier("elicitation-bell")
    }
  }
  private func badge(_ count: Int) -> some View {
    Text("\(count)").font(.caption2.bold()).padding(4)
      .background(.red, in: Capsule()).foregroundStyle(.white)
  }
}

/// Answer in place, or open the originating session for context.
struct RequestsInbox: View {
  var phone: PhoneWorkbench
  var openConversation: (UUID, SessionID) -> Void
  @State private var showingSettings = false

  private func request(_ question: AskedQuestion) -> some View {
    let host = phone.hosts.host(question.hostID)
    let id = question.elicitation.sessionId
    let session = phone.session(id, on: question.hostID)
    let online = phone.link == .connected && host?.status == .online
    return VStack(alignment: .leading, spacing: 0) {
      Button { openConversation(question.hostID, id) } label: {
        HStack(spacing: 10) {
          Text(RequestPresentation.origin(host: host?.label, conversation: session?.displayName))
            .font(.caption).foregroundStyle(.secondary)
            .lineLimit(1).truncationMode(.tail)
          if !online {
            Text("Offline").font(.caption2).foregroundStyle(.secondary)
          }
          Spacer(minLength: 0)
          Image(systemName: "arrow.up.right").font(.footnote).foregroundStyle(.secondary)
        }.frame(minHeight: 44).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityIdentifier("request-conversation")
      ElicitationCards(phone: phone, questions: [question], canAnswer: online, inline: false)
    }
  }
  @Environment(\.dismiss) private var dismiss

  private var questions: [AskedQuestion] {
    RequestPresentation.pending(phone.pendingQuestions, now: Int64(Date.now.timeIntervalSince1970 * 1_000))
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 12) {
          if questions.isEmpty {
            ContentUnavailableView("You’re all caught up.", systemImage: "tray")
              .accessibilityIdentifier("requests-empty")
          }
          ForEach(questions) { question in
            request(question)
          }
        }
        .frame(maxWidth: 640).padding(.horizontal, 18).padding(.vertical, 12)
      }
      .accessibilityIdentifier("requests-list")
      .navigationTitle(questions.isEmpty ? "Requests" : "Requests (\(questions.count))")
      .navigationBarTitleDisplayMode(.inline)
      .onChange(of: phone.pendingQuestions.isEmpty) { _, empty in
        if empty { dismiss() }
      }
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
