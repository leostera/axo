import AVFoundation
import Foundation
import os

/// Authorization state for macOS microphone capture.
enum BubbleVoicePermissionStatus: Equatable, Sendable {
  case notDetermined
  case authorized
  case denied
  case restricted
}

/// Failure reasons surfaced through `BubbleVoice.errorMessage`.
enum BubbleVoiceError: Error, Equatable, Sendable {
  case microphoneDenied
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
    case .noAudioInput:
      "No microphone input is available."
    case .audioConversionFailed:
      "Could not prepare microphone audio for on-device transcription."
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
        "Could not transcribe audio. Try again."
      }
    }
  }
}

/// Events emitted asynchronously by an active microphone recording session.
enum BubbleVoiceRecordingEvent: Equatable, Sendable {
  case endOfSpeech
  case reachedInitialSilence
  case reachedLimit
  case audioInterrupted
  case captureFailed
}

/// Snapshot of bounded mono 16 kHz Float32 audio handed to `BubbleTranscriber`.
struct BubbleVoiceRecordingCapture: Equatable, Sendable {
  let samples: [Float]
  let hasDetectedSpeech: Bool
}

/// A live bounded microphone recording handle.
///
/// Implementations must be safe to call from any thread (including `BubbleVoice.deinit`) and
/// idempotent when `stopAndTakeCapture()` or `teardown()` is called more than once.
protocol BubbleVoiceRecordingSession: AnyObject, Sendable {
  /// Stops audio capture, releases audio hardware, and returns the recorded 16 kHz mono samples.
  func stopAndTakeCapture() -> BubbleVoiceRecordingCapture
  /// Stops audio capture, releases audio hardware, and discards recorded samples immediately.
  func teardown()
}

/// Platform boundary for macOS microphone permissions and bounded 16 kHz mono capture.
@MainActor
protocol BubbleVoiceRecorder: AnyObject {
  func microphonePermissionStatus() -> BubbleVoicePermissionStatus
  func requestMicrophonePermission() async -> Bool
  func startRecording(
    onEvent: @escaping @Sendable (BubbleVoiceRecordingEvent) -> Void
  ) throws -> any BubbleVoiceRecordingSession
}

/// Production macOS microphone recorder backed solely by `AVFoundation` (no Apple Speech, no
/// network). Resamples hardware input on the audio tap to bounded 16 kHz mono Float32 PCM.
@MainActor
final class AppleBubbleVoiceRecorder: BubbleVoiceRecorder {
  private let configuration: BubbleVoiceConfiguration

  init(configuration: BubbleVoiceConfiguration = BubbleVoiceConfiguration()) {
    self.configuration = configuration
  }

  func microphonePermissionStatus() -> BubbleVoicePermissionStatus {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .notDetermined: .notDetermined
    case .authorized: .authorized
    case .denied: .denied
    case .restricted: .restricted
    @unknown default: .denied
    }
  }

  func requestMicrophonePermission() async -> Bool {
    await AVCaptureDevice.requestAccess(for: .audio)
  }

  func startRecording(
    onEvent: @escaping @Sendable (BubbleVoiceRecordingEvent) -> Void
  ) throws -> any BubbleVoiceRecordingSession {
    let engine = AVAudioEngine()
    let inputNode = engine.inputNode
    let sourceFormat = inputNode.outputFormat(forBus: 0)

    // Installing a tap with 0 Hz or 0 channels raises an uncatchable Obj-C NSException in AVFAudio.
    guard sourceFormat.sampleRate > 0,
      sourceFormat.sampleRate.isFinite,
      sourceFormat.channelCount > 0
    else {
      throw BubbleVoiceError.noAudioInput
    }

    guard
      let targetFormat = AVAudioFormat(
        standardFormatWithSampleRate: Double(BubbleVoiceConfiguration.sampleRate),
        channels: 1
      ),
      let converter = AVAudioConverter(from: sourceFormat, to: targetFormat),
      let convertedBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: 4096)
    else {
      throw BubbleVoiceError.audioConversionFailed
    }

    let tapBuffer = BubbleVoiceTapBuffer(configuration: configuration)
    let session = AppleBubbleVoiceSession(engine: engine, tapBuffer: tapBuffer)

    Self.installTap(
      on: inputNode,
      sourceFormat: sourceFormat,
      converter: converter,
      convertedBuffer: convertedBuffer,
      tapBuffer: tapBuffer,
      onEvent: onEvent
    )
    session.markTapInstalled()

    let observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { _ in
      if tapBuffer.markInterruptedIfActive() {
        onEvent(.audioInterrupted)
      }
    }
    session.setConfigurationObserver(observer)

    do {
      engine.prepare()
      try engine.start()
    } catch {
      session.teardown()
      throw BubbleVoiceError.audioStartFailed
    }

    return session
  }

  /// Keeps `AVAudioConverter` on the serial audio tap callback without retaining incoming buffers
  /// or capturing any `@MainActor` state.
  nonisolated private static func installTap(
    on inputNode: AVAudioInputNode,
    sourceFormat: AVAudioFormat,
    converter: AVAudioConverter,
    convertedBuffer: AVAudioPCMBuffer,
    tapBuffer: BubbleVoiceTapBuffer,
    onEvent: @escaping @Sendable (BubbleVoiceRecordingEvent) -> Void
  ) {
    inputNode.installTap(onBus: 0, bufferSize: 2048, format: sourceFormat) { buffer, _ in
      guard buffer.frameLength > 0, tapBuffer.canRecord else { return }
      nonisolated(unsafe) var supplied = false
      var conversionError: NSError?

      repeat {
        convertedBuffer.frameLength = 0
        let status = converter.convert(to: convertedBuffer, error: &conversionError) {
          _, inputStatus in
          guard !supplied else {
            inputStatus.pointee = .noDataNow
            return nil
          }
          supplied = true
          inputStatus.pointee = .haveData
          return buffer
        }

        if status == .error || conversionError != nil {
          if tapBuffer.markFailedIfActive() {
            onEvent(.captureFailed)
          }
          return
        }

        if convertedBuffer.frameLength > 0,
          let event = tapBuffer.append(convertedBuffer)
        {
          onEvent(event)
          return
        }

        if status != .haveData || convertedBuffer.frameLength == 0 {
          break
        }
      } while tapBuffer.canRecord
    }
  }
}

