import AxoProtocol
import Foundation

/// Pure, bounded transcript reducer for one local Mac Session.
///
/// Combines durable Pi/3 JSONL records loaded from `TerminalSession.piSessionFile` with live
/// `pi.event` notifications pushed by axod, reconciling optimistic sent prompts and tool results
/// without duplicates and capping retained history to `maxMessages`.
struct BubbleChatTranscript: Equatable, Sendable {
  static let defaultMaxMessages = 200
  static let defaultMaxTranscriptBytes = 2 * 1024 * 1024
  static let maxToolOutputCharacters = 4_000

  let maxMessages: Int
  private(set) var recorded: [BubbleChatMessage] = []
  private(set) var liveAssistant: [BubbleChatMessage] = []

  private var pendingUserPrompts: [PendingPrompt] = []
  private var inFlightUserMessageID: String?
  private var toolMessageIDsByCallID: [String: String] = [:]
  private var toolHeadersByCallID: [String: String] = [:]
  private var earlyToolResults: [String: ToolOutcome] = [:]
  private var recordedAssistantTimestamps: Set<Int64> = []
  private var nextSequence: UInt64 = 0

  init(maxMessages: Int = defaultMaxMessages) {
    self.maxMessages = max(1, maxMessages)
  }

  /// Ordered chat messages (durable + currently streaming assistant reply), bounded to `maxMessages`
  /// with unique IDs.
  var messages: [BubbleChatMessage] {
    let combined: [BubbleChatMessage]
    if liveAssistant.isEmpty {
      combined = recorded
    } else {
      let recordedIDs = Set(recorded.map(\.id))
      combined = recorded + liveAssistant.filter { !recordedIDs.contains($0.id) }
    }
    if combined.count <= maxMessages { return combined }
    return Array(combined.suffix(maxMessages))
  }

  // MARK: - File Loading (off main actor)

  /// Reads at most the trailing `maxBytes` of a Pi/3 JSONL transcript file on disk.
  /// Returns `nil` when the file does not exist or cannot be opened.
  static func load(
    fromFileAt path: String,
    maxBytes: Int = defaultMaxTranscriptBytes,
    maxMessages: Int = defaultMaxMessages
  ) -> BubbleChatTranscript? {
    let url = URL(fileURLWithPath: path)
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }

