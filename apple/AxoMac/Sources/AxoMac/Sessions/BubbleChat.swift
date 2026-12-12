import AxoClient
import AxoProtocol
import Foundation
import Observation

/// A per-Session event stream yielding batches of `SessionStreamEvent` in order, or `nil` when
/// the stream ended.
protocol BubbleChatEventStream: AnyObject, Sendable {
  func next() async -> [SessionStreamEvent]?
  func close() async
}

extension AxodSessionEventStream: BubbleChatEventStream {}

/// The daemon capabilities `BubbleChat` uses for per-Session event streaming and typed prompting.
/// Production passes `AxodConnection` (as `any AxodClient`), which conforms below; tests inject
/// fakes conforming to both `AxodClient` and `BubbleChatDaemonClient`.
@MainActor
protocol BubbleChatDaemonClient: AnyObject {
  func openSessionEventStream(for sessionID: SessionID) async throws -> any BubbleChatEventStream
  func promptSession(
    _ sessionID: SessionID, text: String, delivery: PromptDelivery
  ) async throws -> SessionPromptResult
}

extension AxodConnection: BubbleChatDaemonClient {
  func openSessionEventStream(for sessionID: SessionID) async throws -> any BubbleChatEventStream {
    try await openSessionEventStream(to: sessionID)
  }
}

/// Local Mac Session transcript and prompt model for a native chat window.
///
/// Opens a dedicated per-Session `axo.session.events.stream` subscription (zero polling), loads
/// bounded conversation history from `TerminalSession.piSessionFile` off the main actor, applies
/// live `pi.event` updates (including inline widget HTML / `text/html;profile=mcp-app` payloads),
/// sends typed prompts via `axo.session.prompt`, and tears down cleanly when the Session closes or
/// `stop()` is called.
@MainActor
@Observable
final class BubbleChat {
  /// Maximum prompt byte length accepted by axod (`MAX_PROMPT_BYTES` in `axo-protocol`).
  static let maxPromptBytes = 16_000

  private(set) var messages: [BubbleChatMessage] = []
  private(set) var isSending = false
  private(set) var errorMessage: String?

  @ObservationIgnored private var session: TerminalSession
  @ObservationIgnored private let client: any AxodClient
  @ObservationIgnored private let transport: (any BubbleChatDaemonClient)?
  @ObservationIgnored private var transcript: BubbleChatTranscript
  @ObservationIgnored private let maxTranscriptBytes: Int
  @ObservationIgnored private let minimumBackoff: Duration
  @ObservationIgnored private let maximumBackoff: Duration
  @ObservationIgnored private var isRunning = false
  @ObservationIgnored private var isSessionClosed = false
  @ObservationIgnored private var lifecycleGeneration: UInt64 = 0
  @ObservationIgnored private var loadGeneration: UInt64 = 0
  @ObservationIgnored private let cancellation = CancellationBox()

  convenience init(session: TerminalSession, client: any AxodClient) {
    self.init(
      session: session,
      client: client,
      maxMessages: BubbleChatTranscript.defaultMaxMessages,
      maxTranscriptBytes: BubbleChatTranscript.defaultMaxTranscriptBytes,
      minimumBackoff: .milliseconds(250),
      maximumBackoff: .seconds(5))
  }

  init(
    session: TerminalSession,
    client: any AxodClient,
    maxMessages: Int,
    maxTranscriptBytes: Int = BubbleChatTranscript.defaultMaxTranscriptBytes,
    minimumBackoff: Duration = .milliseconds(250),
    maximumBackoff: Duration = .seconds(5)
  ) {
    self.session = session
    self.client = client
    self.transport = client as? any BubbleChatDaemonClient
    self.transcript = BubbleChatTranscript(maxMessages: maxMessages)
    self.maxTranscriptBytes = max(1, maxTranscriptBytes)
    self.minimumBackoff = minimumBackoff
    self.maximumBackoff = maximumBackoff
  }

  deinit {
    cancellation.cancelAll()
  }

  /// Starts event-driven synchronization for this Session. Safe to call repeatedly.
  func start() {
    guard !isRunning else { return }
    guard !isSessionClosed else {
      assign(\.errorMessage, "This session is no longer open.")
      return
    }
    guard let transport else {
      assign(\.errorMessage, "Session streaming is unavailable on this daemon connection.")
      return
    }
    isRunning = true
    lifecycleGeneration &+= 1
    let generation = lifecycleGeneration
    assign(\.errorMessage, nil)

    let task = Task { [weak self] in
      guard let self else { return }
      await self.runStreamLoop(transport: transport, generation: generation)
    }
    cancellation.setStreamTask(task)
  }

  /// Stops event streaming and cancels any in-flight transcript reload.
  func stop() {
    guard isRunning || cancellation.hasActiveWork else { return }
    isRunning = false
    lifecycleGeneration &+= 1
    loadGeneration &+= 1
    cancellation.cancelAll()
  }

