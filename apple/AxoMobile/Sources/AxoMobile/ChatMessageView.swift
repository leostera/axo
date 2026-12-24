import AxoClient
import AxoProtocol
import AxoMobileModel
import ImageIO
import SwiftUI

struct ChatMessageView: View {
  let message: ChatMessage
  /// Pi is working now; a tool that has not answered is still running.
  var piIsWorking = false
  /// Part of the reply being written: no actions until it is whole.
  var isLive = false
  /// How it comes in, when it was written while the chat is on screen (`ConversationReveal`).
  var entrance: Entrance?
  /// A tool's place among the tools used one after another.
  var group: ToolGroupPlace?
  /// A tool's: whether its row is open, and the way to open or fold it.
  var toolOpened: (isOpen: Bool, toggle: () -> Void)?
  var actions: ConversationRowActions?
  var forkSaved: (() -> Void)?
  @State private var copied = false
  @State private var hovering = false
  @State private var tapped = false

  /// A message written while its chat is on screen: its words let out, or a rise.
  struct Entrance {
    let reveal: ConversationReveal
    let presentation: ConversationReveal.Presentation
    /// Its row, whose `revealed` says how much of its words are out while the feed's clock lets
    /// them out (RFD0039). Read by the words alone, so each step redraws them and not the message.
    let item: ConversationFeed.Item
  }

  /// Being let out: the feed's clock decides how much shows.
  private var revealing: Bool {
    guard let entrance, case .reveal = entrance.presentation else { return false }
    return true
  }

  @ViewBuilder private func prose(isThinking: Bool) -> some View {
    if revealing, let item = entrance?.item {
      RevealedWords(item: item, text: message.text, blocks: message.blocks, isThinking: isThinking)
    } else {
      ChatMarkdown(blocks: message.blocks, isThinking: isThinking)
    }
  }

  var body: some View {
    Group {
      if !isLive && !revealing && (message.role == .assistant || message.role == .user) {
        VStack(alignment: message.role == .user ? .trailing : .leading, spacing: 0) {
          content
            .contextMenu { messageActions }
            .accessibilityActions { messageActions }
            .simultaneousGesture(TapGesture().onEnded { tapped.toggle() })
          if hovering || tapped {
            HStack(spacing: 2) {
              if !message.text.isEmpty { copyButton }
              branchActions.labelStyle(.iconOnly)
              if let timestamp = message.timestamp { MessageTimestamp(milliseconds: timestamp) }
            }
            .font(.footnote).foregroundStyle(.secondary).buttonStyle(MessageFooterButtonStyle())
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("message-footer")
          }
        }
        .onHover { hovering = $0 }
      } else { content }
    }
    .modifier(RiseIn(key: message.key, entrance: entrance))
  }

