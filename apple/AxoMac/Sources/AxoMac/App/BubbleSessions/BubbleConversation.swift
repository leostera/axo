import AxoProtocol
import SwiftUI

struct BubbleConversation: View {
  let sessions: SessionsModel
  let id: SessionID
  let chat: BubbleChat
  @State var draft: String
  let rename: (String) -> Void
  @FocusState private var focused: Bool
  @State private var follow = true
  @State private var mascot = AxoMascot.installedAnimation?.makePuppet(artboard: AxoMascot.Contract.faceArtboard)

  private var session: TerminalSession? { sessions.session(for: id) }
  private var live: Bool { session != nil && sessions.catalogConnection == .live }
  private var canSend: Bool {
    live && !chat.isSending && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      transcript
      if let message = chat.errorMessage {
        Text(message).font(.callout).foregroundStyle(.red).padding(.horizontal)
      }
      if live { questions }
      composer
    }
    .background(.background)
    .onAppear { focused = true }
    .onChange(of: session) { _, updated in
      guard let updated else { return chat.stop() }
      chat.update(session: updated)
      rename(updated.displayName)
    }
  }

  private var header: some View {
    HStack(spacing: 8) {
      Circle().fill(live ? SessionStatusStyle.color(session?.status) : Color.secondary).frame(width: 8, height: 8)
      Text(live ? SessionStatusStyle.label(session?.status) : (session == nil ? "Session closed" : "Reconnecting…"))
        .fontWeight(.medium)
      if let session {
        Text(session.folder).lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)
      }
      Spacer()
      Button { sessions.openInTerminal(id) } label: { Image(systemName: "terminal") }
        .buttonStyle(.plain).disabled(!live).help("Open in Ghostty").accessibilityLabel("Open in Ghostty")
    }
    .font(.callout).padding(.horizontal, 20).padding(.vertical, 10)
  }

  private var transcript: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 18) {
          ForEach(chat.messages) { BubbleMessageRow(message: $0) }
          if session?.status == .working {
            HStack { ProgressView().controlSize(.small); Text("Working…").foregroundStyle(.secondary) }
          }
          Color.clear.frame(height: 1).id("chat-end")
            .onAppear { follow = true }.onDisappear { follow = false }
        }.padding(20)
      }
      .defaultScrollAnchor(.bottom)
      .overlay {
        if chat.messages.isEmpty && session?.status != .working && chat.errorMessage == nil {
          VStack(spacing: 12) {
            mascot?.view.frame(width: 84, height: 48)
            Text("What shall we work on?").font(.system(.title3, design: .rounded, weight: .medium))
          }.foregroundStyle(.secondary)
        }
      }
      .overlay(alignment: .bottomTrailing) {
        if !follow {
          Button { proxy.scrollTo("chat-end", anchor: .bottom) } label: { Image(systemName: "arrow.down") }
            .buttonStyle(.bordered).buttonBorderShape(.circle).padding().accessibilityLabel("Jump to latest message")
        }
      }
      .onChange(of: chat.messages.last) { _, _ in
        if follow { proxy.scrollTo("chat-end", anchor: .bottom) }
      }
    }
  }

  @ViewBuilder private var questions: some View {
    let model = sessions.elicitations
    let pending = model.questions(in: id)
    if !pending.isEmpty {
      ScrollView {
        VStack(spacing: 0) {
          ForEach(pending) { question in
            // Return belongs to the composer. Never make approval a default button here.
            QuestionRow(question: question, session: model.sessionName(id), answering: model.answering.contains(question.id),
              isFirst: false, showSession: { sessions.openInTerminal(id) },
              answer: { action, values, content in
                Task { await model.answer(question.id, action, values: values, content: content) }
              })
          }
          if let failure = model.failure { Text(failure).font(.caption).foregroundStyle(.red) }
        }
      }
      .frame(maxHeight: pending.contains(where: { $0.form != nil }) ? 340 : 190)
      .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
      .padding(.horizontal, 14)
    }
  }

  private var composer: some View {
    HStack(alignment: .bottom, spacing: 10) {
      TextField("Message this session", text: $draft, axis: .vertical)
        .textFieldStyle(.plain).lineLimit(1...7).font(.system(size: 15))
        .focused($focused).padding(.vertical, 7)
        .onSubmit(send)
      Button(action: send) {
        Image(systemName: "arrow.up").font(.body.bold())
          .frame(width: 32, height: 32).foregroundStyle(.white)
          .background(canSend ? Color.accentColor : .secondary.opacity(0.5), in: Circle())
      }
      .buttonStyle(.plain).accessibilityLabel("Send message").disabled(!canSend)
      .keyboardShortcut(.return, modifiers: .command)
    }
    .padding(.leading, 16).padding(.trailing, 8).padding(.vertical, 8)
    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 22))
    .overlay(RoundedRectangle(cornerRadius: 22).strokeBorder(Color.primary.opacity(0.1)))
    .padding(14)
  }

  private func send() {
    guard canSend else { return }
    let text = draft
    Task {
      if await chat.send(text), draft == text { draft = "" }
    }
  }
}

private struct BubbleMessageRow: View {
  let message: BubbleChatMessage
  @State private var showApp = false

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      switch message.role {
      case .user:
        Text(verbatim: message.text).padding(.horizontal, 15).padding(.vertical, 10)
          .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 18))
          .padding(.leading, 38).frame(maxWidth: .infinity, alignment: .trailing)
      case .assistant:
        Text(verbatim: message.text).lineSpacing(4).fixedSize(horizontal: false, vertical: true)
      case .system:
        Text(verbatim: message.text).font(.callout).foregroundStyle(.secondary)
      case .tool:
        DisclosureGroup("Tool output") {
          Text(verbatim: message.text).font(.system(.caption, design: .monospaced))
            .frame(maxWidth: .infinity, alignment: .leading)
        }.font(.callout).foregroundStyle(.secondary)
      }
      if let html = message.appHTML {
        Button(showApp ? "Hide interactive view" : "Show interactive view") { showApp.toggle() }
        if showApp { BubbleAppView(html: html, maxHeight: 500, toolContext: message.appContext) }
      }
    }.font(.system(size: 15)).textSelection(.enabled)
  }
}
