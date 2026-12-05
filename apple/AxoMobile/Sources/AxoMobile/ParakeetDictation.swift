import AVFoundation
import AxoCompanion
import AxoMobileModel
import Foundation
import UIKit
import os

@MainActor
enum Dictation {
  static func makeVoicePrompt() -> VoicePrompt? {
    #if DEBUG
    if PreviewFixture.requested { return VoicePrompt(engine: PreviewDictation()) }
    #endif
    let engine = ParakeetDictation()
    let voice = VoicePrompt(engine: engine)
    engine.onLimit = { [weak voice] in voice?.finish(.draft) }
    engine.onError = { [weak voice] error in voice?.interrupt(error) }
    return voice
  }
}

private enum MicrophoneError: LocalizedError {
  case unavailable, conversion, start(any Error)

  var errorDescription: String? {
    switch self {
    case .unavailable: "No microphone is available."
    case .conversion: "Couldn't read the microphone. Reconnect it and try again."
    case .start(let error): "Couldn't start the microphone: \(error.localizedDescription)"
    }
  }
}

@MainActor
private final class ParakeetDictation: DictationEngine {
  private let speech = ParakeetSpeech.shared
  private var owner: UUID?
  private var startup: ParakeetSpeech.LiveStartup = .ready
  private var listening: Listening?
  private let wake = RecordingWakeLock(
    read: { UIApplication.shared.isIdleTimerDisabled },
    write: { UIApplication.shared.isIdleTimerDisabled = $0 })
  var onLimit: (() -> Void)?
  var onError: ((any Error) -> Void)?

  @MainActor
  private final class Listening {
    let engine = AVAudioEngine()
    let pcm = RecordedPCM()
    var observers: [NSObjectProtocol] = []
    var recognizer: Task<Void, Error>?
    var tapInstalled = false
    var stopped = false
    var preview: Task<Void, Never>?
    var monitor: Task<Void, Never>?
    var segments = PhoneDictationSegments(sampleRate: ParakeetSpeech.sampleRate)
    var heard: (@MainActor (HeardText) -> Void)?
  }

  var audioLevel: Double { listening?.pcm.level ?? 0 }
  var needsPreparationEachTime: Bool { true }

  func requestPermission() async -> Bool {
    switch AVAudioApplication.shared.recordPermission {
    case .granted: return true
    case .undetermined: return await AVAudioApplication.requestRecordPermission()
    default: return false
    }
  }

  func prepare(progress: @escaping @MainActor (VoiceSetupProgress) -> Void) async throws {
    let id = UUID()
    owner = id
    startup = try await speech.reserveLive(for: id) { update in
      Task { @MainActor in
        switch update {
        case .checking: progress(.init(stage: .checking))
        case .downloading(let fraction): progress(.init(stage: .downloading, fraction: fraction))
        case .loading: progress(.init(stage: .finishing))
        }
      }
    }
  }

  func start(heard: @escaping @MainActor (HeardText) -> Void, interrupted: @escaping @MainActor () -> Void) async throws {
    try Task.checkCancellation()
    guard let id = owner else { throw ParakeetError.modelNotReady }
    let session = AVAudioSession.sharedInstance()
    let recording = Listening()
    do {
      try session.setCategory(.record, mode: .measurement, options: [.allowBluetoothHFP])
      try session.setActive(true)
      listening = recording
      let node = recording.engine.inputNode
      let source = node.outputFormat(forBus: 0)
      guard source.sampleRate > 0, source.channelCount > 0 else { throw MicrophoneError.unavailable }
      try Self.installTap(on: node, source: source, pcm: recording.pcm)
      recording.tapInstalled = true
      recording.engine.prepare()
      try recording.engine.start()
    } catch {
      await cancel()
      throw (error as? MicrophoneError) ?? MicrophoneError.start(error)
    }

    if case .loadDuringCapture = startup {
      recording.recognizer = Task { [speech] in try await speech.loadDuringCapture(for: id) }
    }
    wake.acquire()
    observeInterruptions(recording, interrupted: interrupted)
    recording.heard = heard
    monitorAudio(recording, id: id)
    previewIfIdle(recording, id: id)
  }