/// Lock-protected PCM accumulator shared between the audio tap callback and session teardown.
private final class BubbleVoiceTapBuffer: Sendable {
  private enum CaptureState: Sendable {
    case recording
    case stopped
    case failed
  }

  private struct State: Sendable {
    var pcm: BubbleVoicePCMBuffer
    var capture: CaptureState = .recording
    var canRecord: Bool { capture == .recording && !pcm.isAtLimit }
  }

  private let storage: OSAllocatedUnfairLock<State>

  init(configuration: BubbleVoiceConfiguration) {
    storage = OSAllocatedUnfairLock(
      initialState: State(pcm: BubbleVoicePCMBuffer(configuration: configuration))
    )
  }

  var canRecord: Bool {
    storage.withLock { $0.canRecord }
  }

  func append(_ buffer: AVAudioPCMBuffer) -> BubbleVoiceRecordingEvent? {
    guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return nil }
    let samples = UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))
    // The buffer pointer is only read synchronously during this lock scope and never escapes.
    return storage.withLockUnchecked { state in
      guard state.canRecord else { return nil }
      guard let trigger = state.pcm.append(samples) else { return nil }
      state.capture = .stopped
      switch trigger {
      case .endOfSpeech: return .endOfSpeech
      case .reachedInitialSilence: return .reachedInitialSilence
      case .reachedLimit: return .reachedLimit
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

  func stopAndTakeCapture() -> BubbleVoiceRecordingCapture {
    storage.withLock { state in
      if state.capture == .recording {
        state.capture = .stopped
      }
      let hasSpeech = state.pcm.hasDetectedSpeech
      let samples = state.pcm.takeSamples()
      return BubbleVoiceRecordingCapture(samples: samples, hasDetectedSpeech: hasSpeech)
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

/// Thread-safe, idempotent handle owning one live `AVAudioEngine` capture.
///
/// `@unchecked Sendable` invariant: all mutable audio/observer references are accessed exclusively
/// inside `lifecycle`'s `OSAllocatedUnfairLock`, and hardware teardown runs at most once.
private final class AppleBubbleVoiceSession: BubbleVoiceRecordingSession, @unchecked Sendable {
  private struct Lifecycle {
    var engine: AVAudioEngine?
    var tapInstalled = false
    var observer: NSObjectProtocol?
    var stopped = false
  }

  private let tapBuffer: BubbleVoiceTapBuffer
  private let lifecycle: OSAllocatedUnfairLock<Lifecycle>

  init(engine: AVAudioEngine, tapBuffer: BubbleVoiceTapBuffer) {
    self.tapBuffer = tapBuffer
    self.lifecycle = OSAllocatedUnfairLock(initialState: Lifecycle(engine: engine))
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

  func stopAndTakeCapture() -> BubbleVoiceRecordingCapture {
    stopEngineIfNeeded()
    return tapBuffer.stopAndTakeCapture()
  }

  func teardown() {
    stopEngineIfNeeded()
    tapBuffer.stopAndDiscard()
  }

  private func stopEngineIfNeeded() {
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
