import AxoCompanion
import AxoProtocol
import SwiftUI

struct BubblePicker: View {
  let sessions: SessionsModel
  let askAxo: () -> Void
  let select: (SessionID, String) -> Void
  let create: (String, @escaping (String) -> Void) -> Void
  let dismiss: () -> Void
  @State private var voice = BubbleVoice()
  @State private var preparation: Task<Void, Never>?
  @State private var progress: Double?
  @State private var offerDownload = false
  @State private var query = ""
  @State private var creating = false
  @State private var error: String?
  @FocusState private var focused: Bool

  private var recording: Bool { voice.isListening || voice.isTranscribing || preparation != nil }
  private var live: Bool { sessions.catalogConnection == .live }

  var body: some View {
    let route = BubbleRoute(query, sessions: sessions.sessions)
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("Where to?").font(.system(size: 23, weight: .bold, design: .rounded))
        Spacer()
        Button(action: askAxo) {
          Label("Ask Axo", systemImage: "bubble.left.and.text.bubble.right")
        }
        .buttonStyle(.bordered)
        .disabled(recording || creating)
        .help("Open your assistant across projects")
      }
      HStack(spacing: 10) {
        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
        TextField("Find a session or start a new task", text: $query)
          .textFieldStyle(.plain).font(.body).focused($focused)
          .disabled(recording || creating)
          .onSubmit { submit(route) }
        Button {
          if voice.isListening { voice.stop() } else { prepare(allowDownload: false) }
        } label: {
          Image(systemName: voice.isListening ? "stop.fill" : "mic.fill")
            .frame(width: 34, height: 34)
            .foregroundStyle(voice.isListening ? Color.white : Color.primary)
            .background(voice.isListening ? Color.red : Color.pink.opacity(0.14), in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(preparation != nil || voice.isTranscribing || creating || !live)
        .help(voice.isListening ? "Stop and transcribe" : "Speak to Axo on this Mac")
        .accessibilityLabel(voice.isListening ? "Stop and transcribe" : "Speak to Axo")
      }
      .padding(.leading, 13).padding(.trailing, 6).padding(.vertical, 6)
      .background(.background, in: Capsule())
      .overlay(Capsule().strokeBorder(Color.primary.opacity(0.09)))
      status(route)
      ScrollView {
        LazyVStack(spacing: 2) {
          ForEach(route.matches, id: \.self) { id in
            if let item = sessions.session(for: id) {
              Button { select(id, "") } label: {
                HStack(spacing: 12) {
                  Text(item.emoji ?? "💬").font(.title2).frame(width: 30)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.displayName).fontWeight(.medium)
                    Text(item.folder).font(.caption).foregroundStyle(.secondary).truncationMode(.middle)
                  }.lineLimit(1)
                  Spacer()
                  Circle().fill(SessionStatusStyle.color(item.status)).frame(width: 8, height: 8)
                    .accessibilityLabel(SessionStatusStyle.label(item.status))
                }
                .padding(.horizontal, 9).padding(.vertical, 7).contentShape(Rectangle())
              }.buttonStyle(.plain)
            }
          }
        }
      }
      .disabled(!live || creating || recording)
      Divider()
      Button { start(route.draft) } label: {
        Label(creating ? "Starting…" : "New session", systemImage: "plus.circle.fill")
          .font(.system(.body, design: .rounded, weight: .semibold))
      }
      .buttonStyle(.plain).disabled(!live || creating || recording)
      .keyboardShortcut("n", modifiers: .command)
    }
    .padding(.horizontal, 19).padding(.top, 32).padding(.bottom, 16)
    .background(.regularMaterial)
    .onAppear { focused = true }
    .onDisappear { preparation?.cancel(); voice.cancel() }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
      if voice.isListening { voice.cancel() }
    }
    .onExitCommand { dismiss() }
    .onChange(of: query) { _, _ in error = nil }
    .onChange(of: voice.transcript) { _, text in
      guard !text.isEmpty else { return }
      query = text
      submit(BubbleRoute(text, sessions: sessions.sessions))
    }
    .alert("Set up English dictation?", isPresented: $offerDownload) {
      Button("Download") { prepare(allowDownload: true) }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Download NVIDIA Parakeet Unified English (614 MB, Core ML by FluidInference). Your voice stays on this Mac. Click the mic again after setup to record.")
    }
  }

  @ViewBuilder private func status(_ route: BubbleRoute) -> some View {
    Group {
      if !live { Text("Waiting for Axo to connect…") }
      else if preparation != nil {
        if let progress { ProgressView("Downloading English dictation…", value: progress) }
        else { Text("Checking the speech model…") }
      } else if voice.isListening { Label("Listening…", systemImage: "waveform").foregroundStyle(.pink) }
      else if voice.isTranscribing { Text("Transcribing on this Mac…") }
      else if let message = error ?? voice.errorMessage { Text(message).foregroundStyle(.red) }
      else if query.isEmpty { Text("Try “Open design review” or “New session”.") }
      else if route.destination == .create { Text("Return starts a new chat. You can edit before sending.") }
      else if route.matches.isEmpty { Text("No matching session. Start a new one below.") }
      else if route.destination == .choose { Text("Choose a session below.") }
      else { Text("Press Return to open this session.") }
    }.font(.caption).foregroundStyle(.secondary)
  }

  private func submit(_ route: BubbleRoute) {
    guard live, !creating else { return }
    switch route.destination {
    case .create: start(route.draft)
    case .open(let id): select(id, "")
    case .choose: focused = true
    }
  }

  private func start(_ draft: String) {
    creating = true
    create(draft) { message in
      error = message
      creating = false
    }
  }

  private func prepare(allowDownload: Bool) {
    error = nil
    progress = nil
    preparation = Task { @MainActor in
      defer { preparation = nil }
      do {
        try await BubbleTranscriber.shared.prepare(allowDownload: allowDownload) { event in
          if case .downloading(let fraction) = event { Task { @MainActor in progress = fraction } }
        }
        guard !Task.isCancelled, !allowDownload, NSApp.isActive else { return }
        voice.start()
      } catch ParakeetError.modelNotReady { offerDownload = true }
      catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
  }
}