  /// Monitor capture independently of model load/decode. Reaching the sample cap must stop
  /// the mic and choose a draft even if inference hasn't caught up yet.
  private func monitorAudio(_ recording: Listening, id: UUID) {
    recording.monitor = Task { [weak self, weak recording, updates = recording.pcm.updates] in
      for await update in updates {
        guard let self, let recording, self.listening === recording, !recording.stopped else { return }
        switch update {
        case .moreAudio: self.previewIfIdle(recording, id: id)
        case .limit:
          self.stopAudio(recording)
          self.onLimit?()
          return
        case .failed:
          self.stopAudio(recording)
          self.onError?(MicrophoneError.conversion)
          return
        }
      }
    }
  }

  private func previewIfIdle(_ recording: Listening, id: UUID) {
    guard recording.preview == nil else { return }
    recording.preview = Task {
      defer { recording.preview = nil }
      do {
        try await recording.recognizer?.value
        while !recording.stopped {
          guard try await decodeNext(recording, id: id, pass: .preview) else { return }
        }
      } catch {
        if !Task.isCancelled, listening === recording, !recording.stopped { onError?(error) }
      }
    }
  }

  func finish() async throws -> String {
    guard let recording = listening, let id = owner else { return "" }
    stopAudio(recording)
    // Stop admitting previews; keep the one already in flight so we don't decode it twice.
    await recording.preview?.value
    try await recording.recognizer?.value
    while try await decodeNext(recording, id: id, pass: .finish) {}
    try checkOwner(recording, id: id)
    let text = recording.segments.text
    await cancel()
    return text
  }

  /// The single decode path for both live previews and draining the unrecognized tail at Stop.
  private func decodeNext(_ recording: Listening, id: UUID, pass: PhoneDictationSegments.Pass) async throws -> Bool {
    try checkOwner(recording, id: id)
    let status = recording.pcm.status
    guard !status.failed else { throw MicrophoneError.conversion }
    guard let chunk = recording.segments.nextChunk(available: status.count, pass: pass, snapshot: recording.pcm.snapshot)
    else { return false }

    let text = try await speech.transcribe(chunk.samples, for: id)
    try checkOwner(recording, id: id)
    recording.segments.accept(text, for: chunk)
    recording.pcm.discardSettled(before: recording.segments.settledThrough)
    // Checkpoint each completed segment, including a backlog draining after Stop.
    recording.heard?(recording.segments.heard)
    return true
  }

  private func checkOwner(_ recording: Listening, id: UUID) throws {
    try Task.checkCancellation()
    guard listening === recording, owner == id else { throw CancellationError() }
  }

  func cancel() async {
    let id = owner
    owner = nil
    let recording = listening
    listening = nil
    if let recording {
      stopAudio(recording)
      recording.preview?.cancel()
      recording.recognizer?.cancel()
      recording.heard = nil
      recording.pcm.discard()
    }
    _ = await recording?.recognizer?.result
    await recording?.preview?.value
    if let id { await speech.release(id) }
  }

  private func stopAudio(_ recording: Listening) {
    guard !recording.stopped else { return }
    recording.stopped = true
    recording.pcm.stop()
    recording.monitor?.cancel()
    for observer in recording.observers { NotificationCenter.default.removeObserver(observer) }
    recording.observers.removeAll()
    if recording.tapInstalled { recording.engine.inputNode.removeTap(onBus: 0) }
    recording.engine.stop()
    wake.release()
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func observeInterruptions(_ recording: Listening, interrupted: @escaping @MainActor () -> Void) {
    let center = NotificationCenter.default
    let onLoss: @Sendable () -> Void = { [weak self, weak recording] in
      Task { @MainActor in
        guard let recording, self?.listening === recording, !recording.stopped else { return }
        interrupted()
      }
    }
    recording.observers.append(center.addObserver(
      forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
    ) { note in
      if note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
        onLoss()
      }
    })
    recording.observers.append(center.addObserver(
      forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
    ) { note in
      if note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
        onLoss()
      }
    })
    recording.observers.append(center.addObserver(
      forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main
    ) { _ in onLoss() })
  }

  /// Keep the converter on the tap's serial audio callback. Never queue input or retain AV buffers.
  nonisolated private static func installTap(on node: AVAudioInputNode, source: AVAudioFormat, pcm: RecordedPCM) throws {
    guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(ParakeetSpeech.sampleRate), channels: 1),
      let converter = AVAudioConverter(from: source, to: format),
      let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096)
    else { throw MicrophoneError.conversion }
    node.installTap(onBus: 0, bufferSize: 2048, format: source) { buffer, _ in
      guard pcm.canRecord else { return }
      nonisolated(unsafe) var supplied = false
      var error: NSError?
      repeat {
        converted.frameLength = 0
        let status = converter.convert(to: converted, error: &error) { _, inputStatus in
          guard !supplied else { inputStatus.pointee = .noDataNow; return nil }
          supplied = true
          inputStatus.pointee = .haveData
          return buffer
        }
        if status == .error || error != nil { pcm.fail(); return }
        pcm.append(converted)
        if status != .haveData || converted.frameLength == 0 { break }
      } while pcm.canRecord
    }
  }
}

