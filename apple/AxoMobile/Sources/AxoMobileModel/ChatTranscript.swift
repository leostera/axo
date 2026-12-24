import AxoProtocol
import Foundation

/// A tool Pi used: what it was asked to do and, once it has answered, how that went.
public struct ToolActivity: Equatable, Sendable {
  public enum Kind: Equatable, Sendable { case shell, edit, file, search, generic }
  public enum Status: Equatable, Sendable { case running, completed, failed }

  /// Pi's id for the call; the result names it.
  public let callID: String?
  public let name: String
  /// Display copy only; `name` always retains the wire identifier for expanded details.
  public var displayName: String { ToolWording(name).label }

  public var summary: String {
    let wording = ToolWording(name)
    switch status {
    case .running: return wording.running + "…"
    case .completed: return wording.past
    case .failed: return "Failed · " + wording.label
    }
  }
  public let kind: Kind
  /// The file or pattern the tool works on.
  public let subtitle: String?
  /// What was run: the shell command, or nothing for tools that have no such text.
  public let command: String?
  public fileprivate(set) var status: Status
  public fileprivate(set) var output: String
  /// The output was cut short to cross the wire; the Mac has all of it.
  public fileprivate(set) var outputTruncated = false
  /// What it was given, to show.
  public var input: ToolInput?
  /// The pictures it came back with: those in its result (a read of an image), and image assets
  /// its output names (a computer tool's screenshot, which codemode prints as an attachment).
  public fileprivate(set) var images: [ChatImage] = []
  /// An interactive page this tool stored. The app draws it instead of the tool card.
  public fileprivate(set) var page: AgentPage?
  /// Raw arguments kept only while pending or when `page != nil` so MCP Apps receive `ui/notifications/tool-input`.
  public fileprivate(set) var rawArguments: JSONValue?
  /// Standard MCP CallToolResult payload kept only when `page != nil` so MCP Apps receive `ui/notifications/tool-result`.
  public fileprivate(set) var resultPayload: JSONValue?

  /// Context passed into an MCP App's `WidgetBridge` after `ui/notifications/initialized`.
  public var widgetToolContext: WidgetToolContext {
    WidgetToolContext(toolName: name, arguments: rawArguments, result: resultPayload)
  }

  static func kind(of name: String) -> Kind {
    switch name {
    case "bash", "exec_command", "functions.exec_command", "shell_command": .shell
    case "edit", "write": .edit
    case "read": .file
    case "grep", "find", "ls", "search": .search
    default: .generic
    }
  }

  fileprivate mutating func fill(_ result: ToolResult) {
    status = result.status
    output = result.output
    outputTruncated = result.truncated
    images = result.images
    if let resolved = result.page {
      page = resolved.withFallbackContext(toolName: name, arguments: rawArguments)
      resultPayload = result.resultPayload
    } else {
      page = nil
      rawArguments = nil
      resultPayload = nil
    }
  }
}

/// What a tool was given, as it reads best: a shell command, a script (codemode), the change an edit
/// makes, the file a write writes, or else its arguments. As on the web.
public struct ToolInput: Equatable, Sendable {
  public enum Kind: Equatable, Sendable { case command, code, diff, text, arguments }
  public let kind: Kind
  /// For a diff, one line per changed line, starting `-` or `+`.
  public let text: String

  public init(kind: Kind, text: String) {
    self.kind = kind
    self.text = text
  }

  /// What `arguments` say to show; nil when there is nothing beyond the tool's subtitle.
  init?(name: String, kind: ToolActivity.Kind, arguments: JSONValue?) {
    guard let arguments, case .object(let fields) = arguments else { return nil }
    if kind == .shell {
      guard let command = (fields["command"] ?? fields["cmd"])?.stringValue, !command.isEmpty else { return nil }
      self.init(kind: .command, text: command)
    } else if ["exec", "functions.exec", "codemode", "apply_patch"].contains(name), let input = fields["input"]?.stringValue, !input.isEmpty {
      self.init(kind: name == "apply_patch" ? .diff : .code, text: input)
    } else if let code = fields["code"]?.stringValue, !code.isEmpty {
      self.init(kind: .code, text: code)
    } else if name == "edit" {
      let edits = fields["edits"]?.arrayValue ?? [arguments]
      let lines = edits.flatMap { edit -> [String] in
        guard let before = (edit["oldText"] ?? edit["old_string"])?.stringValue,
          let after = (edit["newText"] ?? edit["new_string"])?.stringValue
        else { return [] }
        return before.components(separatedBy: "\n").map { "-" + $0 } + after.components(separatedBy: "\n").map { "+" + $0 }
      }
      guard !lines.isEmpty else { return nil }
      self.init(kind: .diff, text: lines.joined(separator: "\n"))
    } else if name == "write" {
      guard let content = fields["content"]?.stringValue else { return nil }
      self.init(kind: .text, text: content)
    } else if kind == .file || kind == .search {
      // Read, search and the like say all they were given in their subtitle.
      return nil
    } else {
      let shown = fields.filter { _, value in value != .null && value != .string("") }
      guard !shown.isEmpty else { return nil }
      self.init(kind: .arguments, text: JSONValue.object(shown).pretty())
    }
  }
}

