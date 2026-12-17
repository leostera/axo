import AxoCompanion
import Foundation
import Observation
import os

/// Voice input state machine for the macOS floating Bubble session launcher.
///
/// Captures bounded mono 16 kHz Float32 audio solely via `AVFoundation` (no Apple Speech, no
/// network) and hands the recorded samples to `BubbleTranscriber.shared.transcribe(_:)` on
/// explicit `stop()` or natural end of speech.
@MainActor
@Observable
final class BubbleVoice {
  private enum Phase {
    case idle
    case starting
    case listening
    case transcribing
  }

  /// Latest transcribed text from the most recent completed capture.
  private(set) var transcript = ""
  /// Whether the microphone is actively recording audio.
  private(set) var isListening = false
  /// Whether recorded audio is currently being transcribed on device.
  private(set) var isTranscribing = false
  /// Actionable user-facing error from the last capture or transcription attempt, if any.
  private(set) var errorMessage: String?
  private(set) var needsModel = false

  @ObservationIgnored private let recorder: any BubbleVoiceRecorder
  @ObservationIgnored private let transcribe: @Sendable ([Float]) async throws -> String
  @ObservationIgnored private let configuration: BubbleVoiceConfiguration
  @ObservationIgnored private let sleep: @Sendable (Duration) async throws -> Void
  @ObservationIgnored private let teardownBox = BubbleVoiceTeardownBox()
  @ObservationIgnored private var phase: Phase = .idle
  @ObservationIgnored private var generation: UInt64 = 0

  convenience init() {
    let configuration = BubbleVoiceConfiguration()
    self.init(
      recorder: AppleBubbleVoiceRecorder(configuration: configuration),
      transcribe: { samples in
        try await BubbleTranscriber.shared.transcribe(samples)
      },
      configuration: configuration
    )
  }

  init(
    recorder: any BubbleVoiceRecorder,
    transcribe: @escaping @Sendable ([Float]) async throws -> String,
    configuration: BubbleVoiceConfiguration = BubbleVoiceConfiguration(),
    sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  ) {
    self.recorder = recorder
    self.transcribe = transcribe
    self.configuration = configuration
    self.sleep = sleep
  }

  deinit {
    teardownBox.teardownAll()
  }

  /// Starts a fresh bounded microphone capture. Requests microphone permission only when called.
  func start() {
    guard phase == .idle else { return }

    needsModel = false
    generation &+= 1
    let current = generation
    setTranscript("")
    setError(nil)

    switch recorder.microphonePermissionStatus() {
    case .authorized:
      beginRecording(generation: current)
    case .denied, .restricted:
      fail(with: .microphoneDenied, generation: current)
    case .notDetermined:
      phase = .starting
      let task = Task<Void, Never> { @MainActor [weak self] in
        await self?.requestPermissionAndBegin(generation: current)
      }
      teardownBox.setStartTask(task)
    }
  }

  /// Stops active microphone capture and transcribes any captured audio on device.
  func stop(requireSpeech: Bool = false, keepAudio: (([Float]) -> Void)? = nil) {
    switch phase {
    case .idle, .transcribing:
      return
    case .starting:
      generation &+= 1
      teardownBox.teardownAll()
      phase = .idle
      setListening(false)
      setTranscribing(false)
      setError(nil)
    case .listening:
      finishRecordingAndTranscribe(generation: generation, treatEmptyAsNoSpeech: false,
                                   requireSpeech: requireSpeech, keepAudio: keepAudio)
    }
  }

  /// Stops capture or transcription immediately, discards recorded audio, and clears state.
  func cancel() {
    generation &+= 1
    teardownBox.teardownAll()
    phase = .idle
    setListening(false)
    setTranscribing(false)
    setTranscript("")
    setError(nil)
  }

  // MARK: - Recording lifecycle

  private func requestPermissionAndBegin(generation current: UInt64) async {
    let granted = await recorder.requestMicrophonePermission()
    guard generation == current, phase == .starting else { return }
    teardownBox.clearStartTask()

    guard granted else {
      fail(with: .microphoneDenied, generation: current)
      return
    }
    beginRecording(generation: current)
  }

