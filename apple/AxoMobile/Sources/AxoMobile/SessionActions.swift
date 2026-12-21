import AxoClient
import AxoMobileModel
import AxoProtocol
import AxoSessionUI
import SwiftUI

struct MobileRowAction: Identifiable {
  let id = UUID()
  enum Kind: String { case restart = "Restart", archive = "Archive", fork = "Fork" }
  let kind: Kind
  let entry: ChatMenuEntry
}

extension EnvironmentValues {
  @Entry var sessionAction: @MainActor (MobileRowAction) -> Void = { _ in }
}

extension PhoneWorkbench {
  func canArchive(_ entry: ChatMenuEntry) -> Bool {
    entry.host.status == .online && projects.project(of: entry.projectRef)?.coordinator != entry.projectRef
  }
}

struct SessionActions: View {
  let workbench: PhoneWorkbench
  let entry: ChatMenuEntry
  @Environment(\.sessionAction) private var perform
  var body: some View {
    Button("Fork…", systemImage: "arrow.triangle.branch") { perform(.init(kind: .fork, entry: entry)) }
    if entry.session.agent == .pi || entry.session.agent == nil {
      Button("Restart…", systemImage: "arrow.clockwise") { perform(.init(kind: .restart, entry: entry)) }
        .disabled(entry.host.status != .online)
    }
    Button("Archive…", systemImage: "archivebox", role: .destructive) { perform(.init(kind: .archive, entry: entry)) }
      .disabled(!workbench.canArchive(entry))
  }
}

struct SessionActionSheet: View {
  let workbench: PhoneWorkbench
  let action: MobileRowAction
  let showChat: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var pending = false
  @State private var failure: String?
  @State private var target: RemoteHost?
  @State private var source: SessionForkSnapshot?
  private var entry: ChatMenuEntry { action.entry }

  var body: some View {
    Group {
      if let target, let source {
        SessionForkSheet(machine: target.label, retry: workbench.pendingFork(to: target.reference)?.attempt) {
          try await workbench.planSessionFork(from: source, to: target.reference)
        } fork: { id, folder, agent in
          try await workbench.forkSession(from: source, to: target.reference, requestID: id, folder: folder, agent: agent)
          dismiss()
          showChat()
          return nil
        }
      } else {
        NavigationStack {
          List {
            Section {
              Text(entry.session.displayName).font(.headline)
              Text(entry.host.label).font(.subheadline).foregroundStyle(.secondary)
            }
            if action.kind == .fork {
              let choices = workbench.hosts.metadata.filter { $0.hostId != entry.host.hostId && $0.status == .online }
              Section("Fork on another machine") {
                ForEach(choices, id: \.hostId) { host in
                  Button(host.label) {
                    workbench.select(host: entry.host.hostId, session: entry.session.sessionId)
                    do { source = try workbench.forkSnapshot(); target = host }
                    catch { failure = error.localizedDescription }
                  }
                }
                if choices.isEmpty { Text("No other machines are online.") }
                Button("Open chat to fork at a message") {
                  workbench.select(host: entry.host.hostId, session: entry.session.sessionId)
                  dismiss()
                  showChat()
                }
              }
            } else {
              Text(action.kind == .archive ? "This closes the session and removes it from the list." : "Restarting Pi interrupts any work in progress. Your conversation stays on this machine.")
              Button(action.kind.rawValue, role: .destructive) {
                pending = true
                Task {
                  failure = await workbench.performSessionAction(entry, archive: action.kind == .archive)
                  pending = false
                  if failure == nil { dismiss() }
                }
              }.disabled(pending)
            }
            if let failure { Text(failure).foregroundStyle(.red) }
          }
          .navigationTitle(action.kind.rawValue + " session")
          .navigationBarTitleDisplayMode(.inline)
          .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(pending) } }
        }
      }
    }.interactiveDismissDisabled(pending).presentationDetents([.medium, .large])
  }
}