extension JSONValue {
  /// Written out as JSON, two spaces to a level, keys in order.
  func pretty(_ indent: String = "") -> String {
    let inner = indent + "  "
    switch self {
    case .null: return "null"
    case .bool(let value): return value ? "true" : "false"
    case .number(let value): return value == value.rounded() && abs(value) < 1e15 ? String(Int64(value)) : String(value)
    case .string(let value): return Self.quoted(value)
    case .array(let values):
      if values.isEmpty { return "[]" }
      return "[\n" + values.map { inner + $0.pretty(inner) }.joined(separator: ",\n") + "\n" + indent + "]"
    case .object(let fields):
      if fields.isEmpty { return "{}" }
      return "{\n" + fields.keys.sorted().map { inner + Self.quoted($0) + ": " + fields[$0]!.pretty(inner) }.joined(separator: ",\n")
        + "\n" + indent + "}"
    }
  }

  private static func quoted(_ text: String) -> String {
    let data = (try? JSONSerialization.data(withJSONObject: text, options: [.fragmentsAllowed, .withoutEscapingSlashes])) ?? Data()
    return String(decoding: data, as: UTF8.self)
  }
}

/// How a tool call ended, as its result message says.
private struct ToolResult: Equatable, Sendable {
  let status: ToolActivity.Status
  let output: String
  var truncated = false
  var images: [ChatImage] = []
  var page: AgentPage?
  var resultPayload: JSONValue?
}

/// A picture in a message, as Pi recorded it, or one kept in the account's assets (RFD0030).
public struct ChatImage: Equatable, Sendable, Identifiable {
  public enum Source: Equatable, Sendable {
    /// Its bytes, in the record.
    case data(Data)
    /// The asset's 64 hex digits: `/api/v1/account/assets/<hex>` downloads it.
    case asset(String)
  }

  public let id: Int
  public let source: Source
  public let mimeType: String?

  public init(id: Int, source: Source, mimeType: String?) {
    self.id = id
    self.source = source
    self.mimeType = mimeType
  }

  /// Image assets, named as an attachment is: `{"asset":"sha256:<hex>","mimeType":"image/…"}`.
  private static let assetObject = #/\{[^{}]*"asset"\s*:\s*"sha256:([0-9a-f]{64})"[^{}]*\}/#
  private static let assetRef = #/sha256:([0-9a-f]{64})/#
  private static let mimeType = #/"mimeType"\s*:\s*"([^"]+)"/#
  private static let imageTypes: Set<String> = ["image/png", "image/jpeg", "image/gif", "image/webp"]

  /// Resolves a valid `sha256:<64 lowercase hex>` raster image asset ref, or `nil` when the hash
  /// or MIME type is not a supported raster image.
  static func asset(ref: String, mimeType: String?, id: Int) -> ChatImage? {
    guard let match = ref.wholeMatch(of: assetRef),
      let mimeType, imageTypes.contains(mimeType)
    else { return nil }
    return ChatImage(id: id, source: .asset(String(match.output.1)), mimeType: mimeType)
  }

  /// The image assets a tool's output names: a computer tool's screenshot comes back as an
  /// attachment kept in the account's assets, which codemode prints as JSON. Each once, in the
  /// order named, numbered from `first`. As on the web.
  public static func assets(in output: String, from first: Int = 0) -> [ChatImage] {
    var seen = Set<String>()
    var images: [ChatImage] = []
    for match in output.matches(of: assetObject) {
      let hex = String(match.output.1)
      guard let type = match.output.0.firstMatch(of: mimeType).map({ String($0.output.1) }), imageTypes.contains(type),
        seen.insert(hex).inserted
      else { continue }
      images.append(ChatImage(id: first + images.count, source: .asset(hex), mimeType: type))
    }
    return images
  }
}

/// What Pi is asking the person, while it waits for an answer.
public struct ChatQuestion: Equatable, Sendable {
  public enum Kind: String, Equatable, Sendable {
    /// Yes or no.
    case confirm
    /// A line of text.
    case input
    /// One of several choices; the choices are only shown on the Mac.
    case select
    /// A longer text, or a screen of the extension's own; answered on the Mac.
    case editor, custom
  }

