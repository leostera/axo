import AVFoundation
import Foundation
import Speech
import os

/// Authorization state for microphone or legacy speech recognition permissions.
enum AssistantVoicePermissionStatus: Equatable, Sendable {
  case notDetermined
  case authorized
  case denied
  case restricted
}

/// Actionable user-facing errors surfaced during Ask Axo voice capture and transcription.
enum AssistantSpeechError: Error, Equatable, Sendable {
  case microphoneDenied
  case speechRecognitionDenied
  case speechUnavailable
  case noAudioInput
  case audioConversionFailed
  case audioStartFailed
  case audioCaptureFailed
  case audioInterrupted
  case noSpeechDetected
  case timedOut
  case transcriptionFailed(String?)

  var userMessage: String {
    switch self {
    case .microphoneDenied:
      "Microphone access is off. Enable Axo in System Settings > Privacy & Security > Microphone."
    case .speechRecognitionDenied:
      "Speech recognition is off. Enable Axo in System Settings > Privacy & Security > Speech Recognition."
    case .speechUnavailable:
      "Apple Speech isn’t available right now. Check your system language or try again."
    case .noAudioInput:
      "No microphone input is available."
    case .audioConversionFailed:
      "Could not prepare microphone audio for Apple Speech."
    case .audioStartFailed:
      "Could not start microphone capture. Check your audio input and try again."
    case .audioCaptureFailed:
      "Microphone capture stopped unexpectedly. Try again."
    case .audioInterrupted:
      "Microphone input changed. Try again."
    case .noSpeechDetected:
      "Nothing was heard. Try speaking closer to your microphone."
    case .timedOut:
      "Listening timed out. Try again."
    case .transcriptionFailed(let detail):
      if let detail, !detail.isEmpty {
        detail
      } else {
        "Could not transcribe speech. Try again."
      }
    }
  }
}

/// Real-time events emitted by an active `AssistantSpeechSession`.
enum AssistantSpeechEvent: Equatable, Sendable {
  case preparing
  case partial(String)
  case level(Float)
  case endOfSpeech
  case reachedInitialSilence
  case reachedLimit
  case audioInterrupted
  case captureFailed
}

/// Finalized output of one Ask Axo voice capture.
struct AssistantSpeechResult: Equatable, Sendable {
  let transcript: String
  let samples: [Float]
  let hasDetectedSpeech: Bool
}

/// One live microphone + Apple Speech session.
///
/// Implementations must be safe to cancel from any thread (including `deinit`) and idempotent when
/// `finish()` or `cancel()` is invoked more than once.
protocol AssistantSpeechSession: AnyObject, Sendable {
  func finish() async throws -> AssistantSpeechResult
  func cancel()
}

/// Platform boundary for native Apple Speech live transcription (injectable for unit tests).
@MainActor
protocol AssistantSpeechEngine: AnyObject {
  func startSession(
    configuration: AssistantSpeechConfiguration,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) async throws -> any AssistantSpeechSession
}

/// Production macOS native Apple Speech engine.
///
/// - On **macOS 26+**: uses `SpeechAnalyzer` + `SpeechTranscriber` with `.lingering` model
///   retention for zero cold-load penalty and live streaming volatile + finalized results.
/// - On **macOS 14–15** (or if `SpeechTranscriber` is unavailable for the active locale):
///   falls back to on-device `SFSpeechRecognizer`.
@MainActor
final class AppleSpeechEngine: AssistantSpeechEngine {
  private let locale: Locale

  init(locale: Locale = .current) {
    self.locale = locale
  }

  func startSession(
    configuration: AssistantSpeechConfiguration,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) async throws -> any AssistantSpeechSession {
    guard await ensureMicrophonePermission() else {
      throw AssistantSpeechError.microphoneDenied
    }
    try Task.checkCancellation()

    if #available(macOS 26, *), SpeechTranscriber.isAvailable {
      do {
        return try await SpeechAnalyzerSession.start(
          locale: locale,
          configuration: configuration,
          onEvent: onEvent
        )
      } catch SpeechAnalyzerFallback.useLegacyRecognizer {
        try Task.checkCancellation()
      }
    }

