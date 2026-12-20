import Foundation
import Observation
import os

/// Unified voice capture & delivery state machine for Ask Axo.
///
/// Supports two gestures over the same native Apple Speech pipeline:
/// - **Hold to talk (`⌥`)**: captures while held and sends only on a clean release. Interruptions,
///   Escape, chords, or timeouts never send partial speech.
/// - **Open mic (double-tap `⌥` or window mic toggle)**: listens hands-free with live streaming
///   transcript, sending on tap `⌥`, explicit Send, or natural end-of-speech pause, and canceling
///   cleanly on Escape, sleep, or audio interruption.
@MainActor @Observable
final class AssistantDictation {
  enum ListeningMode: Equatable, Sendable {
    case holdToTalk
    case openMic
  }

  enum State: Equatable {
    case idle
    case preparing(ListeningMode)
    case listening(ListeningMode)
    case finalizing
    case sending
    case message(String)
    case review(String, reason: String)
  }

  let bridge: AssistantVoiceBridge
  private(set) var state = State.idle
  private(set) var liveTranscript = ""
  private(set) var audioLevel: Float = 0
  private(set) var attachingAudio = false

  var isOpenMicActive: Bool {
    state == .preparing(.openMic) || state == .listening(.openMic)
  }

  var isListening: Bool {
    if case .listening = state { return true }
    return false
  }

  var isHolding: Bool {
    state == .preparing(.holdToTalk) || state == .listening(.holdToTalk)
  }

  @ObservationIgnored private let engine: any AssistantSpeechEngine
  @ObservationIgnored private let holdConfiguration: AssistantSpeechConfiguration
  @ObservationIgnored private let openMicConfiguration: AssistantSpeechConfiguration
  @ObservationIgnored private let deliver: @MainActor (UUID, String, String) async -> AssistantVoiceBridge.Receipt
  @ObservationIgnored private let includeAudio: () -> Bool
  @ObservationIgnored private let deliveryTimeout: Duration
  @ObservationIgnored private let finalizationTimeout: Duration
  @ObservationIgnored private let sleep: @Sendable (Duration) async throws -> Void
  @ObservationIgnored private let teardownBox = AssistantDictationTeardownBox()
  @ObservationIgnored private var generation: UInt64 = 0

  convenience init() {
    let bridge = AssistantVoiceBridge()
    self.init(engine: AppleSpeechEngine(), bridge: bridge, deliver: bridge.deliver)
  }

  init(
    engine: any AssistantSpeechEngine,
    bridge: AssistantVoiceBridge,
    holdConfiguration: AssistantSpeechConfiguration = .holdToTalk,
    openMicConfiguration: AssistantSpeechConfiguration = .openMic,
    deliveryTimeout: Duration = .seconds(12),
    finalizationTimeout: Duration = .seconds(10),
    includeAudio: @escaping () -> Bool = { AxoPreferenceKey.includesVoiceRecording },
    sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
    deliver: @escaping @MainActor (UUID, String, String) async -> AssistantVoiceBridge.Receipt
  ) {
    self.engine = engine
    self.bridge = bridge
    self.holdConfiguration = holdConfiguration
    self.openMicConfiguration = openMicConfiguration
    self.deliveryTimeout = deliveryTimeout
    self.finalizationTimeout = finalizationTimeout
    self.includeAudio = includeAudio
    self.sleep = sleep
    self.deliver = deliver
  }

  deinit {
    teardownBox.teardownAll()
  }

  // MARK: - Hold-to-talk

  func beginHold() {
    guard canStartCapture else { return }
    startCapture(mode: .holdToTalk)
  }

  func endHold() {
    switch state {
    case .preparing(.holdToTalk):
      reset()
    case .listening(.holdToTalk):
      finalizeAndSend(
        mode: .holdToTalk,
        emptyState: .message(AssistantSpeechError.noSpeechDetected.userMessage)
      )
    default:
      return
    }
  }

  // MARK: - Open-mic