  public let kind: Kind
  public let title: String?

  /// Terminal-only progress is not a question the phone can answer.
  /// Keep the waiting state, but never manufacture a generic approval card.
  public var canAnswerHere: Bool {
    guard kind == .confirm || kind == .input else { return false }
    return !(title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
  }
}

/// One thing in the conversation.
public struct ChatMessage: Identifiable, Equatable, Sendable {
  public enum Role: Equatable, Sendable {
    case user
    case assistant
    /// What Pi reasoned before answering; shown quietly.
    case thinking
    case tool
    case notice
    case warning
  }

  /// Stable across reloads: the record that made it.
  public let id: String
  public var share: ShareStatus?
  public let role: Role
  public let text: String
  /// Prose roles, parsed once here and not each time the screen redraws.
  public let blocks: [MarkdownBlock]
  /// When it happened, in milliseconds since 1970, as Pi recorded it.
  public let timestamp: Int64?
  public fileprivate(set) var tool: ToolActivity?
  public var images: [ChatImage] = []
  /// A reply's pieces, by when Pi wrote it and their place in it: the same while the reply is
  /// written and once it is recorded, so the conversation carries it from one to the other.
  public var replyKey: String?
  /// The same durable record can produce several visible pieces. Only its last piece gets a trail.
  public fileprivate(set) var checkpoint: BranchPoint?
  public fileprivate(set) var endsRecord = false
  public fileprivate(set) var canEdit = false
  public fileprivate(set) var skill: String?
  /// Typed pi/3 metadata and its cached presentation, distinct from ordinary human turns.
  public fileprivate(set) var axoOrigin: MessageOrigin?
  public fileprivate(set) var systemEvent: SystemEvent?

  /// Who this message is to the conversation on screen: the reply it is part of, or its record.
  public var key: String { replyKey ?? id }

  static func replyKey(timestamp: Int64?, index: Int) -> String? {
    timestamp.map { "reply:\($0)#\(index)" }
  }
}

/// A client's prompt that the Session's Pi took while it was busy, and has not started on yet: the
/// log holds it as `axo.command.queued`, so it shows from the log alone, after a relaunch too
/// (RFD0033). Its user message takes its place, under the same key.
public struct QueuedPrompt: Identifiable, Equatable, Sendable {
  public let commandId: String
  public let delivery: PromptDelivery
  public let text: String
  /// The names of the files that go with it.
  public let attachments: [String]
  /// Where it shows: after the reply that was being written when it was sent, as the number of
  /// messages before it, so what the run writes later comes below it rather than it sinking below
  /// every new reply. Nil until that reply is recorded: it is the newest thing, and goes last.
  public internal(set) var at: Int?

  public init(commandId: String, delivery: PromptDelivery, text: String, attachments: [String], at: Int? = nil) {
    self.commandId = commandId
    self.delivery = delivery
    self.text = text
    self.attachments = attachments
    self.at = at
  }

  public var id: String { commandId }
  /// The same as its pending row's and its user message's.
  public var key: String { HostWorkbenchModel.PendingPrompt.key(commandId: commandId) }
}

/// A conversation as the host's records tell it (RFD0018). The records are the lines of the
/// agent's transcript, read by `entry(of:)`, the one place that knows the format. Whole messages
/// make the conversation; progress slots show the reply being written, a running tool's output and
/// a question, until a record says what came of them. A record already held is never applied
/// twice. A tool's result is not a message of its own: it fills in the tool that asked.
public struct ChatTranscript: Equatable, Sendable {
  public enum Activity: Equatable, Sendable {
    case idle
    case working
  }