    return try await LegacySpeechRecognizerSession.start(
      locale: locale,
      configuration: configuration,
      onEvent: onEvent
    )
  }

  private func ensureMicrophonePermission() async -> Bool {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      return true
    case .notDetermined:
      return await AVCaptureDevice.requestAccess(for: .audio)
    case .denied, .restricted:
      return false
    @unknown default:
      return false
    }
  }
}

private enum SpeechAnalyzerFallback: Error {
  case useLegacyRecognizer
}

// MARK: - Shared PCM Tap Buffer & Engine Teardown

private struct PCMCapture: Sendable {
  let samples: [Float]
  let hasDetectedSpeech: Bool
}

/// Lock-protected 16 kHz mono Float32 accumulator shared between the audio tap and session teardown.
private final class AssistantTapBuffer: Sendable {
  private enum CaptureState: Sendable {
    case recording
    case stopped
    case failed
  }

  private struct State: Sendable {
    var pcm: AssistantPCMBuffer
    var capture: CaptureState = .recording
    var lastEmittedLevel: Float = -1
    var lastLevelTime: ContinuousClock.Instant?
    var canRecord: Bool { capture == .recording && !pcm.isAtLimit }
  }

  private let storage: OSAllocatedUnfairLock<State>

  init(configuration: AssistantSpeechConfiguration) {
    storage = OSAllocatedUnfairLock(
      initialState: State(pcm: AssistantPCMBuffer(configuration: configuration))
    )
  }

  var canRecord: Bool {
    storage.withLock { $0.canRecord }
  }

  func append(_ buffer: AVAudioPCMBuffer) -> (level: Float?, trigger: AssistantSpeechEvent?) {
    guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else {
      return (nil, nil)
    }
    let samples = UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))
    let now = ContinuousClock.now
    return storage.withLockUnchecked { state in
      guard state.canRecord else { return (nil, nil) }
      let outcome = state.pcm.append(samples)

      var emitLevel: Float?
      let elapsedOK = state.lastLevelTime.map { now - $0 >= .milliseconds(45) } ?? true
      if elapsedOK || abs(outcome.level - state.lastEmittedLevel) >= 0.05 {
        state.lastEmittedLevel = outcome.level
        state.lastLevelTime = now
        emitLevel = outcome.level
      }

      guard let trigger = outcome.trigger else {
        return (emitLevel, nil)
      }
      state.capture = .stopped
      switch trigger {
      case .endOfSpeech: return (emitLevel, .endOfSpeech)
      case .reachedInitialSilence: return (emitLevel, .reachedInitialSilence)
      case .reachedLimit: return (emitLevel, .reachedLimit)
      }
    }
  }

  func markInterruptedIfActive() -> Bool {
    storage.withLock { state in
      guard state.capture == .recording else { return false }
      state.capture = .stopped
      return true
    }
  }

  func markFailedIfActive() -> Bool {
    storage.withLock { state in
      guard state.capture == .recording else { return false }
      state.capture = .failed
      return true
    }
  }

  func stopAndTakeCapture() -> PCMCapture {
    storage.withLock { state in
      if state.capture == .recording {
        state.capture = .stopped
      }
      let hasSpeech = state.pcm.hasDetectedSpeech
      let samples = state.pcm.takeSamples()
      return PCMCapture(samples: samples, hasDetectedSpeech: hasSpeech)
    }
  }

  func stopAndDiscard() {
    storage.withLock { state in
      if state.capture == .recording {
        state.capture = .stopped
      }
      state.pcm.clear()
    }
  }
}