  private func beginRecording(generation current: UInt64) {
    guard generation == current else { return }

    let onEvent: @Sendable (BubbleVoiceRecordingEvent) -> Void = { [weak self] event in
      if Thread.isMainThread {
        MainActor.assumeIsolated {
          self?.handleRecordingEvent(event, generation: current)
        }
      } else {
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            self?.handleRecordingEvent(event, generation: current)
          }
        }
      }
    }

    do {
      let session = try recorder.startRecording(onEvent: onEvent)
      guard generation == current else {
        session.teardown()
        return
      }
      teardownBox.setSession(session)
      phase = .listening
      setListening(true)
      setTranscribing(false)
      armWallClockSafetyTimer(generation: current)
    } catch let voiceError as BubbleVoiceError {
      fail(with: voiceError, generation: current)
    } catch {
      fail(with: .audioStartFailed, generation: current)
    }
  }

  private func armWallClockSafetyTimer(generation current: UInt64) {
    let deadline = configuration.wallClockMaxDuration
    let sleep = self.sleep
    let task = Task { @MainActor [weak self] in
      do {
        try await sleep(deadline)
      } catch {
        return
      }
      guard !Task.isCancelled else { return }
      self?.handleWallClockTimeout(generation: current)
    }
    teardownBox.setSafetyTimerTask(task)
  }

  private func handleWallClockTimeout(generation current: UInt64) {
    guard generation == current, phase == .listening else { return }
    teardownBox.cancelSafetyTimerTask()
    let capture = teardownBox.stopAndTakeCapture()
    setListening(false)

    guard !capture.samples.isEmpty else {
      fail(with: .timedOut, generation: current)
      return
    }
    if capture.hasDetectedSpeech {
      startTranscription(samples: capture.samples, generation: current)
    } else {
      fail(with: .timedOut, generation: current)
    }
  }

  private func handleRecordingEvent(_ event: BubbleVoiceRecordingEvent, generation current: UInt64) {
    guard generation == current, phase == .listening else { return }

    switch event {
    case .endOfSpeech, .reachedLimit:
      finishRecordingAndTranscribe(generation: current, treatEmptyAsNoSpeech: true)
    case .reachedInitialSilence:
      fail(with: .noSpeechDetected, generation: current)
    case .captureFailed:
      fail(with: .audioCaptureFailed, generation: current)
    case .audioInterrupted:
      teardownBox.cancelSafetyTimerTask()
      let capture = teardownBox.stopAndTakeCapture()
      setListening(false)
      if capture.hasDetectedSpeech, !capture.samples.isEmpty {
        startTranscription(samples: capture.samples, generation: current)
      } else {
        fail(with: .audioInterrupted, generation: current)
      }
    }
  }

  private func finishRecordingAndTranscribe(
    generation current: UInt64,
    treatEmptyAsNoSpeech: Bool,
    requireSpeech: Bool = false,
    keepAudio: (([Float]) -> Void)? = nil
  ) {
    guard generation == current, phase == .listening else { return }
    teardownBox.cancelSafetyTimerTask()
    let capture = teardownBox.stopAndTakeCapture()
    setListening(false)

    if requireSpeech && !capture.hasDetectedSpeech {
      fail(with: .noSpeechDetected, generation: current)
      return
    }
    guard !capture.samples.isEmpty else {
      if treatEmptyAsNoSpeech {
        fail(with: .noSpeechDetected, generation: current)
      } else {
        generation &+= 1
        phase = .idle
        setTranscribing(false)
        setError(nil)
      }
      return
    }

    keepAudio?(capture.samples)
    startTranscription(samples: capture.samples, generation: current)
  }

  // MARK: - Transcription

  private func startTranscription(samples: [Float], generation current: UInt64) {
    guard generation == current else { return }
    let maxSamples = configuration.maxSamples
    let boundedSamples = samples.count > maxSamples ? Array(samples.prefix(maxSamples)) : samples

    phase = .transcribing
    setListening(false)
    setTranscribing(true)
    setError(nil)

    let transcribe = self.transcribe
    let task = Task { @MainActor [weak self] in
      do {
        let rawText = try await transcribe(boundedSamples)
        guard let self, self.generation == current, self.phase == .transcribing else { return }
        self.completeTranscription(rawText: rawText)
      } catch is CancellationError {
        return
      } catch ParakeetError.modelNotReady {
        guard let self, self.generation == current, self.phase == .transcribing else { return }
        self.needsModel = true
        self.fail(with: .transcriptionFailed("Set up English dictation on this Mac."), generation: current)
      } catch let voiceError as BubbleVoiceError {
        guard let self, self.generation == current, self.phase == .transcribing else { return }
        self.fail(with: voiceError, generation: current)
      } catch {
        guard let self, self.generation == current, self.phase == .transcribing else { return }
        let detail = Self.sanitizedErrorDescription(for: error)
        self.fail(with: .transcriptionFailed(detail), generation: current)
      }
    }
    teardownBox.setTranscribeTask(task)
  }

  private func completeTranscription(rawText: String) {
    let cleaned = BubbleVoiceTranscriptSanitizer.sanitize(
      rawText,
      maxCharacters: configuration.maxTranscriptCharacters
    )
    generation &+= 1
    teardownBox.clearTranscribeTask()
    phase = .idle
    setListening(false)
    setTranscribing(false)

    guard !cleaned.isEmpty else {
      setError(BubbleVoiceError.noSpeechDetected.userMessage)
      return
    }
    setTranscript(cleaned)
    setError(nil)
  }

  // MARK: - Failure & state helpers

  private func fail(with error: BubbleVoiceError, generation current: UInt64) {
    guard generation == current else { return }
    generation &+= 1
    teardownBox.teardownAll()
    phase = .idle
    setListening(false)
    setTranscribing(false)
    setError(error.userMessage)
  }

  private func setTranscript(_ value: String) {
    if transcript != value { transcript = value }
  }

  private func setListening(_ value: Bool) {
    if isListening != value { isListening = value }
  }

  private func setTranscribing(_ value: Bool) {
    if isTranscribing != value { isTranscribing = value }
  }

  private func setError(_ value: String?) {
    if errorMessage != value { errorMessage = value }
  }

  private static func sanitizedErrorDescription(for error: Error) -> String? {
    let text = BubbleVoiceTranscriptSanitizer.sanitize(error.localizedDescription, maxCharacters: 200)
    return text.isEmpty ? nil : text
  }
}