  public private(set) var messages: [ChatMessage] = []
  /// Whether the agent is working, from host status or live turn evidence reconciled by the workbench.
  public private(set) var activity: Activity = .idle
  /// The reply the agent is writing, as far as it has got; gone once the reply is whole.
  public private(set) var live: [ChatMessage] = []
  /// What the agent is waiting for the person to answer.
  public private(set) var question: ChatQuestion?
  /// The records held, oldest first, without gaps.
  public private(set) var records: [ClientRecord] = []
  private var results: [String: ToolResult] = [:]
  /// When each recorded reply was started, as Pi stamps it. A reply's progress carries the same
  /// stamp, so a snapshot that arrives after its record (or is replayed on reopening) is known and
  /// not shown a second time below it.
  private var recordedReplies: Set<Int64> = []
  /// Running tools' output so far, by call id.
  private var toolOutput: [String: String] = [:]
  private var activeTurnTools: Set<String> = []
  private var unidentifiedOpenTool = false
  /// The latest durable turn is waiting for an assistant reply, tools, or a reply after tools.
  public private(set) var hasUnsettledTurn = false
  public var hasRunningTools: Bool { !activeTurnTools.isEmpty || unidentifiedOpenTool }
  public var hasLiveProgress: Bool { !live.isEmpty || !toolOutput.isEmpty }
  /// The clients' prompts whose user message the log holds, by commandId (RFD0024).
  public private(set) var delivered: Set<String> = []
  /// The entry id of the newest user message: the turn a stop names while the agent works.
  public private(set) var lastUserEntry: String?
  /// A receipt whose user message has not been read yet.
  private var receipt: String?
  /// Prompts the Session's Pi took while busy and has not started on, in the order it took them.
  public private(set) var queued: [QueuedPrompt] = []
  /// How many messages there were once the first reply held was recorded: where a queued prompt
  /// from an older page, with no reply after it on that page, goes when the page comes.
  private var firstReplyEnd: Int?

  /// The custom entry the Session's Pi writes just before a client's prompt: its commandId.
  static let receiptEntry = "axo.command"
  /// The custom entry it writes for a prompt it takes while busy, before saying it took it.
  static let queuedEntry = "axo.command.queued"

  public init() {}

  /// A conversation read from records, oldest first. Parsing is the expensive part (every
  /// message's Markdown), so a page is made away from the main actor and then joined to what is
  /// shown with `prepend(older:)`.
  public init(records: [ClientRecord]) {
    append(records)
  }

  /// The first cursor held, or nil when none is.
  public var firstCursor: Int64? { records.first?.cursor }
  /// The last cursor held: what the next record follows.
  public var lastCursor: Int64 { records.last?.cursor ?? 0 }

  /// Records after the last held; any already held are skipped.
  public mutating func append(_ new: [ClientRecord]) {
    for record in new where record.cursor > lastCursor {
      records.append(record)
      apply(record)
    }
  }

  /// Puts an older page, parsed apart, before everything shown. Only the page's own messages are
  /// touched (its tools may be answered by results already shown), not the whole conversation.
  public mutating func prepend(older page: ChatTranscript) {
    let first = firstCursor ?? .max
    guard page.lastCursor < first, !page.records.isEmpty else { return }
    // Stages on both sides of a page boundary occupy the original row, with the newest value.
    // Replay this uncommon overlap so queued-prompt offsets still refer to the right messages.
    let previousShares = Set(page.messages.compactMap { $0.share?.operationID })
    if !previousShares.isEmpty && messages.contains(where: { $0.share.map { previousShares.contains($0.operationID) } == true }) {
      let newer = records
      var joined = page
      joined.toolOutput = toolOutput
      joined.append(newer)
      joined.live = live
      joined.question = question
      joined.activity = activity
      self = joined
      return
    }
    // What is held now sits after the page's messages.
    let shift = page.messages.count
    for index in queued.indices { queued[index].at = queued[index].at.map { $0 + shift } }
    let heldFirstReply = firstReplyEnd.map { $0 + shift }
    firstReplyEnd = page.firstReplyEnd ?? heldFirstReply
    var older = page.messages
    for index in older.indices {
      if let callID = older[index].tool?.callID, let result = results[callID] { older[index].tool?.fill(result) }
    }
    messages.insert(contentsOf: older, at: 0)
    records.insert(contentsOf: page.records, at: 0)
    results.merge(page.results) { newer, _ in newer }
    recordedReplies.formUnion(page.recordedReplies)
    delivered.formUnion(page.delivered)
    // What waited then may have been delivered since; one the page has no reply after goes after
    // the first reply held now, recorded while it waited.
    let held = page.queued.filter { !delivered.contains($0.commandId) }.map { prompt in
      var prompt = prompt
      if prompt.at == nil, let end = heldFirstReply { prompt.at = end }
      return prompt
    }
    queued = held + queued
    if lastUserEntry == nil { lastUserEntry = page.lastUserEntry }
  }

  /// The host's copy was cut back: everything after `keep` goes.
  public mutating func cut(keep: Int64) {
    guard lastCursor > keep else { return }
    let kept = records.filter { $0.cursor <= keep }
    messages = []
    records = []
    results = [:]
    recordedReplies = []
    delivered = []
    lastUserEntry = nil
    receipt = nil
    queued = []
    firstReplyEnd = nil
    activeTurnTools = []
    unidentifiedOpenTool = false
    hasUnsettledTurn = false
    append(kept)
  }