/// The serial tap writes PCM; the main actor takes at most one bounded decoder window.
private final class RecordedPCM: Sendable {
  enum Update: Sendable { case moreAudio, limit, failed }
  private enum Capture: Sendable { case recording, stopped, failed }

  private struct State: Sendable {
    var audio = PhoneDictationAudio(sampleRate: ParakeetSpeech.sampleRate)
    var level: Double = 0
    var capture = Capture.recording
    var canRecord: Bool { capture == .recording && !audio.isAtLimit }
  }

  private let storage = OSAllocatedUnfairLock(initialState: State())
  private let changes = AsyncStream<Update>.makeStream(bufferingPolicy: .bufferingNewest(1))
  var updates: AsyncStream<Update> { changes.stream }
  var level: Double { storage.withLock { $0.level } }
  var status: (count: Int, failed: Bool) { storage.withLock { ($0.audio.count, $0.capture == .failed) } }
  var canRecord: Bool { storage.withLock { $0.canRecord } }

  func append(_ buffer: AVAudioPCMBuffer) {
    guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
    let input = UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))
    let rms = Double((input.reduce(Float.zero) { $0 + $1 * $1 } / Float(input.count)).squareRoot())
    // The pointer stays on the tap thread for this synchronous copy; it is never stored.
    let update: Update? = storage.withLockUnchecked { state in
      guard state.canRecord else { return nil }
      let previousSecond = state.audio.count / ParakeetSpeech.sampleRate
      state.level = rms.isFinite ? min(1, rms) : 0
      state.audio.append(input)
      if state.audio.isAtLimit { return .limit }
      return state.audio.count / ParakeetSpeech.sampleRate > previousSecond ? .moreAudio : nil
    }
    if let update { changes.continuation.yield(update) }
  }

  func snapshot(_ range: Range<Int>) -> [Float] { storage.withLock { $0.audio.snapshot(range) } }
  func discardSettled(before sample: Int) { storage.withLock { $0.audio.discardSettled(before: sample) } }

  func fail() {
    let failed = storage.withLock { state in
      guard state.canRecord else { return false }
      state.capture = .failed
      return true
    }
    if failed { changes.continuation.yield(.failed) }
  }

  func stop() {
    storage.withLock { if $0.capture == .recording { $0.capture = .stopped } }
    changes.continuation.finish()
  }

  func discard() {
    storage.withLock { $0.audio = PhoneDictationAudio(sampleRate: ParakeetSpeech.sampleRate) }
  }
}

#if DEBUG
/// The simulator preview's stand-in: no microphone, no model download, words that arrive as if
/// spoken.
@MainActor
final class PreviewDictation: DictationEngine {
  private var words: Task<Void, Never>?
  private var said = ""
  var audioLevel: Double { words == nil ? 0 : Double.random(in: 0.02...0.3) }

  func requestPermission() async -> Bool { true }
  func prepare(progress: @escaping @MainActor (VoiceSetupProgress) -> Void) async throws {
    progress(VoiceSetupProgress(stage: .downloading, fraction: 0.5))
    try await Task.sleep(for: .milliseconds(300))
  }
  func start(heard: @escaping @MainActor (HeardText) -> Void, interrupted: @escaping @MainActor () -> Void) async throws {
    said = ""
    words = Task { @MainActor in
      for word in ["Make", "the", "tests", "pass"] {
        try? await Task.sleep(for: .milliseconds(250))
        if Task.isCancelled { return }
        said += (said.isEmpty ? "" : " ") + word
        heard(HeardText(settled: said))
      }
    }
  }
  func finish() async throws -> String {
    words?.cancel()
    words = nil
    return said.isEmpty ? "Make the tests pass" : said
  }
  func cancel() async {
    words?.cancel()
    words = nil
  }
}
#endif