/// Thread-safe idempotent owner of one `AVAudioEngine` input tap and its configuration observer.
private final class AudioEngineHandle: @unchecked Sendable {
  private struct Lifecycle {
    var engine: AVAudioEngine?
    var tapInstalled = false
    var observer: NSObjectProtocol?
    var stopped = false
  }

  private let lifecycle: OSAllocatedUnfairLock<Lifecycle>

  init(engine: AVAudioEngine) {
    lifecycle = OSAllocatedUnfairLock(initialState: Lifecycle(engine: engine))
  }

  func markTapInstalled() {
    lifecycle.withLock { state in
      guard !state.stopped else { return }
      state.tapInstalled = true
    }
  }

  func setConfigurationObserver(_ observer: NSObjectProtocol) {
    let removeImmediately: NSObjectProtocol? = lifecycle.withLock { state in
      guard !state.stopped else { return observer }
      state.observer = observer
      return nil
    }
    if let removeImmediately {
      NotificationCenter.default.removeObserver(removeImmediately)
    }
  }

  func stop() {
    let resources: (engine: AVAudioEngine?, tapInstalled: Bool, observer: NSObjectProtocol?) =
      lifecycle.withLock { state in
        guard !state.stopped else { return (nil, false, nil) }
        state.stopped = true
        let engine = state.engine
        let tapInstalled = state.tapInstalled
        let observer = state.observer
        state.engine = nil
        state.tapInstalled = false
        state.observer = nil
        return (engine, tapInstalled, observer)
      }

    if let observer = resources.observer {
      NotificationCenter.default.removeObserver(observer)
    }
    if let engine = resources.engine {
      if resources.tapInstalled {
        engine.inputNode.removeTap(onBus: 0)
      }
      engine.stop()
      engine.reset()
    }
  }
}

/// Converts incoming microphone audio into 16 kHz mono Float32 for RMS level, endpointing, and optional WAV.
private func appendPCMToTapBuffer(
  source: AVAudioPCMBuffer,
  converter: AVAudioConverter,
  scratch: AVAudioPCMBuffer,
  tapBuffer: AssistantTapBuffer,
  onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
) {
  nonisolated(unsafe) var supplied = false
  var conversionError: NSError?

  repeat {
    scratch.frameLength = 0
    let status = converter.convert(to: scratch, error: &conversionError) { _, inputStatus in
      guard !supplied else {
        inputStatus.pointee = .noDataNow
        return nil
      }
      supplied = true
      inputStatus.pointee = .haveData
      return source
    }

    if status == .error || conversionError != nil {
      if tapBuffer.markFailedIfActive() {
        onEvent(.captureFailed)
      }
      return
    }

    if scratch.frameLength > 0 {
      let (level, trigger) = tapBuffer.append(scratch)
      if let level {
        onEvent(.level(level))
      }
      if let trigger {
        onEvent(trigger)
        return
      }
    }

    if status != .haveData || scratch.frameLength == 0 {
      break
    }
  } while tapBuffer.canRecord
}

// MARK: - macOS 26+ Native SpeechAnalyzer + SpeechTranscriber

@available(macOS 26, *)
private final class SpeechAnalyzerSession: AssistantSpeechSession, @unchecked Sendable {
  private struct State {
    var assembler: AssistantTranscriptAssembler
    var lastEmitted = ""
    var finished = false
    var continuation: AsyncStream<AnalyzerInput>.Continuation?
    var resultsTask: Task<Void, Never>?
    var analyzer: SpeechAnalyzer?
  }

  private let engineHandle: AudioEngineHandle
  private let tapBuffer: AssistantTapBuffer
  private let state: OSAllocatedUnfairLock<State>

  private init(
    engineHandle: AudioEngineHandle,
    tapBuffer: AssistantTapBuffer,
    analyzer: SpeechAnalyzer,
    continuation: AsyncStream<AnalyzerInput>.Continuation,
    resultsTask: Task<Void, Never>,
    maxCharacters: Int
  ) {
    self.engineHandle = engineHandle
    self.tapBuffer = tapBuffer
    self.state = OSAllocatedUnfairLock(
      initialState: State(
        assembler: AssistantTranscriptAssembler(maxCharacters: maxCharacters),
        continuation: continuation,
        resultsTask: resultsTask,
        analyzer: analyzer
      )
    )
  }