  /// A progress slot's newest snapshot, or null to clear it: `"message"` is the reply being
  /// written, `"question"` what the agent asks, any other slot a running tool's call id.
  public mutating func progress(slot: String, snapshot: JSONValue) {
    switch slot {
    case "message":
      guard let message = snapshot["message"], message["role"]?.stringValue == "assistant",
        Self.timestamp(of: message).map(recordedReplies.contains) != true
      else {
        live = []
        return
      }
      let timestamp = Self.timestamp(of: message)
      live = Self.pieces(of: message, role: "assistant").enumerated().map { index, piece in
        ChatMessage(
          id: "live#\(index)", role: piece.role, text: piece.text,
          // Parsed as it grows: a reply is short enough that this keeps up.
          blocks: piece.role == .assistant || piece.role == .thinking ? MarkdownBlocks.parse(piece.text) : [],
          timestamp: nil, tool: piece.tool, images: piece.images,
          replyKey: ChatMessage.replyKey(timestamp: timestamp, index: index))
      }
    case "question":
      guard snapshot != .null else {
        question = nil
        return
      }
      let kind = snapshot["kind"]?.stringValue.flatMap(ChatQuestion.Kind.init(rawValue:)) ?? .custom
      question = ChatQuestion(kind: kind, title: snapshot["title"]?.stringValue)
    default:
      guard snapshot != .null else {
        toolOutput[slot] = nil
        return
      }
      let output = Self.visibleText(snapshot["partialResult"]?["content"])
      toolOutput[slot] = output
      if let index = messages.firstIndex(where: { $0.tool?.callID == slot }), messages[index].tool?.status == .running {
        messages[index].tool?.output = output
      }
    }
  }

  /// Whether the agent is working, as the host says. Going idle also ends a reply and a question
  /// left open.
  public mutating func settle(working: Bool) {
    activity = working ? .working : .idle
    if !working {
      live = []
      question = nil
      toolOutput = [:]
    }
  }

  private mutating func apply(_ record: ClientRecord) {
    let entry = Self.entry(of: record)
    // A receipt followed by anything but its user message ran as a command (`/axo-share`), which
    // writes none: nothing more of it will come.
    if let taken = receipt, !Self.mayFollowReceipt(entry) {
      delivered.insert(taken)
      queued.removeAll { $0.commandId == taken }
      receipt = nil
    }
    if case .receipt(let commandId) = entry {
      receipt = commandId
      return
    }
    if case .queued(let prompt) = entry {
      if !delivered.contains(prompt.commandId), !queued.contains(where: { $0.commandId == prompt.commandId }) {
        queued.append(prompt)
      }
      return
    }
    if case .share(let status) = entry {
      let id = "share:\(status.operationID.uuidString.lowercased())"
      let message = ChatMessage(id: id, share: status, role: .notice, text: status.stage.label, blocks: [], timestamp: nil, tool: nil)
      if let index = messages.firstIndex(where: { $0.id == id }) { messages[index] = message }
      else { messages.append(message) }
      return
    }
    if case .compaction(let id) = entry {
      messages.append(ChatMessage(id: id, role: .notice, text: "Context compacted.", blocks: [], timestamp: nil, tool: nil))
      return
    }
    guard case .message(let id, let message, let origin) = entry, let role = message["role"]?.stringValue else {
      return
    }
    // The person's message sent by a client: keyed as its pending row was (see `PendingPrompt.key`).
    let promptKey = role == "user" ? receipt.map { HostWorkbenchModel.PendingPrompt.key(commandId: $0) } : nil
    if role == "user" {
      lastUserEntry = id
      activeTurnTools = []
      unidentifiedOpenTool = false
      hasUnsettledTurn = true
      if let receipt {
        delivered.insert(receipt)
        queued.removeAll { $0.commandId == receipt }
      }
      receipt = nil
    }
    if role == "toolResult" {
      recordResult(of: message)
      return
    }
    let timestamp = Self.timestamp(of: message)
    if role == "assistant" {
      live = []
      if let timestamp { recordedReplies.insert(timestamp) }
    }
    defer {
      if role == "assistant" {
        // The reply being written when they were sent is recorded: they go after it.
        if firstReplyEnd == nil { firstReplyEnd = messages.count }
        for index in queued.indices where queued[index].at == nil { queued[index].at = messages.count }
      }
    }
    var recorded = Self.pieces(of: message, role: role)
    if role == "assistant", let warning = Self.limitWarning(of: message) {
      recorded.append(Piece(role: .warning, text: warning, tool: nil))
    }
    let editable = role == "user" && Self.editableContent(message["content"])
    var startedTools = false
    for (index, piece) in recorded.enumerated() {
      var tool = piece.tool
      if role == "assistant", let tool {
        startedTools = true
        if let callID = tool.callID {
          if results[callID] == nil { activeTurnTools.insert(callID) }
        } else { unidentifiedOpenTool = true }
      }
      if let callID = tool?.callID {
        if let result = results[callID] { tool?.fill(result) } else if let output = toolOutput[callID] { tool?.output = output }
      }
      let event = role == "user" ? SystemEvent.parse(piece.text, origin: origin, legacyOrigin: message["origin"]?.stringValue) : nil
      messages.append(
        ChatMessage(
          id: index == 0 ? id : "\(id)#\(index)", role: piece.role, text: piece.text,
          blocks: piece.role == .assistant || piece.role == .thinking ? MarkdownBlocks.parse(piece.text) : [],
          timestamp: timestamp, tool: tool, images: piece.images,
          replyKey: role == "assistant"
            ? ChatMessage.replyKey(timestamp: timestamp, index: index) : index == 0 ? promptKey : promptKey.map { "\($0)#\(index)" },
          checkpoint: BranchPoint(cursor: record.cursor, hash: record.hash), endsRecord: index == recorded.count - 1,
          canEdit: editable && event == nil, skill: piece.skill, axoOrigin: role == "user" ? origin : nil, systemEvent: event))
    }
    if role == "assistant" {
      let reason = message["stopReason"]?.stringValue
      hasUnsettledTurn = reason != "aborted" && reason != "error" && (startedTools || reason == "toolUse")
      if !hasUnsettledTurn {
        activeTurnTools = []
        unidentifiedOpenTool = false
      }
    }
  }