    guard let fileSize = try? handle.seekToEnd() else { return nil }
    let byteLimit = UInt64(max(1, maxBytes))
    let truncatedHead = fileSize > byteLimit
    let startOffset = truncatedHead ? fileSize - byteLimit : 0
    do {
      try handle.seek(toOffset: startOffset)
    } catch {
      return nil
    }
    guard var data = try? handle.readToEnd() else { return nil }
    if truncatedHead, let newline = data.firstIndex(of: 0x0A) {
      data = Data(data[(newline + 1)...])
    }
    return parseJSONL(data, maxMessages: maxMessages)
  }

  /// Parses Pi/3 JSONL lines into a bounded transcript.
  static func parseJSONL(_ data: Data, maxMessages: Int = defaultMaxMessages) -> BubbleChatTranscript {
    var transcript = BubbleChatTranscript(maxMessages: maxMessages)
    guard !data.isEmpty else { return transcript }
    let decoder = JSONDecoder()
    var lineIndex = 0
    var start = data.startIndex

    while start < data.endIndex {
      let end = data[start...].firstIndex(of: 0x0A) ?? data.endIndex
      let line = data[start..<end]
      start = end < data.endIndex ? data.index(after: end) : data.endIndex
      lineIndex += 1
      guard !line.isEmpty else { continue }
      guard let entry = try? decoder.decode(JSONValue.self, from: Data(line)) else { continue }
      transcript.applyJSONLEntry(entry, lineIndex: lineIndex)
    }
    return transcript
  }

  /// Replaces durable state with a freshly loaded file snapshot while preserving unconfirmed
  /// optimistic prompts and any newer in-flight live reply.
  mutating func applyFileSnapshot(_ loaded: BubbleChatTranscript) {
    let previousPending = pendingUserPrompts
    let previousLive = liveAssistant

    recorded = loaded.recorded
    toolMessageIDsByCallID = loaded.toolMessageIDsByCallID
    toolHeadersByCallID = loaded.toolHeadersByCallID
    earlyToolResults = loaded.earlyToolResults
    recordedAssistantTimestamps = loaded.recordedAssistantTimestamps
    inFlightUserMessageID = nil
    pendingUserPrompts = []

    // Re-attach still-unconfirmed optimistic prompts unless the file already contains them.
    let recentUserTexts = Set(recorded.suffix(12).filter { $0.role == .user }.map(\.text))
    for pending in previousPending where !recentUserTexts.contains(pending.text) {
      pendingUserPrompts.append(pending)
      recorded.append(BubbleChatMessage(id: pending.id, role: .user, text: pending.text))
    }

    // Keep an in-flight streaming reply only if the file does not already hold it.
    if let liveStamp = previousLive.first?.timestamp, recordedAssistantTimestamps.contains(liveStamp) {
      liveAssistant = []
    } else {
      liveAssistant = previousLive
    }

    trimRecordedToBound()
  }

  // MARK: - Optimistic Local Prompts

  /// Records a prompt accepted by axod before its `pi.event` / transcript line arrives.
  mutating func recordOptimisticUserPrompt(_ text: String) {
    let cleaned = Self.cleanUserText(text)
    guard !cleaned.isEmpty else { return }
    let id = "local-prompt:\(nextID())"
    pendingUserPrompts.append(PendingPrompt(id: id, text: cleaned))
    recorded.append(BubbleChatMessage(id: id, role: .user, text: cleaned))
    trimRecordedToBound()
  }

  // MARK: - Live Event Updates

  /// Applies one `pi.event`. Returns `true` when the event payload was truncated on the wire and
  /// the caller should reload the durable transcript file (if available) to recover full content.
  @discardableResult
  mutating func apply(_ event: PiSessionEvent) -> Bool {
    switch event.name {
    case "message.start":
      applyLiveMessageStart(event.data["message"], eventSequence: event.sequence)
      return false
    case "message.update":
      applyLiveMessageUpdate(event.data["message"])
      return false
    case "message.end":
      let message = event.data["message"]
      applyLiveMessageEnd(message, eventSequence: event.sequence)
      return message?["truncated"]?.boolValue == true
    case "tool.start":
      applyToolStart(event.data, eventSequence: event.sequence)
      return false
    case "tool.update":
      applyToolUpdate(event.data)
      return false
    case "tool.end":
      applyToolEnd(event.data, eventSequence: event.sequence)
      return event.data["truncated"]?.boolValue == true
    case "agent.end", "agent.settled":
      settleLiveAssistant()
      return false
    case "activity.snapshot":
      if event.data["working"]?.boolValue == false {
        settleLiveAssistant()
      }
      return false
    default:
      return false
    }
  }

  /// Finalizes any lingering live assistant messages when a turn settles without `message.end`.
  mutating func settleLiveAssistant() {
    guard !liveAssistant.isEmpty else { return }
    let recordedIDs = Set(recorded.map(\.id))
    for item in liveAssistant {
      if recordedIDs.contains(item.id) { continue }
      if let stamp = item.timestamp, recordedAssistantTimestamps.contains(stamp) { continue }
      let settled = BubbleChatMessage(
        id: "settled:\(nextID())",
        role: item.role,
        text: item.text,
        appHTML: item.appHTML,
        timestamp: item.timestamp)
      recorded.append(settled)
    }
    for stamp in liveAssistant.compactMap(\.timestamp) {
      recordedAssistantTimestamps.insert(stamp)
    }
    liveAssistant = []
    trimRecordedToBound()
  }

  // MARK: - JSONL Entry Reduction

  private mutating func applyJSONLEntry(_ value: JSONValue, lineIndex: Int) {
    guard let type = value["type"]?.stringValue else { return }
    switch type {
    case "compaction":
      let id = value["id"]?.stringValue ?? "compaction:\(lineIndex)"
      appendRecorded(BubbleChatMessage(id: id, role: .system, text: "Context compacted."))
    case "message":
      guard let message = value["message"], case .object = message else { return }
      let id = value["id"]?.stringValue ?? "entry:\(lineIndex)"
      applyRecordedMessage(id: id, message: message)
    default:
      // Headers (`session`), custom receipts (`axo.command`), and hidden notices are ignored.
      break
    }
  }

  private mutating func applyRecordedMessage(id: String, message: JSONValue) {
    guard let role = message["role"]?.stringValue else { return }
    let timestamp = Self.timestamp(of: message)
    switch role {
    case "user":
      let text = Self.cleanUserText(Self.visibleText(message["content"]))
      guard !text.isEmpty else { return }
      appendRecorded(BubbleChatMessage(id: id, role: .user, text: text, timestamp: timestamp))
    case "assistant":
      if let timestamp { recordedAssistantTimestamps.insert(timestamp) }
      for piece in Self.assistantMessages(baseID: id, message: message, timestamp: timestamp) {
        appendAssistantPiece(piece)
      }
    case "toolResult":
      applyToolResultMessage(id: id, message: message, timestamp: timestamp)
    case "system":
      let text = Self.visibleText(message["content"])
      guard !text.isEmpty else { return }
      appendRecorded(BubbleChatMessage(id: id, role: .system, text: text, timestamp: timestamp))
    default:
      break
    }
  }

  // MARK: - Live Message Reduction

  private mutating func applyLiveMessageStart(_ message: JSONValue?, eventSequence: UInt64) {
    guard let message, let role = message["role"]?.stringValue else { return }
    let timestamp = Self.timestamp(of: message)
    switch role {
    case "user":
      let text = Self.cleanUserText(Self.visibleText(message["content"]))
      guard !text.isEmpty else { return }
      if let confirmedID = confirmPendingUserPrompt(text: text, timestamp: timestamp) {
        inFlightUserMessageID = confirmedID
        return
      }
      if let timestamp,
        let existing = recorded.suffix(12).last(where: {
          $0.role == .user && $0.timestamp == timestamp && $0.text == text
        })
      {
        inFlightUserMessageID = existing.id
        return
      }
      let id = "live-user:\(timestamp ?? Int64(eventSequence)):\(nextID())"
      inFlightUserMessageID = id
      appendRecorded(BubbleChatMessage(id: id, role: .user, text: text, timestamp: timestamp))
    case "assistant":
      applyLiveMessageUpdate(message)
    case "system":
      let text = Self.visibleText(message["content"])
      guard !text.isEmpty else { return }
      let id = "live-system:\(timestamp ?? Int64(eventSequence)):\(nextID())"
      appendRecorded(BubbleChatMessage(id: id, role: .system, text: text, timestamp: timestamp))
    default:
      break
    }
  }

  private mutating func applyLiveMessageUpdate(_ message: JSONValue?) {
    guard let message, message["role"]?.stringValue == "assistant" else { return }
    let timestamp = Self.timestamp(of: message)
    if let timestamp, recordedAssistantTimestamps.contains(timestamp) {
      liveAssistant = []
      return
    }
    let baseID = timestamp.map { "live:\($0)" } ?? "live"
    let pieces = Self.assistantMessages(baseID: baseID, message: message, timestamp: timestamp)
    liveAssistant = pieces.map { $0.message }
  }

  private mutating func applyLiveMessageEnd(_ message: JSONValue?, eventSequence: UInt64) {
    guard let message, let role = message["role"]?.stringValue else { return }
    let timestamp = Self.timestamp(of: message)
    switch role {
    case "user":
      let text = Self.cleanUserText(Self.visibleText(message["content"]))
      guard !text.isEmpty else {
        inFlightUserMessageID = nil
        return
      }
      if let inFlightID = inFlightUserMessageID,
        let index = recorded.firstIndex(where: { $0.id == inFlightID })
      {
        recorded[index].text = text
        inFlightUserMessageID = nil
        return
      }
      inFlightUserMessageID = nil
      if confirmPendingUserPrompt(text: text, timestamp: timestamp) != nil { return }
      if let timestamp,
        recorded.suffix(12).contains(where: {
          $0.role == .user && $0.timestamp == timestamp && $0.text == text
        })
      {
        return
      }
      let id = "user:\(timestamp ?? Int64(eventSequence)):\(nextID())"
      appendRecorded(BubbleChatMessage(id: id, role: .user, text: text, timestamp: timestamp))
    case "assistant":
      liveAssistant = []
      if let timestamp, recordedAssistantTimestamps.contains(timestamp) { return }
      if let timestamp { recordedAssistantTimestamps.insert(timestamp) }
      let baseID = "assistant:\(timestamp ?? Int64(eventSequence)):\(nextID())"
      for piece in Self.assistantMessages(baseID: baseID, message: message, timestamp: timestamp) {
        appendAssistantPiece(piece)
      }
    case "toolResult":
      let id = "tool-result:\(timestamp ?? Int64(eventSequence)):\(nextID())"
      applyToolResultMessage(id: id, message: message, timestamp: timestamp)
    case "system":
      let text = Self.visibleText(message["content"])
      guard !text.isEmpty else { return }
      if let last = recorded.last, last.role == .system, last.text == text { return }
      let id = "system:\(timestamp ?? Int64(eventSequence)):\(nextID())"
      appendRecorded(BubbleChatMessage(id: id, role: .system, text: text, timestamp: timestamp))
    default:
      break
    }
  }

  // MARK: - Tool Event Reduction

  private mutating func applyToolStart(_ data: JSONValue, eventSequence: UInt64) {
    let callID = data["toolCallId"]?.stringValue
    let name = data["toolName"]?.stringValue ?? "tool"
    let arguments = data["args"]
    let header = Self.toolHeader(name: name, arguments: arguments)
    let html = BubbleChatHTML.extractFromToolCall(name: name, arguments: arguments)
    let messageID = callID.map { "tool:\($0)" } ?? "tool:\(eventSequence):\(nextID())"

    if let callID {
      toolHeadersByCallID[callID] = header
      if let existingID = toolMessageIDsByCallID[callID],
        let index = recorded.firstIndex(where: { $0.id == existingID })
      {
        if recorded[index].text.isEmpty { recorded[index].text = header }
        if recorded[index].appHTML == nil { recorded[index].appHTML = html }
        return
      }
      toolMessageIDsByCallID[callID] = messageID
    }

    var message = BubbleChatMessage(id: messageID, role: .tool, text: header, appHTML: html, toolArguments: arguments)
    if let callID, let early = earlyToolResults.removeValue(forKey: callID) {
      Self.mergeToolOutcome(early, header: header, into: &message)
    }
    appendRecorded(message)
  }

  private mutating func applyToolUpdate(_ data: JSONValue) {
    guard let callID = data["toolCallId"]?.stringValue,
      let existingID = toolMessageIDsByCallID[callID],
      let index = recorded.firstIndex(where: { $0.id == existingID })
    else { return }
    let partial = data["partialResult"]
    let html = BubbleChatHTML.extractFromToolResult(partial)
    let output = Self.visibleText(partial?["content"], skipHTMLBlocks: true)
    let header = toolHeadersByCallID[callID] ?? data["toolName"]?.stringValue ?? "tool"

    if let html {
      recorded[index].appHTML = html
    }
    if !output.isEmpty {
      recorded[index].text = Self.formatToolText(
        header: header, output: output, isError: false, hasHTML: recorded[index].appHTML != nil)
    }
  }

  private mutating func applyToolEnd(_ data: JSONValue, eventSequence: UInt64) {
    let callID = data["toolCallId"]?.stringValue
    let name = data["toolName"]?.stringValue ?? "tool"
    let isError = data["isError"]?.boolValue == true
    let result = data["result"]
    let html = BubbleChatHTML.extractFromToolResult(result) ?? BubbleChatHTML.extractFromToolResult(data)
    let output = Self.visibleText(result?["content"], skipHTMLBlocks: true)
    let detailsTitle = result?["details"]?["title"]?.stringValue
    let fallbackHeader = Self.toolHeader(name: name, detailsTitle: detailsTitle)
    let outcome = ToolOutcome(output: output, isError: isError, appHTML: html, fallbackHeader: fallbackHeader,
      structuredContent: result?["structuredContent"])

    applyToolOutcome(
      outcome,
      callID: callID,
      fallbackID: callID.map { "tool:\($0)" } ?? "tool-end:\(eventSequence):\(nextID())",
      timestamp: nil)
  }

  private mutating func applyToolResultMessage(id: String, message: JSONValue, timestamp: Int64?) {
    let callID = message["toolCallId"]?.stringValue
    let name = message["toolName"]?.stringValue ?? "tool"
    let isError = message["isError"]?.boolValue == true
    let html = BubbleChatHTML.extractFromToolResult(message)
    let output = Self.visibleText(message["content"], skipHTMLBlocks: true)
    let detailsTitle = message["details"]?["title"]?.stringValue
    let fallbackHeader = Self.toolHeader(name: name, detailsTitle: detailsTitle)
    let outcome = ToolOutcome(output: output, isError: isError, appHTML: html, fallbackHeader: fallbackHeader,
      structuredContent: message["structuredContent"])

    applyToolOutcome(
      outcome,
      callID: callID,
      fallbackID: callID.map { "tool:\($0)" } ?? id,
      timestamp: timestamp)
  }

  private mutating func applyToolOutcome(
    _ outcome: ToolOutcome,
    callID: String?,
    fallbackID: String,
    timestamp: Int64?
  ) {
    if let callID,
      let existingID = toolMessageIDsByCallID[callID],
      let index = recorded.firstIndex(where: { $0.id == existingID })
    {
      let header = toolHeadersByCallID[callID] ?? outcome.fallbackHeader
      Self.mergeToolOutcome(outcome, header: header, into: &recorded[index])
      return
    }

    if let callID {
      earlyToolResults[callID] = outcome
    }

    // Standalone tool result (e.g. its toolCall was outside our bounded window): emit it when
    // it carries an interactive app/widget or visible output/error.
    guard outcome.appHTML != nil || !outcome.output.isEmpty || outcome.isError else { return }
    var message = BubbleChatMessage(
      id: fallbackID,
      role: .tool,
      text: outcome.fallbackHeader,
      appHTML: outcome.appHTML,
      timestamp: timestamp)
    Self.mergeToolOutcome(outcome, header: outcome.fallbackHeader, into: &message)
    if let callID {
      toolMessageIDsByCallID[callID] = fallbackID
      toolHeadersByCallID[callID] = outcome.fallbackHeader
      earlyToolResults.removeValue(forKey: callID)
    }
    appendRecorded(message)
  }

  // MARK: - Helpers

  private mutating func appendAssistantPiece(_ piece: AssistantPiece) {
    if let callID = piece.toolCallID {
      toolHeadersByCallID[callID] = piece.toolHeader ?? piece.message.text
      if let existingID = toolMessageIDsByCallID[callID],
        let index = recorded.firstIndex(where: { $0.id == existingID })
      {
        if recorded[index].appHTML == nil { recorded[index].appHTML = piece.message.appHTML }
        if recorded[index].text.isEmpty { recorded[index].text = piece.message.text }
        return
      }
      var message = piece.message
      toolMessageIDsByCallID[callID] = message.id
      if let early = earlyToolResults.removeValue(forKey: callID) {
        Self.mergeToolOutcome(early, header: piece.toolHeader ?? message.text, into: &message)
      }
      appendRecorded(message)
    } else {
      appendRecorded(piece.message)
    }
  }

  private mutating func confirmPendingUserPrompt(text: String, timestamp: Int64?) -> String? {
    guard let pendingIndex = pendingUserPrompts.firstIndex(where: { $0.text == text }) else {
      return nil
    }
    let pending = pendingUserPrompts.remove(at: pendingIndex)
    if let messageIndex = recorded.firstIndex(where: { $0.id == pending.id }) {
      let existing = recorded[messageIndex]
      if existing.timestamp == nil, let timestamp {
        recorded[messageIndex] = BubbleChatMessage(
          id: existing.id,
          role: existing.role,
          text: existing.text,
          appHTML: existing.appHTML,
          timestamp: timestamp)
      }
      return pending.id
    }
    return nil
  }

  private mutating func appendRecorded(_ message: BubbleChatMessage) {
    recorded.append(message)
    trimRecordedToBound()
  }

  private mutating func trimRecordedToBound() {
    guard recorded.count > maxMessages else { return }
    let droppedCount = recorded.count - maxMessages
    let droppedIDs = Set(recorded.prefix(droppedCount).map(\.id))
    recorded.removeFirst(droppedCount)
    pendingUserPrompts.removeAll { droppedIDs.contains($0.id) }
    for (callID, messageID) in toolMessageIDsByCallID where droppedIDs.contains(messageID) {
      toolMessageIDsByCallID.removeValue(forKey: callID)
      toolHeadersByCallID.removeValue(forKey: callID)
    }
    if let inFlight = inFlightUserMessageID, droppedIDs.contains(inFlight) {
      inFlightUserMessageID = nil
    }
  }

  private mutating func nextID() -> UInt64 {
    nextSequence += 1
    return nextSequence
  }

  // MARK: - Message Parsing

  private struct PendingPrompt: Equatable, Sendable {
    let id: String
    let text: String
  }

  private struct ToolOutcome: Equatable, Sendable {
    let output: String
    let isError: Bool
    let appHTML: String?
    let fallbackHeader: String
    let structuredContent: JSONValue?
  }

  private struct AssistantPiece {
    let message: BubbleChatMessage
    let toolCallID: String?
    let toolHeader: String?
  }

  private static func assistantMessages(
    baseID: String, message: JSONValue, timestamp: Int64?
  ) -> [AssistantPiece] {
    var pieces: [AssistantPiece] = []
    var words: [String] = []

    func flushWords() {
      let text = words.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
      words = []
      guard !text.isEmpty else { return }
      let index = pieces.count
      let id = index == 0 ? baseID : "\(baseID)#\(index)"
      pieces.append(
        AssistantPiece(
          message: BubbleChatMessage(id: id, role: .assistant, text: text, timestamp: timestamp),
          toolCallID: nil,
          toolHeader: nil))
    }

    let content = message["content"]
    if let text = content?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
      words.append(text)
    } else if let blocks = content?.arrayValue {
      for block in blocks {
        switch block["type"]?.stringValue {
        case "text":
          if let text = block["text"]?.stringValue { words.append(text) }
        case "image":
          words.append("[Image attachment]")
        case "toolCall":
          flushWords()
          if let toolPiece = toolPiece(from: block, baseID: baseID, index: pieces.count, timestamp: timestamp) {
            pieces.append(toolPiece)
          }
        default:
          // Thinking blocks and unknown block types are omitted from main chat bubbles.
          break
        }
      }
    }
    flushWords()

    for call in message["toolCalls"]?.arrayValue ?? [] {
      if let toolPiece = toolPiece(from: call, baseID: baseID, index: pieces.count, timestamp: timestamp) {
        pieces.append(toolPiece)
      }
    }

    if let warning = limitWarning(of: message) {
      let index = pieces.count
      let id = "\(baseID)#warning-\(index)"
      pieces.append(
        AssistantPiece(
          message: BubbleChatMessage(id: id, role: .system, text: warning, timestamp: timestamp),
          toolCallID: nil,
          toolHeader: nil))
    }
    return pieces
  }

  private static func toolPiece(
    from call: JSONValue, baseID: String, index: Int, timestamp: Int64?
  ) -> AssistantPiece? {
    guard let name = call["name"]?.stringValue else { return nil }
    let callID = call["id"]?.stringValue
    let arguments = call["arguments"]
    let header = toolHeader(name: name, arguments: arguments)
    let html = BubbleChatHTML.extractFromToolCall(name: name, arguments: arguments)
    let id = callID.map { "tool:\($0)" } ?? "\(baseID)#tool-\(index)"
    return AssistantPiece(
      message: BubbleChatMessage(
        id: id, role: .tool, text: header, appHTML: html, toolArguments: arguments, timestamp: timestamp),
      toolCallID: callID,
      toolHeader: header)
  }

  private static func mergeToolOutcome(
    _ outcome: ToolOutcome, header: String, into message: inout BubbleChatMessage
  ) {
    if let html = outcome.appHTML {
      message.appHTML = html
    }
    let hasHTML = message.appHTML != nil
    if hasHTML {
      var payload: [String: JSONValue] = ["isError": .bool(outcome.isError), "content": .array([])]
      if !outcome.output.isEmpty {
        payload["content"] = .array([.object(["type": .string("text"), "text": .string(outcome.output)])])
      }
      payload["structuredContent"] = outcome.structuredContent
      message.appResult = .object(payload)
    }
    message.text = formatToolText(
      header: header, output: outcome.output, isError: outcome.isError, hasHTML: hasHTML)
  }

  private static func formatToolText(
    header: String, output: String, isError: Bool, hasHTML: Bool
  ) -> String {
    let trimmed = output.trimmingCharacters(in: .whitespacesAndNewlines)
    if isError {
      if trimmed.isEmpty { return "\(header) (failed)" }
      return "\(header)\nError: \(truncateOutput(trimmed))"
    }
    if trimmed.isEmpty { return header }
    if hasHTML {
      return "\(header)\n\(truncateOutput(trimmed, limit: 400))"
    }
    return "\(header)\n\(truncateOutput(trimmed))"
  }

  private static func truncateOutput(_ text: String, limit: Int = maxToolOutputCharacters) -> String {
    guard text.count > limit else { return text }
    return String(text.prefix(limit)) + "…"
  }

  private static func toolHeader(name: String, arguments: JSONValue?) -> String {
    if name == "widget" || name == "webview" {
      if let title = arguments?["title"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
        !title.isEmpty
      {
        return "Widget: \(title)"
      }
      return "Widget"
    }
    if ["bash", "exec_command", "functions.exec_command", "shell_command"].contains(name),
      let command = (arguments?["command"] ?? arguments?["cmd"])?.stringValue?
        .trimmingCharacters(in: .whitespacesAndNewlines),
      !command.isEmpty
    {
      let firstLine = command.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? command
      return "\(name): \(truncateOutput(firstLine, limit: 120))"
    }
    if let subtitle = ["title", "path", "file_path", "pattern", "query"]
      .lazy
      .compactMap({ arguments?[$0]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) })
      .first(where: { !$0.isEmpty })
    {
      return "\(name): \(truncateOutput(subtitle, limit: 120))"
    }
    return name
  }

  private static func toolHeader(name: String, detailsTitle: String?) -> String {
    if name == "widget" || name == "webview" {
      if let title = detailsTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
        return "Widget: \(title)"
      }
      return "Widget"
    }
    return name
  }

  private static func visibleText(_ content: JSONValue?, skipHTMLBlocks: Bool = false) -> String {
    if let text = content?.stringValue {
      return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard let blocks = content?.arrayValue else { return "" }
    var parts: [String] = []
    for block in blocks {
      let type = block["type"]?.stringValue?.lowercased()
      if skipHTMLBlocks {
        if type == "html" || BubbleChatHTML.isHTMLMimeType(block["mimeType"]?.stringValue) {
          continue
        }
        if type == "resource", BubbleChatHTML.isHTMLMimeType(block["resource"]?["mimeType"]?.stringValue) {
          continue
        }
      }
      switch type {
      case "text":
        if let text = block["text"]?.stringValue, !text.isEmpty {
          parts.append(text)
        }
      case "image":
        parts.append("[Image attachment]")
      default:
        break
      }
    }
    return parts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Cleans pi-axo's inline attachment annotations (RFD0030) for display.
  private static func cleanUserText(_ text: String) -> String {
    guard text.contains("axo-asset:sha256:") else {
      return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    var lines: [String] = []
    for rawLine in text.split(separator: "\n", omittingEmptySubsequences: false) {
      let line = String(rawLine)
      if line.hasPrefix("[Attached image: ") && line.contains("axo-asset:sha256:") && line.hasSuffix("]") {
        continue
      }
      if line.hasPrefix("[Attached file: ") && line.contains("axo-asset:sha256:") && line.hasSuffix("]") {
        let body = line.dropFirst("[Attached file: ".count)
        if let paren = body.firstIndex(of: "(") {
          let fileName = body[..<paren].trimmingCharacters(in: .whitespaces)
          if !fileName.isEmpty {
            lines.append("📎 \(fileName)")
            continue
          }
        }
      }
      lines.append(line)
    }
    var collapsed: [String] = []
    for line in lines {
      if line.isEmpty && collapsed.last?.isEmpty == true { continue }
      collapsed.append(line)
    }
    return collapsed.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Only recognized provider limit failures become user-facing system notices; raw provider errors
  /// are never surfaced verbatim.
  private static func limitWarning(of message: JSONValue) -> String? {
    guard message["stopReason"]?.stringValue == "error",
      let raw = message["errorMessage"]?.stringValue
    else { return nil }
    let error = String(raw.prefix(4096)).lowercased()
    let contextPatterns = [
      "context_length_exceeded",
      "context_window_exceeded",
      "prompt is too long",
      "input is too long",
      "maximum context length",
      "context window is full",
      "context window exceeded",
      "exceeds the context window",
      "exceeds context window",
    ]
    if contextPatterns.contains(where: { error.contains($0) }) {
      return "Context limit reached. Compact the conversation or start a new session."
    }
    let quotaPatterns = [
      "insufficient_quota",
      "usage_limit_reached",
      "credit balance is too low",
      "insufficient credits",
      "out of credits",
      "exceeded your current quota",
      "spending limit reached",
    ]
    if quotaPatterns.contains(where: { error.contains($0) }) {
      return "Provider quota exhausted. Switch models or check your provider account."
    }
    return nil
  }

  private static func timestamp(of message: JSONValue) -> Int64? {
    message["timestamp"]?.numberValue.map { Int64($0) }
  }
}