/// Thread-safe ownership box so `nonisolated deinit` can tear down active tasks and audio hardware
/// without touching `@MainActor`-isolated properties.
private final class BubbleVoiceTeardownBox: Sendable {
  private struct State: Sendable {
    var session: (any BubbleVoiceRecordingSession)?
    var startTask: Task<Void, Never>?
    var safetyTimerTask: Task<Void, Never>?
    var transcribeTask: Task<Void, Never>?
  }

  private let lock = OSAllocatedUnfairLock(initialState: State())

  func setStartTask(_ task: Task<Void, Never>) {
    let previous: Task<Void, Never>? = lock.withLock { state in
      let old = state.startTask
      state.startTask = task
      return old
    }
    previous?.cancel()
  }

  func clearStartTask() {
    lock.withLock { $0.startTask = nil }
  }

  func setSession(_ session: any BubbleVoiceRecordingSession) {
    let previous: (any BubbleVoiceRecordingSession)? = lock.withLock { state in
      let old = state.session
      state.session = session
      return old
    }
    previous?.teardown()
  }

  func setSafetyTimerTask(_ task: Task<Void, Never>) {
    let previous: Task<Void, Never>? = lock.withLock { state in
      let old = state.safetyTimerTask
      state.safetyTimerTask = task
      return old
    }
    previous?.cancel()
  }

  func cancelSafetyTimerTask() {
    let task: Task<Void, Never>? = lock.withLock { state in
      let old = state.safetyTimerTask
      state.safetyTimerTask = nil
      return old
    }
    task?.cancel()
  }

  func setTranscribeTask(_ task: Task<Void, Never>) {
    let previous: Task<Void, Never>? = lock.withLock { state in
      let old = state.transcribeTask
      state.transcribeTask = task
      return old
    }
    previous?.cancel()
  }

  func clearTranscribeTask() {
    lock.withLock { $0.transcribeTask = nil }
  }

  func stopAndTakeCapture() -> BubbleVoiceRecordingCapture {
    let session: (any BubbleVoiceRecordingSession)? = lock.withLock { state in
      let active = state.session
      state.session = nil
      return active
    }
    return session?.stopAndTakeCapture()
      ?? BubbleVoiceRecordingCapture(samples: [], hasDetectedSpeech: false)
  }

  func teardownAll() {
    let resources: State = lock.withLock { state in
      let snapshot = state
      state = State()
      return snapshot
    }
    resources.startTask?.cancel()
    resources.safetyTimerTask?.cancel()
    resources.transcribeTask?.cancel()
    resources.session?.teardown()
  }
}