  @MainActor
  static func start(
    locale: Locale,
    configuration: AssistantSpeechConfiguration,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) async throws -> SpeechAnalyzerSession {
    guard let resolvedLocale = await resolveLocale(locale) else {
      throw SpeechAnalyzerFallback.useLegacyRecognizer
    }
    try Task.checkCancellation()

    let transcriber = SpeechTranscriber(
      locale: resolvedLocale,
      transcriptionOptions: [],
      reportingOptions: [.volatileResults, .fastResults],
      attributeOptions: []
    )

    try await ensureAssetsInstalled(for: transcriber, locale: resolvedLocale, onEvent: onEvent)
    try Task.checkCancellation()

    let engine = AVAudioEngine()
    let inputNode = engine.inputNode
    let sourceFormat = inputNode.outputFormat(forBus: 0)

    guard sourceFormat.sampleRate > 0,
      sourceFormat.sampleRate.isFinite,
      sourceFormat.channelCount > 0
    else {
      throw AssistantSpeechError.noAudioInput
    }

    var resolvedFormat = await SpeechAnalyzer.bestAvailableAudioFormat(
      compatibleWith: [transcriber],
      considering: sourceFormat
    )
    if resolvedFormat == nil {
      resolvedFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
    }
    guard let analyzerFormat = resolvedFormat else {
      throw SpeechAnalyzerFallback.useLegacyRecognizer
    }
    try Task.checkCancellation()

    guard
      let pcmTargetFormat = AVAudioFormat(
        standardFormatWithSampleRate: Double(AssistantSpeechConfiguration.sampleRate),
        channels: 1
      ),
      let pcmConverter = AVAudioConverter(from: sourceFormat, to: pcmTargetFormat),
      let pcmScratch = AVAudioPCMBuffer(pcmFormat: pcmTargetFormat, frameCapacity: 4096)
    else {
      throw AssistantSpeechError.audioConversionFailed
    }

    let needsAnalyzerConversion = !Self.formatsMatch(sourceFormat, analyzerFormat)
    let analyzerConverter: AVAudioConverter?
    if needsAnalyzerConversion {
      guard let converter = AVAudioConverter(from: sourceFormat, to: analyzerFormat) else {
        throw AssistantSpeechError.audioConversionFailed
      }
      analyzerConverter = converter
    } else {
      analyzerConverter = nil
    }

    let analyzer = SpeechAnalyzer(
      modules: [transcriber],
      options: SpeechAnalyzer.Options(priority: .userInitiated, modelRetention: .lingering)
    )
    do {
      try await analyzer.prepareToAnalyze(in: analyzerFormat)
    } catch {
      await analyzer.cancelAndFinishNow()
      throw error is CancellationError ? error : AssistantSpeechError.transcriptionFailed(error.localizedDescription)
    }
    try Task.checkCancellation()

    let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream(
      bufferingPolicy: .bufferingNewest(64)
    )

    let tapBuffer = AssistantTapBuffer(configuration: configuration)
    let engineHandle = AudioEngineHandle(engine: engine)

    // Placeholder task replaced immediately once `session` is initialized.
    let session = SpeechAnalyzerSession(
      engineHandle: engineHandle,
      tapBuffer: tapBuffer,
      analyzer: analyzer,
      continuation: continuation,
      resultsTask: Task {},
      maxCharacters: configuration.maxTranscriptCharacters
    )

    let resultsTask = Task.detached(priority: .userInitiated) { [weak session] in
      do {
        for try await result in transcriber.results {
          guard let session else { break }
          let segment = String(result.text.characters)
          let updated: String? = session.state.withLock { s in
            let next = s.assembler.apply(segment: segment, isFinal: result.isFinal)
            guard next != s.lastEmitted else { return nil }
            s.lastEmitted = next
            return next
          }
          if let updated {
            onEvent(.partial(updated))
          }
        }
      } catch {
        // Cancellation and teardown errors are expected when ending or aborting a capture.
      }
    }
    session.state.withLock { $0.resultsTask = resultsTask }

    do {
      try await analyzer.start(inputSequence: stream)
    } catch {
      session.cancel()
      throw error is CancellationError ? error : AssistantSpeechError.transcriptionFailed(error.localizedDescription)
    }
    if Task.isCancelled {
      session.cancel()
      throw CancellationError()
    }

    Self.installTap(
      on: inputNode,
      sourceFormat: sourceFormat,
      analyzerFormat: analyzerFormat,
      analyzerConverter: analyzerConverter,
      pcmConverter: pcmConverter,
      pcmScratch: pcmScratch,
      tapBuffer: tapBuffer,
      continuation: continuation,
      onEvent: onEvent
    )
    engineHandle.markTapInstalled()

    let observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { _ in
      if tapBuffer.markInterruptedIfActive() {
        onEvent(.audioInterrupted)
      }
    }
    engineHandle.setConfigurationObserver(observer)

    do {
      engine.prepare()
      try engine.start()
    } catch {
      session.cancel()
      throw AssistantSpeechError.audioStartFailed
    }

    return session
  }

