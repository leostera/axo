import AxoMobileModel
import AxoProtocol
import SwiftUI

/// Every action retains the exact checkpoint that opened it, including when a reply arrives
/// while the person is naming a fork or editing an earlier prompt.
struct BranchSheet: Identifiable {
  enum Intent { case fork, edit, backtrack }
  enum Content {
    case change(Intent, ChatMessage, BranchSource)
    case version(BranchEntry, BranchHistory)
  }
  let id = UUID()
  let content: Content
}

struct BranchControls: View {
  let phone: PhoneWorkbench
  let actions: ConversationRowActions

  var body: some View {
    if let history = phone.branchHistory {
      if history.tips.count > 1 {
        chooser("Branches", icon: "arrow.triangle.branch", entries: history.tips, history: history)
      }
      if !history.versions.isEmpty {
        chooser("Versions", icon: "clock.arrow.circlepath", entries: history.versions, history: history)
      }
    }
  }

  private func chooser(_ title: String, icon: String, entries: [BranchEntry], history: BranchHistory) -> some View {
    Menu {
      Section(title) {
        ForEach(entries) { entry in
          Button { actions.follow(entry, history: history) } label: {
            if history.target == entry.id { Label(entry.name, systemImage: "checkmark") }
            else { Text(history.title(entry)) }
            if let host = phone.hosts.metadata.first(where: { $0.hostId == entry.hostId }) { Text(host.label) }
          }
        }
      }
    } label: {
      Image(systemName: icon).frame(width: 34, height: 44).contentShape(Rectangle())
    }
    .accessibilityLabel(title)
    .disabled(phone.branches.changing)
  }
}

/// Compact links appear at the record where two paths diverge.
struct BranchTrail: View {
  let cursor: Int64
  let actions: ConversationRowActions

  var body: some View {
    if let history = actions.phone?.branchHistory {
      let children = history.children(at: cursor)
      let versions = history.versions(at: cursor)
      let origin = history.current?.parent?.cursor == cursor ? history.origin : nil
      if !children.isEmpty || !versions.isEmpty || origin != nil {
        VStack(alignment: .leading, spacing: 8) {
          if let origin {
            Button { actions.follow(origin, history: history, at: cursor) } label: {
              Label("Forked from \(origin.name)", systemImage: "arrow.turn.up.left")
            }
          }
          if children.count == 1, let fork = children.first {
            Button { actions.follow(fork, history: history, at: cursor) } label: {
              Label("Forked to \(fork.name)", systemImage: "arrow.triangle.branch")
            }
          } else if !children.isEmpty {
            Menu {
              ForEach(children) { fork in Button(fork.name) { actions.follow(fork, history: history, at: cursor) } }
            } label: { Label("\(children.count) forks", systemImage: "arrow.triangle.branch") }
          }
          if versions.count == 1, let previous = versions.first {
            Button { actions.follow(previous, history: history) } label: {
              Label(history.title(previous), systemImage: "clock.arrow.circlepath")
            }
          } else if !versions.isEmpty {
            Menu {
              ForEach(versions) { entry in Button(history.title(entry)) { actions.follow(entry, history: history) } }
            } label: { Label("\(versions.count) versions", systemImage: "clock.arrow.circlepath") }
          }
        }
        .font(.footnote.weight(.medium))
        .foregroundStyle(.secondary)
        .buttonStyle(.plain)
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 8)
      }
    }
  }
}

struct BranchSheetView: View {
  let sheet: BranchSheet
  let phone: PhoneWorkbench

  var body: some View {
    NavigationStack {
      switch sheet.content {
      case .change(let intent, let message, let source):
        BranchEditor(phone: phone, intent: intent, message: message, source: source)
      case .version(let entry, let history):
        SavedBranchView(phone: phone, entry: entry, history: history)
      }
    }
    .interactiveDismissDisabled(phone.branches.changing)
  }
}

private struct BranchEditor: View {
  let phone: PhoneWorkbench
  let intent: BranchSheet.Intent
  let message: ChatMessage
  let source: BranchSource
  @Environment(\.dismiss) private var dismiss
  @State private var text: String
  @State private var destination: UUID
  @State private var folder = ""
  @State private var error: String?
  @State private var requestID = UUID()
  @FocusState private var focused: Bool

  init(phone: PhoneWorkbench, intent: BranchSheet.Intent, message: ChatMessage, source: BranchSource) {
    self.phone = phone
    self.intent = intent
    self.message = message
    self.source = source
    _destination = State(initialValue: source.target.hostId)
    let name = phone.current?.selectedSession?.displayName ?? "Session"
    _text = State(initialValue: intent == .fork ? phone.branchHistory?.forkName(name) ?? name : message.text)
  }

  private var title: String {
    switch intent {
    case .fork: "Fork from here"
    case .backtrack: "Backtrack to here"
    case .edit: "Edit message"
    }
  }

  private var confirm: String {
    switch intent {
    case .fork: "Create fork"
    case .backtrack: "Backtrack"
    case .edit: "Send edit"
    }
  }