  /// What can come between a receipt and its user message: a system message, or an entry that
  /// shows nothing (a model change, say).
  private static func mayFollowReceipt(_ entry: Entry) -> Bool {
    switch entry {
    case .other, .compaction: true
    case .message(_, let message, _): ["user", "system"].contains(message["role"]?.stringValue)
    case .receipt, .queued, .share: false
    }
  }

  /// When Pi started the message, in milliseconds since 1970.
  private static func timestamp(of message: JSONValue) -> Int64? {
    message["timestamp"]?.numberValue.map { Int64($0) }
  }

  /// A record as the conversation sees it: a message, a client's receipt, or nothing to show.
  private enum Entry {
    case message(id: String, JSONValue, MessageOrigin?)
    case receipt(commandId: String)
    case share(ShareStatus)
    case queued(QueuedPrompt)
    case compaction(id: String)
    case other
  }

  /// The format adapter for `pi/3`: Pi's session file entries.
  private static func entry(of record: ClientRecord) -> Entry {
    guard record.format == "pi/3", let value = try? JSONDecoder().decode(JSONValue.self, from: Data(record.line.utf8))
    else { return .other }
    if value["type"]?.stringValue == "custom", value["customType"]?.stringValue == "axo_share_status" {
      return ShareStatus(value["data"]).map(Entry.share) ?? .other
    }
    if value["type"]?.stringValue == "compaction" {
      return .compaction(id: value["id"]?.stringValue ?? "#\(record.cursor)")
    }
    if value["type"]?.stringValue == "custom", value["customType"]?.stringValue == receiptEntry {
      guard let commandId = value["data"]?["commandId"]?.stringValue else { return .other }
      return .receipt(commandId: commandId)
    }
    if value["type"]?.stringValue == "custom", value["customType"]?.stringValue == queuedEntry {
      let data = value["data"]
      guard let commandId = data?["commandId"]?.stringValue, let text = data?["text"]?.stringValue else { return .other }
      return .queued(
        QueuedPrompt(
          commandId: commandId,
          delivery: data?["delivery"]?.stringValue.flatMap(PromptDelivery.init(rawValue:)) ?? .followUp,
          text: text.trimmingCharacters(in: .whitespacesAndNewlines),
          attachments: (data?["attachments"]?.arrayValue ?? []).compactMap { $0["name"]?.stringValue }))
    }
    guard value["type"]?.stringValue == "message", let message = value["message"], case .object = message
    else { return .other }
    let rawOrigin = value["axoOrigin"].flatMap { $0 == .null ? nil : $0 } ?? message["axoOrigin"]
    let origin = rawOrigin.flatMap { MessageOrigin($0) }
    return .message(id: value["id"]?.stringValue ?? "#\(record.cursor)", message, origin)
  }