  private static func resolveLocale(_ preferred: Locale) async -> Locale? {
    if let match = await SpeechTranscriber.supportedLocale(equivalentTo: preferred) {
      return match
    }
    return await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en_US"))
  }

  private static func ensureAssetsInstalled(
    for transcriber: SpeechTranscriber,
    locale: Locale,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) async throws {
    let status = await AssetInventory.status(forModules: [transcriber])
    switch status {
    case .unsupported:
      throw SpeechAnalyzerFallback.useLegacyRecognizer
    case .installed:
      await reserveLocaleIfNeeded(locale)
      return
    case .supported, .downloading:
      onEvent(.preparing)
      await reserveLocaleIfNeeded(locale)
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try await request.downloadAndInstall()
      }
    @unknown default:
      throw SpeechAnalyzerFallback.useLegacyRecognizer
    }
  }

  private static func reserveLocaleIfNeeded(_ locale: Locale) async {
    let reserved = await AssetInventory.reservedLocales
    let targetID = locale.identifier(.bcp47)
    guard !reserved.contains(where: { $0.identifier(.bcp47) == targetID }) else { return }
    _ = try? await AssetInventory.reserve(locale: locale)
  }

  private static func formatsMatch(_ lhs: AVAudioFormat, _ rhs: AVAudioFormat) -> Bool {
    lhs.sampleRate == rhs.sampleRate
      && lhs.channelCount == rhs.channelCount
      && lhs.commonFormat == rhs.commonFormat
      && lhs.isInterleaved == rhs.isInterleaved
  }

  nonisolated private static func installTap(
    on inputNode: AVAudioInputNode,
    sourceFormat: AVAudioFormat,
    analyzerFormat: AVAudioFormat,
    analyzerConverter: AVAudioConverter?,
    pcmConverter: AVAudioConverter,
    pcmScratch: AVAudioPCMBuffer,
    tapBuffer: AssistantTapBuffer,
    continuation: AsyncStream<AnalyzerInput>.Continuation,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) {
    let ratio = analyzerFormat.sampleRate / max(1, sourceFormat.sampleRate)
    inputNode.installTap(onBus: 0, bufferSize: 2048, format: sourceFormat) { buffer, _ in
      guard buffer.frameLength > 0, tapBuffer.canRecord else { return }

      if let analyzerConverter {
        let capacity = max(64, AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 64)
        if let converted = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: capacity) {
          nonisolated(unsafe) var supplied = false
          var error: NSError?
          let status = analyzerConverter.convert(to: converted, error: &error) { _, inputStatus in
            guard !supplied else {
              inputStatus.pointee = .noDataNow
              return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return buffer
          }
          if status != .error, error == nil, converted.frameLength > 0 {
            continuation.yield(AnalyzerInput(buffer: converted))
          }
        }
      } else if let copy = Self.copyPCMBuffer(buffer) {
        continuation.yield(AnalyzerInput(buffer: copy))
      }

      appendPCMToTapBuffer(
        source: buffer,
        converter: pcmConverter,
        scratch: pcmScratch,
        tapBuffer: tapBuffer,
        onEvent: onEvent
      )
    }
  }

  nonisolated private static func copyPCMBuffer(_ source: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard let copy = AVAudioPCMBuffer(pcmFormat: source.format, frameCapacity: source.frameLength) else {
      return nil
    }
    copy.frameLength = source.frameLength
    let srcList = UnsafeMutableAudioBufferListPointer(source.mutableAudioBufferList)
    let dstList = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
    guard srcList.count == dstList.count else { return nil }
    for index in 0..<srcList.count {
      guard let srcData = srcList[index].mData, let dstData = dstList[index].mData else { continue }
      let byteCount = min(Int(srcList[index].mDataByteSize), Int(dstList[index].mDataByteSize))
      memcpy(dstData, srcData, byteCount)
      dstList[index].mDataByteSize = UInt32(byteCount)
    }
    return copy
  }

  func finish() async throws -> AssistantSpeechResult {
    engineHandle.stop()
    let capture = tapBuffer.stopAndTakeCapture()

    let resources: (continuation: AsyncStream<AnalyzerInput>.Continuation?, analyzer: SpeechAnalyzer?, resultsTask: Task<Void, Never>?) =
      state.withLock { s in
        guard !s.finished else { return (nil, nil, nil) }
        s.finished = true
        let continuation = s.continuation
        let analyzer = s.analyzer
        let resultsTask = s.resultsTask
        s.continuation = nil
        s.analyzer = nil
        s.resultsTask = nil
        return (continuation, analyzer, resultsTask)
      }

    resources.continuation?.finish()

    if let analyzer = resources.analyzer {
      do {
        try await analyzer.finalizeAndFinishThroughEndOfInput()
      } catch is CancellationError {
        await analyzer.cancelAndFinishNow()
        resources.resultsTask?.cancel()
        throw CancellationError()
      } catch {
        // Keep any already-recognized transcript if finalization finishes with an error.
      }
    }

    if let resultsTask = resources.resultsTask {
      await resultsTask.value
    }

    let finalTranscript = state.withLock { $0.assembler.current }
    return AssistantSpeechResult(
      transcript: finalTranscript,
      samples: capture.samples,
      hasDetectedSpeech: capture.hasDetectedSpeech || !finalTranscript.isEmpty
    )
  }

  func cancel() {
    engineHandle.stop()
    tapBuffer.stopAndDiscard()

    let resources: (continuation: AsyncStream<AnalyzerInput>.Continuation?, analyzer: SpeechAnalyzer?, resultsTask: Task<Void, Never>?) =
      state.withLock { s in
        guard !s.finished else { return (nil, nil, nil) }
        s.finished = true
        let continuation = s.continuation
        let analyzer = s.analyzer
        let resultsTask = s.resultsTask
        s.continuation = nil
        s.analyzer = nil
        s.resultsTask = nil
        return (continuation, analyzer, resultsTask)
      }

    resources.continuation?.finish()
    resources.resultsTask?.cancel()
    if let analyzer = resources.analyzer {
      Task.detached {
        await analyzer.cancelAndFinishNow()
      }
    }
  }
}

