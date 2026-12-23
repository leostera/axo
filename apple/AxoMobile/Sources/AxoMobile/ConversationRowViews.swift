import AxoMobileModel
import AxoProtocol
import SwiftUI

// The pieces of the conversation's list. Each reads what it shows itself, so a change redraws
// that piece and not the list: the list reads only its rows, which change when one is added.

/// One row of the conversation. It reads its own row, so it redraws when its row changes and when
/// nothing else does; its inputs are references, so the list redrawing (a row added) leaves it be.
struct ConversationItemView: View {
  let item: ConversationFeed.Item
  let feed: ConversationFeed
  let actions: ConversationRowActions

  /// The room under each row. A tool followed by another in its block has none: they join.
  static let gap: CGFloat = 30

  var body: some View {
    VStack(spacing: 0) { content }
      .padding(.bottom, bottomGap)
  }

  private var bottomGap: CGFloat {
    if case .message(let shown) = item.row, shown.message.systemEvent != nil { return 8 }
    return item.disclosure?.expanded == false ? Self.gap : item.group.map { !$0.last } == true ? 0 : Self.gap
  }

  @ViewBuilder private var content: some View {
    switch item.row {
    case .message(let shown):
      if let disclosure = item.disclosure {
        ToolGroupHeader(disclosure: disclosure) { feed.toggleGroup(item.id) }
        if !disclosure.expanded {
          ForEach(item.groupImageIDs, id: \.self) { id in
            if let imageRow = feed.item(id) {
              CollapsedToolImages(item: imageRow)
            }
          }
        }
      }
      if let event = shown.message.systemEvent {
        SystemEventPill(event: event, message: shown.message, open: item.open) { feed.toggleOpen(item.id) }
      } else if item.disclosure?.expanded != false {
        ChatMessageView(
          message: shown.message,
          // Only a tool's row asks whether Pi is working, so only tools redraw when it starts or stops.
          piIsWorking: shown.isLive || (shown.message.role == .tool && feed.working),
          isLive: shown.isLive, entrance: entrance(of: shown), group: toolPlace,
          toolOpened: shown.message.tool == nil ? nil : (item.open, { [feed, id = item.id] in feed.toggleOpen(id) }),
          actions: actions)
        if shown.message.endsRecord, let point = shown.message.checkpoint {
          BranchTrail(cursor: point.cursor, actions: actions)
        }
      }
    case .pending(let prompt):
      PendingPromptView(
        prompt: prompt, editAgain: { actions.editAgain(prompt) }, dismiss: { actions.dismiss(prompt) })
    case .queued(let prompt):
      QueuedPromptView(prompt: prompt)
    }
  }

  private var toolPlace: ToolGroupPlace? {
    guard let place = item.group, item.disclosure != nil else { return item.group }
    // The header now owns the block's rounded top; the first tool joins it with a hairline.
    return ToolGroupPlace(first: false, last: place.last, title: nil)
  }

  private func entrance(of shown: ConversationReveal.Shown) -> ChatMessageView.Entrance? {
    guard shown.presentation != .plain else { return nil }
    return ChatMessageView.Entrance(reveal: feed.reveal, presentation: shown.presentation, item: item)
  }
}

/// Observe only the hidden tool's pictures, without losing its row/output or image identities.
private struct CollapsedToolImages: View {
  let item: ConversationFeed.Item
  var body: some View {
    if case .message(let shown) = item.row, let tool = shown.message.tool {
      ToolImagesView(images: tool.images).padding(.horizontal, 14).padding(.vertical, 10)
    }
  }
}

/// What a pending message's buttons do, for the chat on screen. A reference the rows share, so a
/// row compares equal to itself however often the list redraws.
@MainActor @Observable
final class ConversationRowActions {
  private var session: SessionID?
  private weak var workbench: HostWorkbenchModel?
  private(set) weak var phone: PhoneWorkbench?
  var branchSheet: BranchSheet?

  func choose(_ intent: BranchSheet.Intent, for message: ChatMessage) {
    guard let phone, let source = phone.branchSource, source.target.sessionId == session,
      let at = message.checkpoint, at.cursor <= source.head else { return }
    branchSheet = BranchSheet(content: .change(intent, message, source))
  }

  func follow(_ entry: BranchEntry, history: BranchHistory, at cursor: Int64? = nil) {
    if entry.version != nil { branchSheet = BranchSheet(content: .version(entry, history)) }
    else if entry.id != history.target { phone?.followBranch(entry, at: cursor) }
  }

  func chat(_ session: SessionID?, workbench: HostWorkbenchModel?, phone: PhoneWorkbench) {
    self.session = session
    self.workbench = workbench
    self.phone = phone
  }

  /// Puts its words back in the box, and takes it away.
  func editAgain(_ prompt: HostWorkbenchModel.PendingPrompt) {
    if let phone, let selection = phone.selection { phone.setDraft(prompt.text, for: selection) }
    dismiss(prompt)
  }

  func dismiss(_ prompt: HostWorkbenchModel.PendingPrompt) {
    if let session { workbench?.dismissPending(prompt.id, in: session) }
  }
}

/// At the top of the conversation: older messages, read as the reader scrolls up to them (by the
/// list) or asks for them here.
struct OlderHistoryRow: View {
  let chat: Chat?
  let load: () -> Void