  func toggleOpenMic() {
    if isOpenMicActive {
      sendOpenMic()
    } else if canStartCapture {
      startCapture(mode: .openMic)
    }
  }

  func sendOpenMic() {
    switch state {
    case .preparing(.openMic):
      reset()
    case .listening(.openMic):
      finalizeAndSend(mode: .openMic, emptyState: .idle)
    default:
      return
    }
  }

  // MARK: - Cancel & Reset

  func cancelCapture() {
    switch state {
    case .preparing, .listening, .finalizing:
      reset()
    default:
      break
    }
  }

  func reset() {
    finish(.idle)
  }

  // MARK: - Capture lifecycle

  private var canStartCapture: Bool {
    switch state {
    case .idle, .message, .review: true
    case .preparing, .listening, .finalizing, .sending: false
    }
  }

  private func configuration(for mode: ListeningMode) -> AssistantSpeechConfiguration {
    switch mode {
    case .holdToTalk: holdConfiguration
    case .openMic: openMicConfiguration
    }
  }

  private func startCapture(mode: ListeningMode) {
    generation &+= 1
    let current = generation
    teardownBox.teardownAll()

    attachingAudio = includeAudio()
    liveTranscript = ""
    audioLevel = 0
    state = .preparing(mode)

    let config = configuration(for: mode)
    let onEvent: @Sendable (AssistantSpeechEvent) -> Void = { [weak self] event in
      if Thread.isMainThread {
        MainActor.assumeIsolated {
          self?.handleEvent(event, mode: mode, generation: current)
        }
      } else {
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            self?.handleEvent(event, mode: mode, generation: current)
          }
        }
      }
    }

    let task = Task<Void, Never> { @MainActor [weak self] in
      guard let self else { return }
      do {
        let session = try await self.engine.startSession(configuration: config, onEvent: onEvent)
        guard self.generation == current, self.state == .preparing(mode) else {
          session.cancel()
          return
        }
        self.teardownBox.clearStartTask()
        self.teardownBox.setSession(session)
        self.state = .listening(mode)
        self.armWallClockTimer(for: mode, duration: config.wallClockMaxDuration, generation: current)
      } catch is CancellationError {
        return
      } catch let speechError as AssistantSpeechError {
        guard self.generation == current else { return }
        self.finish(.message(speechError.userMessage))
      } catch {
        guard self.generation == current else { return }
        let detail = AssistantTranscriptSanitizer.sanitize(error.localizedDescription, maxCharacters: 200)
        self.finish(.message(AssistantSpeechError.transcriptionFailed(detail.isEmpty ? nil : detail).userMessage))
      }
    }
    teardownBox.setStartTask(task)
  }

  private func armWallClockTimer(for mode: ListeningMode, duration: Duration, generation current: UInt64) {
    let sleep = self.sleep
    let task = Task<Void, Never> { @MainActor [weak self] in
      do {
        try await sleep(duration)
      } catch {
        return
      }
      guard !Task.isCancelled, let self, self.generation == current, self.state == .listening(mode) else { return }
      switch mode {
      case .holdToTalk:
        // Hold-to-talk must never dispatch without an explicit clean key release.
        self.finish(.message(AssistantSpeechError.timedOut.userMessage))
      case .openMic:
        if !self.liveTranscript.isEmpty {
          self.finalizeAndSend(mode: .openMic, emptyState: .message(AssistantSpeechError.timedOut.userMessage))
        } else {
          self.finish(.message(AssistantSpeechError.timedOut.userMessage))
        }
      }
    }
    teardownBox.setSafetyTimerTask(task)
  }

  private func handleEvent(_ event: AssistantSpeechEvent, mode: ListeningMode, generation current: UInt64) {
    guard generation == current else { return }

    switch event {
    case .preparing:
      if state == .preparing(mode) {
        // Already showing preparing indicator.
      }
    case .partial(let text):
      guard state == .listening(mode) || state == .preparing(mode) else { return }
      let maxChars = configuration(for: mode).maxTranscriptCharacters
      let sanitized = AssistantTranscriptSanitizer.sanitize(text, maxCharacters: maxChars)
      if liveTranscript != sanitized {
        liveTranscript = sanitized
      }
    case .level(let level):
      guard state == .listening(mode) else { return }
      let clamped = level.isFinite ? min(1, max(0, level)) : 0
      audioLevel = clamped
    case .endOfSpeech:
      guard state == .listening(.openMic) else { return }
      finalizeAndSend(mode: .openMic, emptyState: .idle)
    case .reachedInitialSilence:
      guard state == .listening(.openMic) else { return }
      finish(.message("No speech heard. Open mic stopped."))
    case .reachedLimit:
      guard state == .listening(mode) else { return }
      switch mode {
      case .openMic:
        finalizeAndSend(mode: .openMic, emptyState: .message(AssistantSpeechError.noSpeechDetected.userMessage))
      case .holdToTalk:
        finish(.message("Reached the recording limit. Nothing was sent."))
      }
    case .audioInterrupted:
      guard state == .listening(mode) || state == .preparing(mode) else { return }
      finish(.message(AssistantSpeechError.audioInterrupted.userMessage))
    case .captureFailed:
      guard state == .listening(mode) || state == .preparing(mode) else { return }
      finish(.message(AssistantSpeechError.audioCaptureFailed.userMessage))
    }
  }

  private func finalizeAndSend(mode: ListeningMode, emptyState: State) {
    guard state == .listening(mode) else { return }
    let current = generation
    teardownBox.cancelSafetyTimerTask()
    guard let session = teardownBox.takeSession() else {
      finish(emptyState)
      return
    }

    audioLevel = 0
    state = .finalizing
    let maxChars = configuration(for: mode).maxTranscriptCharacters
    let shouldAttachAudio = attachingAudio && includeAudio()
    let fallbackPartial = liveTranscript

    let deadlineTask = Task<Void, Never> { @MainActor [weak self, finalizationTimeout, sleep] in
      do {
        try await sleep(finalizationTimeout)
      } catch {
        return
      }
      guard !Task.isCancelled, let self, self.generation == current, self.state == .finalizing else { return }
      session.cancel()
      self.finish(.message("Transcription took too long. Please try again."))
    }
    teardownBox.setDeadlineTask(deadlineTask)

    let work = Task<Void, Never> { @MainActor [weak self] in
      guard let self else { return }
      do {
        let result = try await session.finish()
        guard !Task.isCancelled, self.generation == current, self.state == .finalizing else { return }
        self.teardownBox.cancelDeadlineTask()

        let sanitized = AssistantTranscriptSanitizer.sanitize(result.transcript, maxCharacters: maxChars)
        let text = sanitized.isEmpty ? fallbackPartial : sanitized
        guard !text.isEmpty else {
          self.finish(emptyState)
          return
        }
        self.liveTranscript = text
        let samples = shouldAttachAudio ? result.samples : []
        self.send(text, samples: samples, generation: current)
      } catch is CancellationError {
        return
      } catch let speechError as AssistantSpeechError {
        guard self.generation == current else { return }
        self.finish(.message(speechError.userMessage))
      } catch {
        guard self.generation == current else { return }
        let detail = AssistantTranscriptSanitizer.sanitize(error.localizedDescription, maxCharacters: 200)
        self.finish(.message(AssistantSpeechError.transcriptionFailed(detail.isEmpty ? nil : detail).userMessage))
      }
    }
    teardownBox.setWorkTask(work)
  }

  private func send(_ text: String, samples: [Float], generation current: UInt64) {
    guard generation == current else { return }
    state = .sending
    let id = UUID()

    let deadlineTask = Task<Void, Never> { @MainActor [weak self, deliveryTimeout, sleep] in
      do {
        try await sleep(deliveryTimeout)
      } catch {
        return
      }
      guard !Task.isCancelled, let self, self.generation == current, self.state == .sending else { return }
      self.finish(.review(text, reason: "Check the assistant before resending."))
    }
    teardownBox.setDeadlineTask(deadlineTask)

    let deliver = self.deliver
    let includeAudio = self.includeAudio
    let work = Task<Void, Never> { @MainActor [weak self] in
      let wav = await AssistantRecording.wavBase64(samples)
      while !Task.isCancelled {
        let result = await deliver(id, text, includeAudio() ? wav : "")
        guard !Task.isCancelled, let self, self.generation == current else { return }
        switch result {
        case .waiting:
          try? await Task.sleep(for: .milliseconds(250))
          continue
        case .sent:
          self.finish(.idle)
        case .draft:
          self.finish(.message("Saved as a draft. Review it before sending."))
        case .busy:
          self.finish(.review(text, reason: "Axo is busy. Nothing was sent."))
        case .failed:
          self.finish(.review(text, reason: "Check the assistant before resending."))
        }
        return
      }
    }
    teardownBox.setWorkTask(work)
  }

  private func finish(_ next: State) {
    generation &+= 1
    teardownBox.teardownAll()
    attachingAudio = false
    audioLevel = 0
    liveTranscript = ""
    state = next
  }
}