  private mutating func recordResult(of message: JSONValue) {
    guard let callID = message["toolCallId"]?.stringValue else { return }
    let status: ToolActivity.Status = message["isError"]?.boolValue == true ? .failed : .completed
    let output = Self.visibleText(message["content"])
    var seenAssets = Set<String>()
    var images: [ChatImage] = []
    for image in Self.images(in: message["content"]) + ChatImage.assets(in: output) {
      if case .asset(let hex) = image.source, !seenAssets.insert(hex).inserted { continue }
      images.append(ChatImage(id: images.count, source: image.source, mimeType: image.mimeType))
    }
    let matchingIndex = messages.firstIndex(where: { $0.tool?.callID == callID })
    let matchingTool = matchingIndex.flatMap { messages[$0].tool }
    let page = status == .failed ? nil : AgentPage.resolve(
      toolResult: message,
      toolName: matchingTool?.name ?? message["toolName"]?.stringValue,
      toolArguments: matchingTool?.rawArguments
    )
    let result = ToolResult(
      status: status, output: output,
      truncated: message["truncated"]?.boolValue == true,
      images: images,
      page: page,
      resultPayload: page != nil ? AgentPage.toolResultPayload(from: message) : nil)
    results[callID] = result
    toolOutput[callID] = nil
    activeTurnTools.remove(callID)
    if let index = matchingIndex {
      messages[index].tool?.fill(result)
    }
  }

  private struct Piece {
    let role: ChatMessage.Role
    let text: String
    var tool: ToolActivity?
    var images: [ChatImage] = []
    var skill: String?
  }

  private static func editableContent(_ content: JSONValue?) -> Bool {
    guard content?.stringValue != nil || content?.arrayValue?.allSatisfy({
      $0["type"]?.stringValue == "text" && $0["text"]?.stringValue != nil
    }) == true else { return false }
    return !visibleText(content).contains("axo-asset:sha256:")
  }