// MARK: - macOS 14–15 Fallback: On-Device SFSpeechRecognizer

private final class LegacySpeechRecognizerSession: AssistantSpeechSession, @unchecked Sendable {
  private struct State {
    var assembler: AssistantTranscriptAssembler
    var lastEmitted = ""
    var finished = false
    var request: SFSpeechAudioBufferRecognitionRequest?
    var task: SFSpeechRecognitionTask?
    var didReceiveFinal = false
    var finalWaiter: CheckedContinuation<Void, Never>?
  }

  private let engineHandle: AudioEngineHandle
  private let tapBuffer: AssistantTapBuffer
  private let state: OSAllocatedUnfairLock<State>

  private init(
    engineHandle: AudioEngineHandle,
    tapBuffer: AssistantTapBuffer,
    request: SFSpeechAudioBufferRecognitionRequest,
    maxCharacters: Int
  ) {
    self.engineHandle = engineHandle
    self.tapBuffer = tapBuffer
    self.state = OSAllocatedUnfairLock(
      initialState: State(
        assembler: AssistantTranscriptAssembler(maxCharacters: maxCharacters),
        request: request
      )
    )
  }

  @MainActor
  static func start(
    locale: Locale,
    configuration: AssistantSpeechConfiguration,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) async throws -> LegacySpeechRecognizerSession {
    guard await ensureSpeechAuthorization() else {
      throw AssistantSpeechError.speechRecognitionDenied
    }
    try Task.checkCancellation()

    guard let recognizer = SFSpeechRecognizer(locale: locale)
      ?? SFSpeechRecognizer(locale: Locale(identifier: "en_US")),
      recognizer.isAvailable
    else {
      throw AssistantSpeechError.speechUnavailable
    }

    let engine = AVAudioEngine()
    let inputNode = engine.inputNode
    let sourceFormat = inputNode.outputFormat(forBus: 0)

    guard sourceFormat.sampleRate > 0,
      sourceFormat.sampleRate.isFinite,
      sourceFormat.channelCount > 0
    else {
      throw AssistantSpeechError.noAudioInput
    }

    guard
      let pcmTargetFormat = AVAudioFormat(
        standardFormatWithSampleRate: Double(AssistantSpeechConfiguration.sampleRate),
        channels: 1
      ),
      let pcmConverter = AVAudioConverter(from: sourceFormat, to: pcmTargetFormat),
      let pcmScratch = AVAudioPCMBuffer(pcmFormat: pcmTargetFormat, frameCapacity: 4096)
    else {
      throw AssistantSpeechError.audioConversionFailed
    }

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    if recognizer.supportsOnDeviceRecognition {
      request.requiresOnDeviceRecognition = true
    }

    let tapBuffer = AssistantTapBuffer(configuration: configuration)
    let engineHandle = AudioEngineHandle(engine: engine)
    let session = LegacySpeechRecognizerSession(
      engineHandle: engineHandle,
      tapBuffer: tapBuffer,
      request: request,
      maxCharacters: configuration.maxTranscriptCharacters
    )

    let recognitionTask = recognizer.recognitionTask(with: request) { [weak session] result, error in
      guard let session else { return }
      if let result {
        let text = result.bestTranscription.formattedString
        let (updated, waiter): (String?, CheckedContinuation<Void, Never>?) = session.state.withLock { s in
          let next = s.assembler.replaceFull(text)
          let changed = next != s.lastEmitted
          if changed { s.lastEmitted = next }
          var resume: CheckedContinuation<Void, Never>?
          if result.isFinal {
            s.didReceiveFinal = true
            resume = s.finalWaiter
            s.finalWaiter = nil
          }
          return (changed ? next : nil, resume)
        }
        if let updated {
          onEvent(.partial(updated))
        }
        waiter?.resume()
      } else if error != nil {
        let waiter: CheckedContinuation<Void, Never>? = session.state.withLock { s in
          s.didReceiveFinal = true
          let resume = s.finalWaiter
          s.finalWaiter = nil
          return resume
        }
        waiter?.resume()
      }
    }
    session.state.withLock { $0.task = recognitionTask }

    Self.installTap(
      on: inputNode,
      sourceFormat: sourceFormat,
      request: request,
      pcmConverter: pcmConverter,
      pcmScratch: pcmScratch,
      tapBuffer: tapBuffer,
      onEvent: onEvent
    )
    engineHandle.markTapInstalled()

    let observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { _ in
      if tapBuffer.markInterruptedIfActive() {
        onEvent(.audioInterrupted)
      }
    }
    engineHandle.setConfigurationObserver(observer)

    do {
      engine.prepare()
      try engine.start()
    } catch {
      session.cancel()
      throw AssistantSpeechError.audioStartFailed
    }

    return session
  }