  /// Applies catalog updates for this Session (e.g. a newly bound `piSessionFile`, status change,
  /// or newer `lastMessageAt`). Updates for other Sessions are ignored.
  func update(session updated: TerminalSession) {
    guard updated.id == session.id, !isSessionClosed else { return }
    let previous = session
    session = updated

    if let status = updated.status, status != .working {
      transcript.settleLiveAssistant()
      publishMessages()
    }

    let fileChanged = updated.piSessionFile != previous.piSessionFile
    let newerMessageAt = (updated.lastMessageAt ?? 0) > (previous.lastMessageAt ?? 0)
    if isRunning, updated.piSessionFile != nil, fileChanged || newerMessageAt {
      scheduleTranscriptReload(path: updated.piSessionFile)
    }
  }

  /// Sends a typed prompt to this Session via `axo.session.prompt`.
  func send(_ text: String) async -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    guard text.utf8.count <= Self.maxPromptBytes else {
      assign(\.errorMessage, "Prompt exceeds the \(Self.maxPromptBytes) byte limit.")
      return false
    }
    guard !isSessionClosed else {
      assign(\.errorMessage, "This session is no longer open.")
      return false
    }
    guard !isSending else { return false }
    guard let transport else {
      assign(\.errorMessage, "Prompting is unavailable on this daemon connection.")
      return false
    }

    let targetSessionID = session.id
    assign(\.isSending, true)
    assign(\.errorMessage, nil)
    defer { assign(\.isSending, false) }

    do {
      let result = try await transport.promptSession(
        targetSessionID, text: text, delivery: .followUp)
      guard !isSessionClosed, session.id == targetSessionID else { return false }
      guard result.accepted else {
        assign(\.errorMessage, "Axod did not accept the prompt.")
        return false
      }
      transcript.recordOptimisticUserPrompt(text)
      publishMessages()
      return true
    } catch {
      guard !isSessionClosed, session.id == targetSessionID else { return false }
      assign(\.errorMessage, error.localizedDescription)
      return false
    }
  }

  // MARK: - Event Stream Loop

  private func runStreamLoop(transport: any BubbleChatDaemonClient, generation: UInt64) async {
    var backoff = minimumBackoff
    let targetSessionID = session.id

    while !Task.isCancelled, isRunning, !isSessionClosed, lifecycleGeneration == generation {
      var openedStream: (any BubbleChatEventStream)?
      do {
        // Subscribe BEFORE loading the transcript file so no event between read and subscribe is missed.
        let stream = try await transport.openSessionEventStream(for: targetSessionID)
        guard !Task.isCancelled, isRunning, !isSessionClosed, lifecycleGeneration == generation else {
          await stream.close()
          break
        }
        openedStream = stream
        cancellation.setActiveStream(stream)
        assign(\.errorMessage, nil)
        backoff = minimumBackoff

        // Load initial durable history off-main-actor before draining buffered stream events so
        // no event between file read and stream attach is lost or overwritten by a late read.
        if let path = session.piSessionFile, !path.isEmpty {
          await loadTranscriptSynchronously(path: path, lifecycleGeneration: generation)
          guard !Task.isCancelled, isRunning, !isSessionClosed, lifecycleGeneration == generation
          else { break }
        }

        streaming: while !Task.isCancelled, isRunning, !isSessionClosed,
          lifecycleGeneration == generation
        {
          let batch = await withTaskCancellationHandler {
            await stream.next()
          } onCancel: {
            Task { await stream.close() }
          }
          guard !Task.isCancelled, isRunning, !isSessionClosed, lifecycleGeneration == generation
          else { break streaming }
          guard let batch else {
            throw SessionCommandError("Axod ended the session event stream.")
          }
          for event in batch {
            switch handle(event) {
            case .continue:
              continue
            case .resubscribe:
              break streaming
            case .teardown:
              await stream.close()
              cancellation.clearActiveStream(stream)
              return
            }
          }
        }
      } catch {
        guard !Task.isCancelled, isRunning, !isSessionClosed, lifecycleGeneration == generation else {
          break
        }
        if Self.isMissingSessionError(error) {
          teardownSession(message: "This session is no longer open.")
          break
        }
        assign(\.errorMessage, error.localizedDescription)
        try? await Task.sleep(for: backoff)
        backoff = min(backoff * 2, maximumBackoff)
      }

      if let openedStream {
        await openedStream.close()
        cancellation.clearActiveStream(openedStream)
      }
    }
  }

  private enum StreamAction {
    case `continue`
    case resubscribe
    case teardown
  }

  private func handle(_ event: SessionStreamEvent) -> StreamAction {
    switch event {
    case .sessionSnapshot(let updated):
      guard updated.id == session.id else { return .continue }
      update(session: updated)
      return .continue
    case .sessionRemoved(let removedID):
      guard removedID == session.id else { return .continue }
      teardownSession(message: "This session was closed.")
      return .teardown
    case .piEvent(let piEvent):
      guard piEvent.sessionID == session.id else { return .continue }
      let truncated = transcript.apply(piEvent)
      publishMessages()
      if truncated, let path = session.piSessionFile {
        scheduleTranscriptReload(path: path)
      }
      return .continue
    case .subscriptionLagged:
      return .resubscribe
    case .shellActivity, .terminalOutput, .ignored:
      return .continue
    }
  }

  private func teardownSession(message: String) {
    isSessionClosed = true
    isRunning = false
    lifecycleGeneration &+= 1
    loadGeneration &+= 1
    transcript.settleLiveAssistant()
    publishMessages()
    assign(\.errorMessage, message)
    cancellation.cancelAll()
  }

  // MARK: - Off-Main-Actor Transcript Reload

  private func loadTranscriptSynchronously(path: String, lifecycleGeneration: UInt64) async {
    loadGeneration &+= 1
    let currentLoad = loadGeneration
    let maxBytes = maxTranscriptBytes
    let maxMessages = transcript.maxMessages
    let loaded = await Task.detached(priority: .userInitiated) {
      BubbleChatTranscript.load(
        fromFileAt: path, maxBytes: maxBytes, maxMessages: maxMessages)
    }.value
    guard !Task.isCancelled else { return }
    applyLoadedTranscript(
      loaded, loadGeneration: currentLoad, lifecycleGeneration: lifecycleGeneration)
  }

  private func scheduleTranscriptReload(path: String?) {
    guard let path, !path.isEmpty else { return }
    loadGeneration &+= 1
    let currentLoad = loadGeneration
    let currentLifecycle = lifecycleGeneration
    let maxBytes = maxTranscriptBytes
    let maxMessages = transcript.maxMessages

    let task = Task { [weak self] in
      let loaded = await Task.detached(priority: .userInitiated) {
        BubbleChatTranscript.load(
          fromFileAt: path, maxBytes: maxBytes, maxMessages: maxMessages)
      }.value
      guard !Task.isCancelled, let self else { return }
      self.applyLoadedTranscript(
        loaded, loadGeneration: currentLoad, lifecycleGeneration: currentLifecycle)
    }
    cancellation.setReloadTask(task)
  }

  private func applyLoadedTranscript(
    _ loaded: BubbleChatTranscript?,
    loadGeneration: UInt64,
    lifecycleGeneration: UInt64
  ) {
    guard !isSessionClosed,
      self.loadGeneration == loadGeneration,
      self.lifecycleGeneration == lifecycleGeneration,
      let loaded
    else { return }
    transcript.applyFileSnapshot(loaded)
    publishMessages()
  }

  // MARK: - Observation & Error Helpers

  private func publishMessages() {
    assign(\.messages, transcript.messages)
  }

  private func assign<Value: Equatable>(
    _ keyPath: ReferenceWritableKeyPath<BubbleChat, Value>, _ value: Value
  ) {
    if self[keyPath: keyPath] != value {
      self[keyPath: keyPath] = value
    }
  }

  private static func isMissingSessionError(_ error: Error) -> Bool {
    guard case AxoClientError.serverRejected(let code, let message) = error else { return false }
    let lowered = message.lowercased()
    return (code == -32602 || code == -32004)
      && (lowered.contains("session record is missing") || lowered.contains("session is not open"))
  }
}