  /// What the person said, with the lines pi-axo adds for a prompt's attachments (RFD0030) made
  /// short: an image's goes (the image shows itself), a file's becomes "📎 name".
  public static func attachmentsShown(_ text: String) -> String {
    guard text.contains("axo-asset:sha256:") else { return text }
    let image = /^\[Attached image: .+ at .+ axo-asset:sha256:[0-9a-f]{64}\]$/
    let file = /^\[Attached file: (.+) \([^,()]+, [^()]+\) at .+ axo-asset:sha256:[0-9a-f]{64}\]$/
    let lines = text.split(separator: "\n", omittingEmptySubsequences: false).compactMap { line -> String? in
      if line.wholeMatch(of: image) != nil { return nil }
      if let match = line.wholeMatch(of: file) { return "📎 \(match.1)" }
      return String(line)
    }
    // The blank lines between what was taken out fold into one.
    return lines.enumerated().filter { index, line in !(line.isEmpty && index > 0 && lines[index - 1].isEmpty) }
    .map(\.element)
    .joined(separator: "\n")
    .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func pieces(of message: JSONValue, role: String) -> [Piece] {
    let content = message["content"]
    switch role {
    case "user":
      let text = attachmentsShown(visibleText(content))
      let images = Self.images(in: content)
      let expanded = SkillMentions.expanded(text)
      return text.isEmpty && images.isEmpty ? [] : [
        Piece(role: .user, text: expanded?.prompt ?? text, tool: nil, images: images, skill: expanded?.name)
      ]
    case "assistant":
      var pieces = assistantBlocks(content)
      // Some events list the calls apart from the content.
      for call in message["toolCalls"]?.arrayValue ?? [] {
        if let tool = toolActivity(from: call) { pieces.append(Piece(role: .tool, text: "", tool: tool)) }
      }
      return pieces
    default:
      return []
    }
  }

  /// Only recognized provider failures (and Axo Cloud's own redacted terminal errors) get rendered. Never render raw upstream errors.
  private static func limitWarning(of message: JSONValue) -> String? {
    guard message["stopReason"]?.stringValue == "error", let rawValue = message["errorMessage"]?.stringValue else { return nil }
    let raw = String(rawValue.prefix(4096)).trimmingCharacters(in: .whitespacesAndNewlines)
    let error = raw.lowercased()
    if error.contains(/context_length_exceeded|context_window_exceeded|(?:prompt|input) is too long|maximum context length|context window (?:is full|exceeded)|exceeds (?:the )?context window/) {
      return "Context limit reached. Compact the conversation or start a new session."
    }
    if error.contains(/insufficient_quota|usage_limit_reached|credit balance is too low|insufficient credits|out of credits|exceeded your current quota|spending limit reached|provider http 402/) {
      return "Provider quota exhausted. Switch models or check your provider account."
    }
    if message["api"]?.stringValue == "axo-cloud" {
      if error.contains(/provider http (?:401|403)/) {
        return "Provider authentication or permission failed (HTTP 401/403). Check your credentials, BYOK keys, or billing in Settings → Providers."
      }
      if error.contains(/provider http (?:404|410)|model unavailable/) {
        return "This model is unavailable or deprecated on the selected provider. Choose another model."
      }
      if error.contains(/provider http 429|cooldown active/) {
        return "Provider rate limit or cooldown active. Try another model or clear cooldowns in Settings → Providers."
      }
      return raw.isEmpty ? "The cloud turn failed. Check Settings → Providers and try again." : String(raw.prefix(320))
    }
    return nil
  }

  /// The reply in the order Pi wrote it: reasoning, words, then the tools it reached for.
  private static func assistantBlocks(_ content: JSONValue?) -> [Piece] {
    if let text = content?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) {
      return text.isEmpty ? [] : [Piece(role: .assistant, text: text, tool: nil)]
    }
    var pieces: [Piece] = []
    var words: [String] = []
    var images: [ChatImage] = []
    func flushWords() {
      let text = words.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
      if !text.isEmpty || !images.isEmpty { pieces.append(Piece(role: .assistant, text: text, tool: nil, images: images)) }
      words = []
      images = []
    }
    for block in content?.arrayValue ?? [] {
      switch block["type"]?.stringValue {
      case "text":
        if let text = block["text"]?.stringValue { words.append(text) }
      case "image":
        if let image = Self.image(block, index: images.count) { images.append(image) } else { words.append("[Image attachment]") }
      case "thinking":
        flushWords()
        let text = block["thinking"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !text.isEmpty { pieces.append(Piece(role: .thinking, text: text, tool: nil)) }
      case "toolCall":
        flushWords()
        if let tool = toolActivity(from: block) { pieces.append(Piece(role: .tool, text: "", tool: tool)) }
      default:
        break
      }
    }
    flushWords()
    return pieces
  }

  private static func toolActivity(from call: JSONValue) -> ToolActivity? {
    guard let name = call["name"]?.stringValue else { return nil }
    let arguments = call["arguments"]
    let kind = ToolActivity.kind(of: name)
    var subtitle = ["path", "file_path", "pattern", "query"].lazy.compactMap { arguments?[$0]?.stringValue }.first
    if name == "read", let path = subtitle, let range = lineRange(arguments) { subtitle = "\(path) · \(range)" }
    return ToolActivity(
      callID: call["id"]?.stringValue, name: name, kind: kind,
      subtitle: kind == .shell ? nil : subtitle,
      command: kind == .shell ? arguments?["command"]?.stringValue : nil,
      status: .running, output: "",
      input: ToolInput(name: name, kind: kind, arguments: arguments),
      rawArguments: kind == .generic ? arguments : nil)
  }

  /// The lines a read asked for, as "lines 10–59"; nil for the whole file.
  private static func lineRange(_ arguments: JSONValue?) -> String? {
    let offset = arguments?["offset"]?.numberValue.map(Int.init)
    let limit = arguments?["limit"]?.numberValue.map(Int.init)
    if offset == nil, limit == nil { return nil }
    let first = offset ?? 1
    guard let limit else { return "from line \(first)" }
    return "lines \(first)–\(first + limit - 1)"
  }

  /// The words of a message. A picture that came with its data or a valid raster asset ref is shown
  /// as itself (`images`); one without (cut to cross the wire, or invalid) is named.
  private static func visibleText(_ content: JSONValue?) -> String {
    if let text = content?.stringValue { return text.trimmingCharacters(in: .whitespacesAndNewlines) }
    return (content?.arrayValue ?? []).compactMap { block -> String? in
      switch block["type"]?.stringValue {
      case "text": block["text"]?.stringValue
      case "image": image(block, index: 0) == nil ? "[Image attachment]" : nil
      default: nil
      }
    }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func images(in content: JSONValue?) -> [ChatImage] {
    var images: [ChatImage] = []
    for block in content?.arrayValue ?? [] where block["type"]?.stringValue == "image" {
      if let image = image(block, index: images.count) { images.append(image) }
    }
    return images
  }

  private static func image(_ block: JSONValue, index: Int) -> ChatImage? {
    if let encoded = block["data"]?.stringValue, let data = Data(base64Encoded: encoded), !data.isEmpty {
      return ChatImage(id: index, source: .data(data), mimeType: block["mimeType"]?.stringValue)
    }
    if let ref = block["asset"]?.stringValue {
      return ChatImage.asset(ref: ref, mimeType: block["mimeType"]?.stringValue, id: index)
    }
    return nil
  }
}