  private static func ensureSpeechAuthorization() async -> Bool {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized:
      return true
    case .notDetermined:
      return await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { status in
          continuation.resume(returning: status == .authorized)
        }
      }
    case .denied, .restricted:
      return false
    @unknown default:
      return false
    }
  }

  nonisolated private static func installTap(
    on inputNode: AVAudioInputNode,
    sourceFormat: AVAudioFormat,
    request: SFSpeechAudioBufferRecognitionRequest,
    pcmConverter: AVAudioConverter,
    pcmScratch: AVAudioPCMBuffer,
    tapBuffer: AssistantTapBuffer,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) {
    inputNode.installTap(onBus: 0, bufferSize: 2048, format: sourceFormat) { buffer, _ in
      guard buffer.frameLength > 0, tapBuffer.canRecord else { return }
      request.append(buffer)
      appendPCMToTapBuffer(
        source: buffer,
        converter: pcmConverter,
        scratch: pcmScratch,
        tapBuffer: tapBuffer,
        onEvent: onEvent
      )
    }
  }

  func finish() async throws -> AssistantSpeechResult {
    engineHandle.stop()
    let capture = tapBuffer.stopAndTakeCapture()

    let request: SFSpeechAudioBufferRecognitionRequest? = state.withLock { s in
      guard !s.finished else { return nil }
      s.finished = true
      let req = s.request
      s.request = nil
      return req
    }
    request?.endAudio()

    // Wait briefly for SFSpeechRecognizer to flush final punctuation/words after endAudio().
    let flushTask = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(1_200))
      guard let self else { return }
      let waiter: CheckedContinuation<Void, Never>? = self.state.withLock { s in
        let w = s.finalWaiter
        s.finalWaiter = nil
        return w
      }
      waiter?.resume()
    }
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      let resumeImmediately: Bool = state.withLock { s in
        if s.didReceiveFinal { return true }
        s.finalWaiter = continuation
        return false
      }
      if resumeImmediately { continuation.resume() }
    }
    flushTask.cancel()

    let task: SFSpeechRecognitionTask? = state.withLock { s in
      let t = s.task
      s.task = nil
      return t
    }
    task?.cancel()

    let finalTranscript = state.withLock { $0.assembler.current }
    return AssistantSpeechResult(
      transcript: finalTranscript,
      samples: capture.samples,
      hasDetectedSpeech: capture.hasDetectedSpeech || !finalTranscript.isEmpty
    )
  }

  func cancel() {
    engineHandle.stop()
    tapBuffer.stopAndDiscard()

    let resources: (request: SFSpeechAudioBufferRecognitionRequest?, task: SFSpeechRecognitionTask?, waiter: CheckedContinuation<Void, Never>?) =
      state.withLock { s in
        guard !s.finished else { return (nil, nil, nil) }
        s.finished = true
        s.didReceiveFinal = true
        let req = s.request
        let t = s.task
        let w = s.finalWaiter
        s.request = nil
        s.task = nil
        s.finalWaiter = nil
        return (req, t, w)
      }
    resources.request?.endAudio()
    resources.task?.cancel()
    resources.waiter?.resume()
  }
}