  private var choice: RemoteHost? { phone.hosts.metadata.first { $0.hostId == destination } }
  private var windows: Bool { choice?.hostKind == "windows" }
  private var name: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var skill: String? { message.skill.flatMap { SkillMentions.mentions($0, in: name) ? $0 : nil } }
  private var path: String { folder.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var validation: String? {
    switch intent {
    case .fork:
      if name.isEmpty || name.utf16.count > 80 { return "Use a name of 1–80 characters." }
      if choice?.status != .online { return "Choose an online computer." }
      if destination != source.target.hostId, !path.isEmpty, !path.hasPrefix("/"),
         !path.contains(#/^[A-Za-z]:[\\/]/#) { return "Enter an absolute folder path." }
    case .edit:
      if !message.canEdit || name.isEmpty { return "Enter a text message." }
      if SkillMentions.prompt(name, skill: skill).utf8.count > 16_000 { return "Message is too long." }
    case .backtrack: break
    }
    return nil
  }

  var body: some View {
    Form {
      if intent == .edit {
        Section {
          TextEditor(text: $text).focused($focused).frame(minHeight: 144)
            .accessibilityLabel("Edit message")
        } footer: {
          Text(skill.map { "Run $\($0) again." } ?? "Later replies will stay in version history.")
        }
      } else {
        Section {
          Text(message.text.isEmpty ? "Attachment" : message.text).foregroundStyle(.secondary).lineLimit(5)
        } footer: {
          if intent == .backtrack {
            Text("Keep everything through this message. Later activity will be saved in version history. Files and running commands stay as they are.")
          } else {
            Text("Copy the conversation through this message. The original stays intact.")
          }
        }
      }
      if intent == .fork {
        Section {
          TextField("Session name", text: $text).focused($focused)
          Picker("Machine", selection: $destination) {
            ForEach(phone.hosts.metadata, id: \.hostId) { host in
              Text(host.label + (host.status == .online ? "" : " (offline)")).tag(host.hostId)
            }
          }
          .onChange(of: destination) { folder = "" }
          if destination != source.target.hostId {
            TextField("Use original folder path", text: $folder)
              .textInputAutocapitalization(.never).autocorrectionDisabled()
              .accessibilityLabel("Destination folder")
          }
        } footer: {
          Text("Opens in \(windows ? "Codex" : "Pi"). Project files stay on the original machine.")
        }
      }
      if let reason = validation ?? error { Text(reason).foregroundStyle(.red).font(.callout) }
    }
    .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
      ToolbarItem(placement: .confirmationAction) {
        if phone.branches.changing { ProgressView() }
        else { Button(confirm) { submit() }.disabled(validation != nil) }
      }
    }
    .disabled(phone.branches.changing)
    .onAppear { focused = intent != .backtrack }
    .onChange(of: [text, destination.uuidString, folder]) { requestID = UUID(); error = nil }
  }

  private func submit() {
    guard let at = message.checkpoint, validation == nil else { return }
    let change: BranchRequest.Change
    switch intent {
    case .backtrack: change = .backtrack(at)
    case .edit: change = .edit(at, text: name, skill: skill)
    case .fork: change = .fork(at, name: name, destination: destination, folder: path.isEmpty ? nil : path, windows: windows)
    }
    let id = requestID
    Task {
      do {
        try await phone.changeBranch(source, requestID: id, change: change)
        dismiss()
      } catch { self.error = error.localizedDescription }
    }
  }
}

private struct SavedBranchView: View {
  let phone: PhoneWorkbench
  let entry: BranchEntry
  let history: BranchHistory
  @State private var reader: SavedBranchReader
  @Environment(\.dismiss) private var dismiss
  @State private var confirming = false
  @State private var fork: BranchSheet?
  @State private var failure: String?
  @State private var requestID = UUID()

  init(phone: PhoneWorkbench, entry: BranchEntry, history: BranchHistory) {
    self.phone = phone
    self.entry = entry
    self.history = history
    _reader = State(initialValue: SavedBranchReader(entry, revision: history.snapshot.revision))
  }

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 22) {
        if reader.loading { ProgressView().frame(maxWidth: .infinity) }
        else if reader.older != nil {
          Button("Load earlier messages") { Task { await reader.load(on: phone) } }
            .frame(maxWidth: .infinity)
        }
        if let error = reader.failure ?? failure { Text(error).foregroundStyle(.red).font(.callout) }
        ForEach(reader.transcript.messages) { message in
          ChatMessageView(message: message, forkSaved: {
            if let source = reader.source {
              fork = BranchSheet(content: .change(.fork, message, source))
            }
          })
        }
      }
      .padding()
    }
    .defaultScrollAnchor(.bottom)
    .navigationTitle(history.title(entry))
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() }.disabled(phone.branches.changing) }
      if history.versions.contains(where: { $0.id == entry.id }) {
        ToolbarItem(placement: .confirmationAction) {
          if phone.branches.changing { ProgressView() }
          else { Button("Restore") { confirming = true }.disabled(reader.source == nil) }
        }
      }
    }
    .confirmationDialog("Restore this version?", isPresented: $confirming, titleVisibility: .visible) {
      Button("Restore version") {
        guard let source = reader.source else { return }
        Task {
          do {
            try await phone.changeBranch(source, requestID: requestID, change: .restore)
            dismiss()
          } catch { failure = error.localizedDescription }
        }
      }
    } message: { Text("The current conversation will be saved in version history. Files stay as they are.") }
    .sheet(item: $fork) { sheet in BranchSheetView(sheet: sheet, phone: phone) }
    .task { await reader.load(on: phone) }
    .onDisappear { Task { await reader.close(on: phone) } }
  }
}