/// Thread-safe teardown handle so `BubbleChat.deinit` can cancel tasks and close the active
/// stream immediately without crossing `@MainActor` isolation.
///
/// Invariant: every stored property is read and mutated exclusively while holding `lock`.
private final class CancellationBox: @unchecked Sendable {
  private let lock = NSLock()
  private var streamTask: Task<Void, Never>?
  private var reloadTask: Task<Void, Never>?
  private var activeStream: (any BubbleChatEventStream)?

  var hasActiveWork: Bool {
    lock.lock()
    defer { lock.unlock() }
    return streamTask != nil || reloadTask != nil || activeStream != nil
  }

  func setStreamTask(_ task: Task<Void, Never>) {
    let previous: Task<Void, Never>?
    lock.lock()
    previous = streamTask
    streamTask = task
    lock.unlock()
    previous?.cancel()
  }

  func setReloadTask(_ task: Task<Void, Never>) {
    let previous: Task<Void, Never>?
    lock.lock()
    previous = reloadTask
    reloadTask = task
    lock.unlock()
    previous?.cancel()
  }

  func setActiveStream(_ stream: any BubbleChatEventStream) {
    let previous: (any BubbleChatEventStream)?
    lock.lock()
    previous = activeStream
    activeStream = stream
    lock.unlock()
    if let previous, previous !== stream {
      Task { await previous.close() }
    }
  }

  func clearActiveStream(_ stream: any BubbleChatEventStream) {
    lock.lock()
    if activeStream === stream {
      activeStream = nil
    }
    lock.unlock()
  }

  func cancelAll() {
    let streamToCancel: Task<Void, Never>?
    let reloadToCancel: Task<Void, Never>?
    let streamToClose: (any BubbleChatEventStream)?
    lock.lock()
    streamToCancel = streamTask
    reloadToCancel = reloadTask
    streamToClose = activeStream
    streamTask = nil
    reloadTask = nil
    activeStream = nil
    lock.unlock()

    streamToCancel?.cancel()
    reloadToCancel?.cancel()
    if let streamToClose {
      Task { await streamToClose.close() }
    }
  }
}