  @ViewBuilder private var content: some View {
    // The one growing (being written, or its words let out) apart from the rest, which should not
    // redraw at all as it grows.
    let _ = RenderCount.note(isLive || revealing ? "Growing" : "Message")
    switch message.role {
    case .user:
      VStack(alignment: .trailing, spacing: 12) {
        if let skill = message.skill {
          Label("$" + skill, systemImage: "cube").font(.caption.weight(.medium)).foregroundStyle(.secondary)
        }
        if !message.images.isEmpty { ChatImagesView(images: message.images, alignment: .trailing) }
        if !message.text.isEmpty {
          Text(message.text)
            .font(.body).textSelection(.enabled)
            .padding(.horizontal, 17).padding(.vertical, 13)
            .background(Color.blue.opacity(0.24), in: RoundedRectangle(cornerRadius: 23))
            .overlay(RoundedRectangle(cornerRadius: 23).stroke(Color.blue.opacity(0.34), lineWidth: 0.5))
            .padding(.leading, 48)
        }
      }
      .frame(maxWidth: .infinity, alignment: .trailing)
      .accessibilityIdentifier("human-message-\(message.id)")
    case .assistant:
      VStack(alignment: .leading, spacing: 16) {
        if !message.images.isEmpty { ChatImagesView(images: message.images, alignment: .leading) }
        prose(isThinking: false)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    case .thinking:
      prose(isThinking: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("thinkingBlock")
    case .notice, .warning:
      if let share = message.share {
        VStack(alignment: .leading, spacing: 6) {
          Text(share.stage.label).font(.headline)
          Text(share.redacted ? "With redaction" : "Without redaction").font(.subheadline)
          if let error = share.error { Text(error).font(.subheadline) }
          if let url = share.url {
            HStack {
              Link("Open", destination: url)
              Button("Copy link") { UIPasteboard.general.url = url }
            }
            .buttonStyle(.bordered)
          }
        }
        .askedCard()
      } else {
        Label(message.text, systemImage: message.role == .notice ? "text.alignleft" : "exclamationmark.circle")
          .font(.footnote)
          .foregroundStyle(message.role == .notice ? .secondary : .primary)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    case .tool:
      if let page = message.tool?.page, message.tool?.status == .completed {
        WidgetBlock(page: page, tool: message.tool).id("\(message.id):\(page.id)")
      } else if let tool = message.tool { ToolTranscriptView(tool: tool, piIsWorking: piIsWorking, group: group, opened: toolOpened) }
    }
  }

  /// The same order as Web's inline row. A saved version supplies only its fork callback;
  /// a live branch source is required before offering either mutating action.
  @ViewBuilder private var branchActions: some View {
    if let forkSaved, message.checkpoint != nil {
      Button("Fork from here", systemImage: "arrow.triangle.branch", action: forkSaved)
    } else if let actions, let phone = actions.phone, let point = message.checkpoint,
      let source = phone.branchSource, point.cursor <= source.head {
      if message.canEdit {
        Button("Edit & resend", systemImage: "pencil") { actions.choose(.edit, for: message) }
      }
      Button("Fork from here", systemImage: "arrow.triangle.branch") { actions.choose(.fork, for: message) }
      if point.cursor < source.head {
        Button("Backtrack to here", systemImage: "arrow.uturn.backward") { actions.choose(.backtrack, for: message) }
      }
    }
  }

  @ViewBuilder private var messageActions: some View {
    branchActions
    Divider()
    if !message.text.isEmpty {
      Button("Copy message", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text }
      ShareLink(item: message.text)
    }
    if let timestamp = message.timestamp {
      Text(Date(timeIntervalSince1970: Double(timestamp) / 1000).formatted(date: .abbreviated, time: .standard))
    }
  }

  private var copyButton: some View {
    Button {
      UIPasteboard.general.string = message.text
      copied = true
    } label: {
      Image(systemName: copied ? "checkmark" : "doc.on.doc")
        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }
      .accessibilityLabel(copied ? "Copied response" : "Copy response")
  }
}

/// A message the phone sent that the agent has not recorded yet: the user's bubble, dimmed, with
/// where it is.
struct PendingPromptView: View {
  let prompt: HostWorkbenchModel.PendingPrompt

  /// For a message that may not have arrived: put its words back in the box, or take it away.
  var editAgain: () -> Void = {}
  var dismiss: () -> Void = {}

  private var label: String {
    switch prompt.state {
    case .sending: "Sending…"
    case .sent: "Sent"
    case .queued: QueuedPromptView.label(prompt.delivery)
    case .uncertain: "Not confirmed yet · trying again"
    case .waitingForPi: "Waiting for Pi to start…"
    }
  }

  var body: some View {
    VStack(alignment: .trailing, spacing: 12) {
      if !prompt.attachments.isEmpty {
        Text(prompt.attachments.map { "📎 \($0.name)" }.joined(separator: "\n"))
          .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
      }
      if !prompt.text.isEmpty {
      Text(prompt.text)
        .font(.body).textSelection(.enabled)
        .padding(.horizontal, 17).padding(.vertical, 13)
        .background(Color.blue.opacity(0.14), in: RoundedRectangle(cornerRadius: 23))
        .overlay(RoundedRectangle(cornerRadius: 23).stroke(Color.blue.opacity(0.24), lineWidth: 0.5))
        .padding(.leading, 48)
        .opacity(prompt.state == .sending ? 0.6 : 0.85)
        .contextMenu {
          if prompt.state == .uncertain {
            Button("Edit and send again", systemImage: "square.and.pencil", action: editAgain)
            Button("Remove", systemImage: "trash", role: .destructive, action: dismiss)
          }
        }
      }
      HStack(spacing: 4) {
        if prompt.state == .uncertain { Image(systemName: "exclamationmark.triangle.fill") }
        Text(label)
      }
      .font(.caption).foregroundStyle(prompt.state == .uncertain ? Color.orange : Color.secondary)
      .multilineTextAlignment(.trailing)
    }
    .frame(maxWidth: .infinity, alignment: .trailing)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("pendingPrompt")
  }
}

/// A command already accepted by the host is read-only while the agent finishes its work.
struct QueuedPromptView: View {
  let prompt: QueuedPrompt
  @State private var expanded = false

  static func label(_ delivery: PromptDelivery) -> String {
    switch delivery {
    case .interrupt: "Interrupting · answered next"
    case .steer: "Steering · at the agent's next step"
    case .followUp: "Queued · after the current reply"
    }
  }

  static func icon(_ delivery: PromptDelivery) -> String {
    switch delivery {
    case .interrupt: "arrow.up"
    case .steer: "arrow.turn.down.right"
    case .followUp: "text.append"
    }
  }

  private var status: String {
    switch prompt.delivery {
    case .interrupt: "Interrupting"
    case .steer: "Steering"
    case .followUp: "On host"
    }
  }

  var body: some View {
    let files = prompt.attachments.joined(separator: ", ")
    let message = prompt.text.isEmpty ? files : prompt.text
    Button { expanded.toggle() } label: {
      HStack(spacing: 0) {
        Image(systemName: Self.icon(prompt.delivery)).font(.footnote).foregroundStyle(.secondary).frame(width: 36)
        VStack(alignment: .leading, spacing: 2) {
          Text(message).font(.subheadline).lineLimit(expanded ? nil : 1)
          if !prompt.text.isEmpty && !files.isEmpty {
            Label(files, systemImage: "paperclip").font(.caption).lineLimit(expanded ? nil : 1)
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
        Text(status).font(.caption).foregroundStyle(.secondary).padding(.horizontal, 12)
      }
      .frame(minHeight: 44).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(status), \(message)")
    .accessibilityHint(Self.label(prompt.delivery))
    .accessibilityIdentifier("queuedPrompt")
  }
}

/// A reply, drawn where its look changes: prose, headings, bullets and code. Inline formatting
/// (bold, links, `code`) comes from the text view. Remote images are never fetched.
struct ChatMarkdown: View {
  let blocks: [MarkdownBlock]
  var isThinking = false
  @ScaledMetric(relativeTo: .body) private var bodySize = 18.0

  var body: some View {
    let _ = RenderCount.note("Markdown")
    VStack(alignment: .leading, spacing: 14) {
      ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
        switch block {
        case .paragraph(let text):
          inline(text)
        case .heading(let level, let text):
          inline(text).font(.system(size: bodySize * (level == 1 ? 1.35 : level == 2 ? 1.15 : 1.05), weight: .semibold))
        case .listItem(let marker, let depth, let text):
          HStack(alignment: .firstTextBaseline, spacing: 10) {
            switch marker {
            case .bullet: Text(depth == 0 ? "•" : "◦").foregroundStyle(.secondary)
            case .number(let number): Text("\(number).").monospacedDigit().foregroundStyle(.secondary)
            }
            inline(text)
          }
          .padding(.leading, CGFloat(depth) * bodySize * 1.2)
        case .quote(let text):
          inline(text)
            .foregroundStyle(.secondary)
            .padding(.leading, 17)
            .overlay(alignment: .leading) {
              RoundedRectangle(cornerRadius: 2).fill(Color.secondary).frame(width: 3)
            }
        case .table(let header, let rows):
          MarkdownTable(header: header, rows: rows)
        case .rule:
          Divider().padding(.vertical, 4)
        case .code(let language, let code):
          VStack(alignment: .leading, spacing: 10) {
            if let language { Text(language).font(.caption).foregroundStyle(.secondary) }
            ScrollView(.horizontal) {
              Text(code)
                .font(.system(size: bodySize * 0.85, design: .monospaced))
                .fixedSize(horizontal: true, vertical: false)
                .textSelection(.enabled)
            }
            .scrollsSideways()
          }
          .padding(16)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(ChatColors.surface, in: RoundedRectangle(cornerRadius: 16))
        }
      }
    }
    .font(.system(size: isThinking ? bodySize * 0.85 : bodySize))
    .foregroundStyle(isThinking ? .secondary : .primary)
    .environment(\.openURL, OpenURLAction { url in
      ["https", "http"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
    })
  }

  /// Bold, italics, links and `code` within a line, read when the message was parsed.
  fileprivate static func inlineText(_ text: InlineText) -> Text {
    var styled = text.styled
    let links = styled.runs.compactMap { run -> Range<AttributedString.Index>? in
      guard let scheme = run.link?.scheme?.lowercased(), ["https", "http"].contains(scheme) else { return nil }
      return run.range
    }
    for range in links {
      styled[range].foregroundColor = .blue
      styled[range].underlineStyle = .single
    }
    return Text(styled)
  }

  private func inline(_ text: InlineText) -> some View {
    Self.inlineText(text)
      .lineSpacing(bodySize * 0.2)
      .textSelection(.enabled)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// A table scrolls sideways rather than squeezing its columns; the header is bold, the rows are
/// separated by hairlines.
private struct MarkdownTable: View {
  let header: [InlineText]
  let rows: [[InlineText]]

  private func inline(_ cell: InlineText) -> Text { ChatMarkdown.inlineText(cell) }

  var body: some View {
    ScrollView(.horizontal) {
      Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 8) {
        GridRow {
          ForEach(Array(header.enumerated()), id: \.offset) { _, cell in
            inline(cell).fontWeight(.semibold).fixedSize()
          }
        }
        ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
          Divider().gridCellUnsizedAxes(.horizontal)
          GridRow {
            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
              inline(cell).fixedSize()
            }
          }
        }
      }
      .padding(14)
    }
    .scrollIndicators(.hidden)
    .scrollsSideways()
    .background(ChatColors.surface, in: RoundedRectangle(cornerRadius: 16))
  }
}

struct ChatEmptyState: View {
  var title = "What are we working on?"
  let message: String
  /// The conversation's pull-to-refresh, which this Axo plays (`SlingMascotView`).
  var pull: ConversationPull?

  var body: some View {
    VStack(spacing: 18) {
      Group {
        if let pull { SlingMascotView(pull: pull) } else { OwnMascotView() }
      }
      .frame(height: 72)
      Text(title).font(.title2.weight(.semibold))
      Text(message).font(.body).foregroundStyle(.secondary)
    }
    .multilineTextAlignment(.center)
    .frame(maxWidth: .infinity).padding(.vertical, 90)
  }
}

/// Pi is busy; says so quietly under the last message, with a way to stop it: the x stops it at
/// once, without asking, as on the web.
struct AgentActivityView: View {
  /// A tool is running, as opposed to Pi only thinking.
  let callingTools: Bool
  /// Pi is waiting for the person to answer.
  var waiting = false
  /// A stop was asked for and Pi has not stopped yet.
  var stopping = false
  var canStop = true
  var stop: () -> Void = {}

  private var title: String {
    if stopping { return "Stopping…" }
    if waiting { return "Waiting for your answer" }
    return callingTools ? "Using tools…" : "Thinking…"
  }

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "sparkles").foregroundStyle(.orange)
      Text(title).font(.subheadline.weight(.medium))
      Spacer(minLength: 0)
      ProgressView().controlSize(.small).tint(.secondary)
      Button(action: stop) {
        Image(systemName: "xmark.circle.fill").font(.title3).foregroundStyle(.secondary)
          .frame(width: 44, height: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Stop the reply")
      .disabled(stopping || !canStop)
    }
    .padding(.vertical, -4)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("agentActivity")
  }
}

/// What a Mac's agent asks the person (RFD0029). Only the person answers: the agent waits for Yes
/// or No, and an answer from any of their devices settles it everywhere.
struct ElicitationCard: View {
  private var copy: ApprovalCopy { ApprovalCopy(question.elicitation.message, title: question.elicitation.title) }
  let question: AskedQuestion
  let canAnswer: Bool
  /// Why the last answer did not go.
  var failure: String?
  var inline = true
  let answer: (ElicitationAnswer) -> Void

  var body: some View {
    Group {
      if inline {
        content
          .padding(.vertical, 24)
          .overlay(alignment: .bottom) { Divider() }
      } else {
        content.askedCard()
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("elicitationCard")
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: 8) {
      AskedHeader(
        title: RequestPresentation.heading(for: question.elicitation, inline: inline),
        symbol: inline ? "" : question.elicitation.askedBy == .computerUse ? "laptopcomputer" : "questionmark.bubble",
        answering: question.answering != nil)
      VStack(alignment: .leading, spacing: 4) {
        if inline {
          Text(copy.headline).font(.subheadline.weight(.semibold))
            .fixedSize(horizontal: false, vertical: true)
          if let detail = copy.detail {
            Text(detail).font(.subheadline).foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        } else {
          Text(question.elicitation.message).font(.subheadline)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .textSelection(.enabled)
      .frame(maxWidth: .infinity, alignment: .leading)
      HStack(spacing: 12) {
        Spacer(minLength: 0)
        AnswerButton(title: "Yes", prominent: true, fill: false) { answer(.accept) }
          .accessibilityIdentifier("elicitationYes")
        AnswerButton(title: "No", prominent: false, fill: false) { answer(.decline) }
          .accessibilityIdentifier("elicitationNo")
      }
      .padding(.top, 12)
      .disabled(!canAnswer || question.answering != nil)
      if let failure {
        Text(failure).font(.caption).foregroundStyle(.secondary)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// What a question card says it is, and that its answer is on its way.
private struct AskedHeader: View {
  let title: String
  let symbol: String
  let answering: Bool

  var body: some View {
    HStack(spacing: 8) {
      if !symbol.isEmpty { Image(systemName: symbol).font(.caption.weight(.medium)).foregroundStyle(.secondary) }
      Text(title).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
      Spacer(minLength: 0)
      if answering { ProgressView().controlSize(.small) }
    }
  }
}

/// An answer to a question: the one it asks for filled in the text's own colour, which reads in
/// both themes whatever the accent (a white accent made a white Yes on white); the other grey.
/// Each is as wide as the row shares out, and as tall as a finger.
struct AnswerButton: View {
  let title: String
  let prominent: Bool
  var fill = true
  let action: () -> Void
  @Environment(\.isEnabled) private var isEnabled

  var body: some View {
    Button(action: action) {
      Text(title)
        .font(.body.weight(.semibold))
        .foregroundStyle(prominent ? ChatColors.background : Color.primary)
        .frame(maxWidth: fill ? .infinity : nil, minHeight: 44)
        .padding(.horizontal, 18)
        .background(prominent ? Color.primary : Color.primary.opacity(0.1), in: Capsule())
        .contentShape(Capsule())
        .opacity(isEnabled ? 1 : 0.4)
    }
    .buttonStyle(.plain)
  }
}

extension View {
  /// A compact, neutral surface; the question and action supply the emphasis, not a warning colour.
  func askedCard() -> some View {
    padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ChatColors.surface, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color.primary.opacity(0.08), lineWidth: 1))
  }
}

/// Values the agent must not see, for a form on the person's Mac (RFD0029). What it shows is the
/// Mac's own reading of the window; what the person types is sealed to that Mac before it leaves
/// the phone, and the agent only learns that the fields were filled. The fields carry autofill
/// hints, so Passwords and 1Password offer the login.
struct InputCard: View {
  let question: AskedQuestion
  let canAnswer: Bool
  var failure: String?
  let answer: (ElicitationAnswer, [String: String]?) -> Void
  @State private var values: [String: String] = [:]
  @FocusState private var focused: String?

  private var input: InputRequest { question.elicitation.input! }
  private var complete: Bool { input.fields.allSatisfy { !(values[$0.id] ?? "").isEmpty } }
  private var disabled: Bool { !canAnswer || question.answering != nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      AskedHeader(title: RequestPresentation.heading(for: question.elicitation), symbol: "laptopcomputer", answering: question.answering != nil)
      VStack(alignment: .leading, spacing: 2) {
        Text(input.origin ?? input.window).font(.body.weight(.semibold)).textSelection(.enabled)
        Text("in \(input.app)\(input.submit.map { ", then “\($0)”" } ?? "")").font(.footnote).foregroundStyle(.secondary)
      }
      ForEach(input.fields) { field in
        entry(for: field)
          .textFieldStyle(.roundedBorder)
          .disabled(disabled)
          .focused($focused, equals: field.id)
          .submitLabel(field.id == input.fields.last?.id ? .done : .next)
          .onSubmit { submit(after: field) }
      }
      Text("Encrypted for your computer. The agent never sees these values.")
        .font(.caption).foregroundStyle(.secondary)
      HStack(spacing: 10) {
        AnswerButton(title: "Fill in", prominent: true) { send() }
          .disabled(disabled || !complete)
          .accessibilityIdentifier("inputFill")
        AnswerButton(title: "Cancel", prominent: false) { answer(.decline, nil) }
          .disabled(disabled)
          .accessibilityIdentifier("inputCancel")
      }
      if let failure {
        Text(failure).font(.caption).foregroundStyle(.secondary)
      }
    }
    .askedCard()
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("inputCard")
  }

  @ViewBuilder
  private func entry(for field: InputRequest.Field) -> some View {
    let binding = Binding(get: { values[field.id] ?? "" }, set: { values[field.id] = String($0.prefix(1000)) })
    let title = field.label.isEmpty ? field.kind.rawValue.capitalized : field.label
    switch field.kind {
    case .password:
      SecureField(title, text: binding).textContentType(.password)
    case .username:
      TextField(title, text: binding).textContentType(.username).textInputAutocapitalization(.never).autocorrectionDisabled()
    case .email:
      TextField(title, text: binding).textContentType(.username).keyboardType(.emailAddress)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
    case .code:
      TextField(title, text: binding).textContentType(.oneTimeCode).keyboardType(.numberPad)
    case .text:
      TextField(title, text: binding)
    }
  }

  private func submit(after field: InputRequest.Field) {
    let ids = input.fields.map(\.id)
    if let index = ids.firstIndex(of: field.id), index + 1 < ids.count {
      focused = ids[index + 1]
    } else {
      send()
    }
  }

  private func send() {
    guard complete, !disabled else { return }
    answer(.accept, values)
    values = [:]
  }
}

/// Standard MCP form-mode elicitation (`requestedSchema` flat primitives).
struct FormElicitationCard: View {
  let question: AskedQuestion
  let schema: ElicitationFormSchema
  let canAnswer: Bool
  var failure: String?
  let answer: (ElicitationAnswer, [String: JSONValue]?) -> Void

  @State private var strings: [String: String]
  @State private var booleans: [String: Bool]
  @State private var multiSelections: [String: Set<String>]

  init(
    question: AskedQuestion,
    form: Elicitation.FormRequest,
    canAnswer: Bool,
    failure: String? = nil,
    answer: @escaping (ElicitationAnswer, [String: JSONValue]?) -> Void
  ) {
    self.question = question
    let parsed = ElicitationFormSchema(requestedSchema: form.requestedSchema)
    self.schema = parsed
    self.canAnswer = canAnswer
    self.failure = failure
    self.answer = answer

    var initStrings: [String: String] = [:]
    var initBooleans: [String: Bool] = [:]
    var initMulti: [String: Set<String>] = [:]
    for field in parsed.fields {
      switch field.kind {
      case .string(_, _, _, let def):
        if let def { initStrings[field.key] = def }
      case .number(let isInt, _, _, let def):
        if let def {
          initStrings[field.key] = isInt && def.rounded() == def ? String(Int(def)) : String(def)
        }
      case .boolean(let def):
        initBooleans[field.key] = def ?? false
      case .singleSelect(_, let def):
        if let def { initStrings[field.key] = def }
      case .multiSelect(_, let def):
        initMulti[field.key] = Set(def ?? [])
      }
    }
    _strings = State(initialValue: initStrings)
    _booleans = State(initialValue: initBooleans)
    _multiSelections = State(initialValue: initMulti)
  }

  private var disabled: Bool { !canAnswer || question.answering != nil }
  private var content: [String: JSONValue]? {
    schema.validatedContent(strings: strings, booleans: booleans, multiSelections: multiSelections)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      AskedHeader(
        title: RequestPresentation.heading(for: question.elicitation),
        symbol: "questionmark.bubble",
        answering: question.answering != nil)
      Text(question.elicitation.message)
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
      ForEach(schema.fields) { field in
        fieldView(for: field)
      }
      HStack(spacing: 10) {
        Spacer(minLength: 0)
        AnswerButton(title: "Decline", prominent: false, fill: false) { answer(.decline, nil) }
          .disabled(disabled)
          .accessibilityIdentifier("formDecline")
        AnswerButton(title: question.answering == .accept ? "Submitting…" : "Submit", prominent: true, fill: false) { submit() }
          .disabled(disabled || content == nil)
          .accessibilityIdentifier("formSubmit")
      }
      if let failure {
        Text(failure).font(.caption).foregroundStyle(.secondary)
      }
    }
    .askedCard()
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("formCard")
  }

  @ViewBuilder
  private func fieldView(for field: ElicitationFormField) -> some View {
    let labelText = field.required ? "\(field.title) *" : field.title
    switch field.kind {
    case .boolean:
      VStack(alignment: .leading, spacing: 2) {
        Toggle(
          labelText,
          isOn: Binding(
            get: { booleans[field.key] ?? false },
            set: { booleans[field.key] = $0 })
        )
        .font(.subheadline)
        .disabled(disabled)
        if let description = field.description {
          Text(description).font(.caption).foregroundStyle(.secondary)
        }
      }
    case .singleSelect(let options, _):
      VStack(alignment: .leading, spacing: 4) {
        HStack {
          Text(labelText).font(.subheadline.weight(.medium))
          Spacer(minLength: 8)
          Picker(
            labelText,
            selection: Binding(
              get: { strings[field.key] ?? "" },
              set: { strings[field.key] = $0 })
          ) {
            Text("Choose…").tag("")
            ForEach(options) { option in
              Text(option.label).tag(option.value)
            }
          }
          .labelsHidden()
          .pickerStyle(.menu)
          .disabled(disabled)
        }
        if let description = field.description {
          Text(description).font(.caption).foregroundStyle(.secondary)
        }
      }
    case .multiSelect(let options, _):
      VStack(alignment: .leading, spacing: 4) {
        Text(labelText).font(.subheadline.weight(.medium))
        ForEach(options) { option in
          Toggle(
            option.label,
            isOn: Binding(
              get: { multiSelections[field.key]?.contains(option.value) ?? false },
              set: { on in
                var current = multiSelections[field.key] ?? []
                if on { current.insert(option.value) } else { current.remove(option.value) }
                multiSelections[field.key] = current
              })
          )
          .font(.subheadline)
          .disabled(disabled)
        }
        if let description = field.description {
          Text(description).font(.caption).foregroundStyle(.secondary)
        }
      }
    case .string(let format, _, let maxLength, _):
      VStack(alignment: .leading, spacing: 4) {
        Text(labelText).font(.subheadline.weight(.medium))
        stringInput(for: field, format: format, maxLength: maxLength)
          .textFieldStyle(.roundedBorder)
          .disabled(disabled)
        if let description = field.description {
          Text(description).font(.caption).foregroundStyle(.secondary)
        }
      }
    case .number(let isInteger, _, _, _):
      VStack(alignment: .leading, spacing: 4) {
        Text(labelText).font(.subheadline.weight(.medium))
        TextField(
          isInteger ? "Integer" : "Number",
          text: Binding(
            get: { strings[field.key] ?? "" },
            set: { strings[field.key] = String($0.prefix(64)) })
        )
        .keyboardType(isInteger ? .numberPad : .decimalPad)
        .textFieldStyle(.roundedBorder)
        .disabled(disabled)
        if let description = field.description {
          Text(description).font(.caption).foregroundStyle(.secondary)
        }
      }
    }
  }

  @ViewBuilder
  private func stringInput(for field: ElicitationFormField, format: String?, maxLength: Int?) -> some View {
    let binding = Binding(
      get: { strings[field.key] ?? "" },
      set: { next in
        let cap = min(maxLength ?? 2_000, 2_000)
        strings[field.key] = String(next.prefix(cap))
      })
    let placeholder = field.description ?? field.title
    switch format {
    case "email":
      TextField(placeholder, text: binding)
        .keyboardType(.emailAddress)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
    case "uri":
      TextField(placeholder, text: binding)
        .keyboardType(.URL)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
    default:
      TextField(placeholder, text: binding)
    }
  }

  private func submit() {
    guard !disabled, let validated = content else { return }
    answer(.accept, validated)
  }
}

/// Standard MCP URL-mode elicitation (`https://` out-of-band link).
struct UrlElicitationCard: View {
  @Environment(\.openURL) private var openURL
  let question: AskedQuestion
  let urlRequest: Elicitation.UrlRequest
  let canAnswer: Bool
  var failure: String?
  let answer: (ElicitationAnswer) -> Void

  private var disabled: Bool { !canAnswer || question.answering != nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      AskedHeader(
        title: RequestPresentation.heading(for: question.elicitation),
        symbol: "questionmark.bubble",
        answering: question.answering != nil)
      Text(question.elicitation.message)
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
      if let safeURL = urlRequest.httpsURL {
        Button { openURL(safeURL) } label: {
          HStack(spacing: 8) {
            Text(RequestPresentation.urlOrigin(safeURL))
              .font(.subheadline.weight(.medium))
              .lineLimit(1).truncationMode(.tail)
              .frame(maxWidth: .infinity, alignment: .leading)
            Label("Open", systemImage: "arrow.up.right").font(.subheadline.weight(.semibold))
          }
          .padding(.horizontal, 10).padding(.vertical, 8)
          .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("urlOpen")
      }
      HStack(spacing: 10) {
        Spacer(minLength: 0)
        AnswerButton(title: "Decline", prominent: false, fill: false) { answer(.decline) }
          .disabled(disabled)
          .accessibilityIdentifier("urlDecline")
        AnswerButton(title: question.answering == .accept ? "Confirming…" : "Done", prominent: true, fill: false) { answer(.accept) }
          .disabled(disabled)
          .accessibilityIdentifier("urlDone")
      }
      if let failure {
        Text(failure).font(.caption).foregroundStyle(.secondary)
      }
    }
    .askedCard()
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("urlCard")
  }
}

/// What the agent is asking, with a way to answer it from here when that can be done.
struct QuestionCard: View {
  let question: ChatQuestion
  let canAnswer: Bool
  let answer: (HostWorkbenchModel.Answer) -> Void
  @State private var words = ""

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Label(question.title ?? "", systemImage: "questionmark.bubble")
        .font(.headline)
      switch question.kind {
      case .confirm:
        HStack(spacing: 12) {
          AnswerButton(title: "Yes", prominent: true) { answer(.yes) }
          AnswerButton(title: "No", prominent: false) { answer(.no) }
        }
        .disabled(!canAnswer)
      case .input:
        HStack(spacing: 10) {
          TextField("Your answer", text: $words)
            .textFieldStyle(.roundedBorder)
            .submitLabel(.send)
            .onSubmit(sendWords)
          AnswerButton(title: "Send", prominent: true, fill: false, action: sendWords)
            .disabled(!canAnswer || words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        Button("Skip", role: .cancel) { answer(.no) }.font(.callout).disabled(!canAnswer)
      case .select, .editor, .custom:
        EmptyView()
      }
    }
    .padding(18)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ChatColors.surface, in: RoundedRectangle(cornerRadius: 20))
    .overlay(RoundedRectangle(cornerRadius: 20).stroke(Color.orange.opacity(0.4), lineWidth: 1))
    .accessibilityIdentifier("questionCard")
  }

  private func sendWords() {
    let text = words.trimmingCharacters(in: .whitespacesAndNewlines)
    guard canAnswer, !text.isEmpty else { return }
    answer(.text(text))
    words = ""
  }
}

/// Pictures in a message, small; a tap opens one full screen.
struct ChatImagesView: View {
  let images: [ChatImage]
  let alignment: HorizontalAlignment
  @Environment(\.assetLoader) private var assets
  @State private var opened: ChatImage?

  var body: some View {
    let side: CGFloat = images.count == 1 ? 220 : 120
    // Several pictures scroll sideways in their own row rather than widen the conversation's
    // column: a row wider than the screen pushed every message off its edge.
    ScrollView(.horizontal) {
      HStack(spacing: 8) {
        ForEach(images) { image in
          Button { opened = image } label: {
            DecodedImage(source: image.source, maxSide: side, fill: true)
              .frame(width: side, height: side)
              .clipShape(RoundedRectangle(cornerRadius: 18))
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Image")
          .accessibilityHint("Opens it full screen")
        }
      }
    }
    .scrollIndicators(.hidden)
    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    .scrollsSideways()
    // The person's pictures sit on the right, as their words do, until there are too many.
    .defaultScrollAnchor(alignment == .trailing ? .trailing : .leading)
    .frame(maxWidth: .infinity, alignment: alignment == .trailing ? .trailing : .leading)
    .fullScreenCover(item: $opened) { opened in
      FullScreenImage(source: opened.source)
        .environment(\.assetLoader, assets)
    }
  }
}

/// Pictures a tool came back with, whole rather than cropped (a screenshot is tall), in a row of
/// their own; a tap opens one full screen.
struct ToolImagesView: View {
  let images: [ChatImage]
  @Environment(\.assetLoader) private var assets
  @State private var opened: ChatImage?

  var body: some View {
    ScrollView(.horizontal) {
      HStack(spacing: 8) {
        ForEach(images) { image in
          Button { opened = image } label: {
            DecodedImage(source: image.source, maxSide: 240)
              .frame(maxWidth: 240, maxHeight: 180, alignment: .leading)
              .clipShape(RoundedRectangle(cornerRadius: 8))
              .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.12), lineWidth: 0.5))
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Picture \(image.id + 1)")
          .accessibilityHint("Opens it full screen")
          .accessibilityIdentifier("toolImage")
        }
      }
    }
    .scrollIndicators(.hidden)
    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    .scrollsSideways()
    .fullScreenCover(item: $opened) { opened in
      FullScreenImage(source: opened.source)
        .environment(\.assetLoader, assets)
    }
  }
}

/// Downloads an asset's bytes, for a picture kept in the account's assets (RFD0030): given by the
/// workbench, through the environment.
struct AssetLoader: Sendable {
  let load: @Sendable (_ hex: String) async throws -> Data
}

/// Fetches a remote MCP App `ui://` resource's HTML + CSP metadata from the account's Worker.
struct WidgetResourceLoader: Sendable {
  private static let sharedSession = RelayCredentials.makeURLSession()

  let load: @Sendable (_ uri: String, _ server: String?) async throws -> LoadedWidgetResource

  static func live(endpoint: RelayEndpoint, tokens: any SessionTokenProvider) -> WidgetResourceLoader {
    let session = sharedSession
    return WidgetResourceLoader { uri, server in
      guard AgentPage.isValidUIURI(uri) else {
        throw AxoClientError.invalidResponse("invalid MCP App URI")
      }
      let maxResponseBytes = AgentPage.maxByteCount + 65_536

      // Helper: authenticated owner-only upstream mcpfs proxy `GET /api/v1/account/mcpfs/resources/read?uri=...`.
      @Sendable func fetchViaMcpfsRead() async throws -> LoadedWidgetResource? {
        guard var components = URLComponents(
          url: endpoint.mcpfsURL("/resources/read"),
          resolvingAgainstBaseURL: false
        ) else { return nil }
        // Encode `+`, `&`, `=` explicitly so WHATWG `URLSearchParams` never decodes `+` as space.
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "+&=?")
        guard let encodedURI = uri.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        components.percentEncodedQuery = "uri=\(encodedURI)"
        guard let url = components.url else { return nil }
        var getRequest = URLRequest(url: url)
        getRequest.httpMethod = "GET"
        getRequest.timeoutInterval = 30
        getRequest.setValue("application/json, text/html", forHTTPHeaderField: "Accept")
        getRequest = try await RelayCredentials.authorize(getRequest, with: tokens)
        let (data, http) = try await session.load(getRequest, maximumBytes: maxResponseBytes)
        guard (200..<300).contains(http.statusCode) else { return nil }
        return LoadedWidgetResource.parseHTTPResourceResponse(
          data,
          contentType: http.value(forHTTPHeaderField: "Content-Type"),
          fromMcpfsProxy: true
        )
      }

      // Helper: standard account MCP `resources/read` (`POST /mcp`).
      @Sendable func fetchViaAccountMCP() async throws -> LoadedWidgetResource? {
        var mcpRequest = URLRequest(url: endpoint.webURL("/mcp"))
        mcpRequest.httpMethod = "POST"
        mcpRequest.timeoutInterval = 30
        mcpRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        mcpRequest.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
        var params: [String: JSONValue] = ["uri": .string(uri)]
        if let server, !server.isEmpty { params["server"] = .string(server) }
        mcpRequest.httpBody = try JSONEncoder().encode(JSONValue.object([
          "jsonrpc": .string("2.0"),
          "id": .number(1),
          "method": .string("resources/read"),
          "params": .object(params),
        ]))
        mcpRequest = try await RelayCredentials.authorize(mcpRequest, with: tokens)
        let (data, http) = try await session.load(mcpRequest, maximumBytes: maxResponseBytes)
        guard (200..<300).contains(http.statusCode) else { return nil }
        return LoadedWidgetResource.parseMcpReadResponse(data)
      }

      // For upstream `mcpfs` servers, prefer the dedicated `/api/v1/account/mcpfs/resources/read` proxy first;
      // otherwise try account `/mcp` `resources/read` first and fall back to the other endpoint.
      let preferMcpfs = !(server?.isEmpty ?? true)
      let loaders: [@Sendable () async throws -> LoadedWidgetResource?] = preferMcpfs
        ? [fetchViaMcpfsRead, fetchViaAccountMCP]
        : [fetchViaAccountMCP, fetchViaMcpfsRead]

      for attempt in loaders {
        do {
          if let resource = try await attempt() {
            return resource
          }
        } catch is CancellationError {
          throw CancellationError()
        } catch let error as URLError where error.code == .cancelled {
          throw CancellationError()
        } catch {
          // Try fallback endpoint.
        }
      }

      throw AxoClientError.invalidResponse("unable to load MCP App resource")
    }
  }
}

/// Executes authenticated interactive `tools/call` requests for authorized upstream `mcpfs` MCP Apps.
struct WidgetToolCaller: Sendable {
  private static let sharedSession = RelayCredentials.makeURLSession()

  let call: @Sendable (
    _ context: McpAppToolCallContext,
    _ name: String,
    _ arguments: JSONValue
  ) async -> Result<JSONValue, McpAppToolCallError>

  static func live(endpoint: RelayEndpoint, tokens: any SessionTokenProvider) -> WidgetToolCaller {
    let session = sharedSession
    return WidgetToolCaller { context, name, arguments in
      await McpAppToolCallClient.execute(
        endpoint: endpoint,
        tokens: tokens,
        context: context,
        name: name,
        arguments: arguments,
        loader: session
      )
    }
  }
}

extension EnvironmentValues {
  @Entry var assetLoader: AssetLoader?
  @Entry var widgetResourceLoader: WidgetResourceLoader?
  @Entry var widgetToolCaller: WidgetToolCaller?
}

/// A picture decoded at the size it is shown, away from the main actor: a photo in a message is
/// megapixels of data, and decoding it whole as its row scrolls into view drops frames. One kept
/// in the account's assets is downloaded first, once.
private struct DecodedImage: View {
  private struct LoadKey: Equatable {
    let source: ChatImage.Source
    let maxPixels: Int
    let hasAssetLoader: Bool
  }

  let source: ChatImage.Source
  /// The longest side it is shown at, in points.
  let maxSide: CGFloat
  var fill = false
  @Environment(\.displayScale) private var displayScale
  @Environment(\.assetLoader) private var assets
  @State private var image: UIImage?
  @State private var loadedSource: ChatImage.Source?
  @State private var failed = false

  private var loadKey: LoadKey {
    LoadKey(source: source, maxPixels: Int(maxSide * displayScale), hasAssetLoader: assets != nil)
  }

  var body: some View {
    ZStack {
      if let image, loadedSource == source {
        if fill { Image(uiImage: image).resizable().scaledToFill() } else { Image(uiImage: image).resizable().scaledToFit() }
      } else if failed {
        ChatColors.surface
        Image(systemName: "photo")
          .font(.title3)
          .foregroundStyle(.secondary)
          .accessibilityLabel("Image attachment")
      } else {
        ChatColors.surface
      }
    }
    .task(id: loadKey) {
      if loadedSource != source {
        image = nil
        loadedSource = nil
      }
      failed = false
      let data: Data?
      switch source {
      case .data(let bytes): data = bytes
      case .asset(let hex): data = await AssetBytes.bytes(hex, from: assets)
      }
      guard !Task.isCancelled else { return }
      guard let data else { failed = true; return }
      let decoded = await ImageDecoding.image(data, maxPixels: loadKey.maxPixels)
      guard !Task.isCancelled else { return }
      guard let decoded else { failed = true; return }
      image = decoded
      loadedSource = source
    }
  }
}

/// Assets' bytes, downloaded once and kept while memory allows: a picture shows in a row and full
/// screen, and its row comes and goes as it scrolls.
private enum AssetBytes {
  nonisolated(unsafe) private static let cache = NSCache<NSString, NSData>()

  static func bytes(_ hex: String, from assets: AssetLoader?) async -> Data? {
    if let hit = cache.object(forKey: hex as NSString) { return hit as Data }
    guard let assets, let data = try? await assets.load(hex) else { return nil }
    cache.setObject(data as NSData, forKey: hex as NSString, cost: data.count)
    return data
  }
}

/// Decoded pictures, kept while memory allows. `NSCache` is safe to use from any thread.
private enum ImageDecoding {
  nonisolated(unsafe) private static let cache = NSCache<NSString, UIImage>()

  static func image(_ data: Data, maxPixels: Int) async -> UIImage? {
    // A picture is the same picture wherever it appears; the bytes' size and first bytes tell
    // them apart well enough for a cache key without hashing megabytes.
    let key = "\(maxPixels):\(data.count):\(data.prefix(64).base64EncodedString())" as NSString
    if let hit = cache.object(forKey: key) { return hit }
    let decoded = await Task.detached(priority: .userInitiated) { () -> UIImage? in
      guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
      let options = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: true,
        kCGImageSourceThumbnailMaxPixelSize: max(maxPixels, 1),
      ] as CFDictionary
      return CGImageSourceCreateThumbnailAtIndex(source, 0, options).map { UIImage(cgImage: $0) }
    }.value
    if let decoded { cache.setObject(decoded, forKey: key) }
    return decoded
  }
}

/// One picture, full screen, pinch to zoom.
private struct FullScreenImage: View {
  let source: ChatImage.Source
  @State private var image: UIImage?
  @Environment(\.dismiss) private var dismiss
  @Environment(\.assetLoader) private var assets
  @State private var scale: CGFloat = 1
  @GestureState private var pinch: CGFloat = 1

  var body: some View {
    ZStack(alignment: .topLeading) {
      Color.black.ignoresSafeArea()
      // Large enough to stay sharp when zoomed in, without decoding a huge photo whole.
      DecodedImage(source: source, maxSide: 1600)
        .scaleEffect(scale * pinch)
        .gesture(
          MagnifyGesture()
            .updating($pinch) { value, state, _ in state = value.magnification }
            .onEnded { value in scale = min(max(scale * value.magnification, 1), 6) }
        )
        .onTapGesture(count: 2) { withAnimation { scale = scale > 1 ? 1 : 2.5 } }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .ignoresSafeArea()
      HStack {
        Button { dismiss() } label: {
          Image(systemName: "xmark").font(.system(size: 20, weight: .semibold))
            .foregroundStyle(.white).frame(width: 48, height: 48)
            .background(.regularMaterial, in: Circle())
        }
        .accessibilityLabel("Close image")
        Spacer()
        if let image {
          ShareLink(item: Image(uiImage: image), preview: SharePreview("Image", image: Image(uiImage: image))) {
            Image(systemName: "square.and.arrow.up").font(.system(size: 20, weight: .semibold))
              .foregroundStyle(.white).frame(width: 48, height: 48)
              .background(.regularMaterial, in: Circle())
          }
          .accessibilityLabel("Share image")
        }
      }
      .buttonStyle(.plain)
      .padding(.horizontal, 18).padding(.top, 12)
    }
    .environment(\.colorScheme, .dark)
    .statusBarHidden()
    // The original bytes, for sharing; decoded once, away from the main actor.
    .task(id: source) {
      image = nil
      let data: Data?
      switch source {
      case .data(let bytes): data = bytes
      case .asset(let hex): data = await AssetBytes.bytes(hex, from: assets)
      }
      guard !Task.isCancelled, let data else { return }
      let decoded = await Task.detached(priority: .userInitiated) { UIImage(data: data) }.value
      guard !Task.isCancelled else { return }
      image = decoded
    }
  }
}

/// A reply's words as far as the feed's clock has let them out; all of them once it is done.
private struct RevealedWords: View {
  let item: ConversationFeed.Item
  let text: String
  let blocks: [MarkdownBlock]
  let isThinking: Bool

  var body: some View {
    if let revealed = item.revealed, revealed < text.count {
      // Only the row being let out parses as it goes; never half a word (`RevealPace`).
      ChatMarkdown(blocks: MarkdownBlocks.parse(String(text.prefix(revealed))), isThinking: isThinking)
    } else {
      ChatMarkdown(blocks: blocks, isThinking: isThinking)
    }
  }
}

/// A message that arrived while its chat is on screen comes up from just below, once.
private struct RiseIn: ViewModifier {
  let key: String
  let entrance: ChatMessageView.Entrance?
  @State private var risen = false

  private var rises: Bool { entrance?.presentation == .rise }

  func body(content: Content) -> some View {
    content
      .opacity(rises && !risen ? 0 : 1)
      .offset(y: rises && !risen ? 14 : 0)
      .onAppear {
        guard rises, let entrance else { return }
        withAnimation(.easeOut(duration: 0.28)) { risen = true } completion: { entrance.reveal.rose(key) }
      }
  }
}