/// Thread-safe ownership box so `nonisolated deinit` can tear down active tasks and audio hardware
/// without touching `@MainActor`-isolated properties.
private final class AssistantDictationTeardownBox: Sendable {
  private struct State: Sendable {
    var session: (any AssistantSpeechSession)?
    var startTask: Task<Void, Never>?
    var safetyTimerTask: Task<Void, Never>?
    var workTask: Task<Void, Never>?
    var deadlineTask: Task<Void, Never>?
  }

  private let lock = OSAllocatedUnfairLock(initialState: State())

  func setStartTask(_ task: Task<Void, Never>) {
    let old: Task<Void, Never>? = lock.withLock { s in
      let prev = s.startTask
      s.startTask = task
      return prev
    }
    old?.cancel()
  }

  func clearStartTask() {
    lock.withLock { $0.startTask = nil }
  }

  func setSession(_ session: any AssistantSpeechSession) {
    let old: (any AssistantSpeechSession)? = lock.withLock { s in
      let prev = s.session
      s.session = session
      return prev
    }
    old?.cancel()
  }

  func takeSession() -> (any AssistantSpeechSession)? {
    lock.withLock { s in
      let current = s.session
      s.session = nil
      return current
    }
  }

  func setSafetyTimerTask(_ task: Task<Void, Never>) {
    let old: Task<Void, Never>? = lock.withLock { s in
      let prev = s.safetyTimerTask
      s.safetyTimerTask = task
      return prev
    }
    old?.cancel()
  }

  func cancelSafetyTimerTask() {
    let old: Task<Void, Never>? = lock.withLock { s in
      let prev = s.safetyTimerTask
      s.safetyTimerTask = nil
      return prev
    }
    old?.cancel()
  }

  func setWorkTask(_ task: Task<Void, Never>) {
    let old: Task<Void, Never>? = lock.withLock { s in
      let prev = s.workTask
      s.workTask = task
      return prev
    }
    old?.cancel()
  }

  func setDeadlineTask(_ task: Task<Void, Never>) {
    let old: Task<Void, Never>? = lock.withLock { s in
      let prev = s.deadlineTask
      s.deadlineTask = task
      return prev
    }
    old?.cancel()
  }

  func cancelDeadlineTask() {
    let old: Task<Void, Never>? = lock.withLock { s in
      let prev = s.deadlineTask
      s.deadlineTask = nil
      return prev
    }
    old?.cancel()
  }

  func teardownAll() {
    let resources: State = lock.withLock { s in
      let copy = s
      s = State()
      return copy
    }
    resources.startTask?.cancel()
    resources.safetyTimerTask?.cancel()
    resources.workTask?.cancel()
    resources.deadlineTask?.cancel()
    resources.session?.cancel()
  }
}