  var body: some View {
    switch chat?.history {
    case .loaded(_, true):
      Button("Load earlier messages", action: load)
        .font(.caption).frame(maxWidth: .infinity)
    case .loadingOlder:
      LoadingMascotView(label: "Loading earlier messages").frame(height: 44).frame(maxWidth: .infinity)
    default:
      EmptyView()
    }
  }
}

/// A conversation with no rows: loading, failed, or with nothing in it yet.
struct ConversationEmptyState: View {
  let chat: Chat?
  /// A chat that does not exist yet.
  let isNew: Bool
  let coordinator: Bool
  let canSend: Bool
  let pull: ConversationPull

  var body: some View {
    switch chat?.history {
    case nil, .loading:
      if isNew {
        let hint = coordinator ? "Send a message to start this project’s coordinator." : "Send a message to start a chat."
        ChatEmptyState(title: coordinator ? "What should we coordinate?" : "What are we working on?",
          message: canSend ? hint : "Your Mac is offline.", pull: pull)
      } else {
        LoadingMascotView(label: "Loading the conversation")
          .frame(height: 120).frame(maxWidth: .infinity).padding(.vertical, 70)
      }
    case .failed(let message):
      ChatEmptyState(message: message, pull: pull)
    case .loaded(let events, _), .loadingOlder(let events):
      ChatEmptyState(
        message: events == 0 ? "Nothing here yet." : "\(events) stored events, none of them messages yet.",
        pull: pull)
    }
  }
}

/// What the chat's agent and Axo ask the person, above the message box rather than after the last
/// row: it holds the agent up, so it is seen wherever the reader is in the history (RFD0029). The
/// oldest two show; the rest wait their turn, counted.
struct WaitingQuestions: View {
  let phone: PhoneWorkbench
  let session: SessionID
  let canAnswer: Bool

  /// Questions shown at once; more would push the message box off a small screen.
  private static let shown = 2

  var body: some View {
    let questions = RequestPresentation.pending(phone.pending(in: session, on: phone.selection?.host),
      now: Int64(Date.now.timeIntervalSince1970 * 1_000))
    if !questions.isEmpty {
      VStack(alignment: .leading, spacing: 10) {
        ElicitationCards(phone: phone, questions: Array(questions.prefix(Self.shown)), canAnswer: canAnswer)
          // An opaque transcript surface keeps scrolling text from bleeding through without
          // introducing a second rounded card around the flat inline request.
          .background(ChatColors.background)
        if questions.count > Self.shown {
          Text("\(questions.count - Self.shown) more waiting")
            .font(.caption.weight(.medium))
            .foregroundStyle(.secondary)
            .accessibilityIdentifier("more-questions")
        }
      }
      .padding(.horizontal, 16)
    }
  }
}

/// Questions, each answered here.
struct ElicitationCards: View {
  let phone: PhoneWorkbench
  let questions: [AskedQuestion]
  let canAnswer: Bool
  var inline = true

  var body: some View {
    ForEach(questions) { question in
      if question.elicitation.input != nil {
        InputCard(
          question: question, canAnswer: canAnswer, failure: phone.failure(for: question),
        ) { action, values in
          Task { await phone.answer(question.id, action, values: values) }
        }
      } else if let form = question.elicitation.form {
        FormElicitationCard(
          question: question, form: form, canAnswer: canAnswer, failure: phone.failure(for: question)
        ) { action, content in
          Task { await phone.answer(question.id, action, content: content) }
        }
      } else if let urlRequest = question.elicitation.url {
        UrlElicitationCard(
          question: question, urlRequest: urlRequest, canAnswer: canAnswer, failure: phone.failure(for: question)
        ) { action in
          Task { await phone.answer(question.id, action) }
        }
      } else {
        ElicitationCard(question: question, canAnswer: canAnswer, failure: phone.failure(for: question), inline: inline) { action in
          Task { await phone.answer(question.id, action) }
        }
      }
    }
  }
}

/// Below the rows: what Pi asks, and what it is doing while it works.
struct ConversationFooter: View {
  let feed: ConversationFeed
  let chat: Chat?
  let workbench: HostWorkbenchModel?
  let session: SessionID
  let canSend: Bool
  /// Whether the chat's agent waits on a question to the person, asked through Axo (RFD0029).
  var personAsked: () -> Bool = { false }

  var body: some View {
    if let question = feed.question, question.canAnswerHere {
      QuestionCard(question: question, canAnswer: canSend) { answer in
        Task { await workbench?.answer(answer, in: session) }
      }
    }
    if feed.working {
      AgentActivityView(
        callingTools: feed.callingTools,
        waiting: feed.question != nil || personAsked(),
        stopping: chat?.isStopping == true,
        canStop: workbench?.status == .online,
        stop: { Task { await workbench?.stopReply(in: session) } })
    }
  }
}

/// Watches the end of the conversation for the screen to follow, drawing nothing: what it reads
/// changes as a reply grows, and redraws only this.
struct EndWatcher: View {
  let feed: ConversationFeed
  let chat: Chat?
  /// Something new at the end: a row added, the last one grown, Pi starting, stopping or asking.
  let changed: () -> Void
  /// The person sent a message.
  let sent: () -> Void

  private struct End: Equatable {
    var rows: ConversationFeed.End
    var working: Bool
    var asking: Bool
  }

  var body: some View {
    Color.clear
      .onChange(of: End(rows: feed.end, working: feed.working, asking: feed.question != nil)) { changed() }
      .onChange(of: chat?.pending.count ?? 0) { previous, count in
        if count > previous { sent() }
      }
  }
}
