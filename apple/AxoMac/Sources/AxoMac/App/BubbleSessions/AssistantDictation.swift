import AxoCompanion
import Foundation
import Observation

/// Only a release while actively recording can dispatch. In particular, a
/// microphone interruption or a missed key-up must never send partial speech.
@MainActor @Observable
final class AssistantDictation {
  enum State: Equatable {
    case idle, holding, transcribing, sending, setup, downloading
    case message(String)
    case review(String, reason: String)
  }

  let voice: BubbleVoice
  let bridge: AssistantVoiceBridge
  private(set) var state = State.idle
  private let deliver: @MainActor (UUID, String, String) async -> AssistantVoiceBridge.Receipt
  private let includeAudio: () -> Bool
  private(set) var attachingAudio = false
  @ObservationIgnored private var recording = [Float]()
  private let deliveryTimeout: Duration
  @ObservationIgnored private var work: Task<Void, Never>?
  @ObservationIgnored private var deadline: Task<Void, Never>?
  @ObservationIgnored private var observation: ObservationLoop?

  convenience init() {
    let bridge = AssistantVoiceBridge()
    let configuration = BubbleVoiceConfiguration(enableNaturalEndOfSpeech: false)
    let voice = BubbleVoice(
      recorder: AppleBubbleVoiceRecorder(configuration: configuration),
      transcribe: { samples in
        try await BubbleTranscriber.shared.prepare(allowDownload: false) { _ in }
        try Task.checkCancellation()
        return try await BubbleTranscriber.shared.transcribe(samples)
      }, configuration: configuration)
    self.init(voice: voice, bridge: bridge, deliver: bridge.deliver)
  }

  init(voice: BubbleVoice, bridge: AssistantVoiceBridge,
       deliveryTimeout: Duration = .seconds(12),
       includeAudio: @escaping () -> Bool = { AxoPreferenceKey.includesVoiceRecording },
       deliver: @escaping @MainActor (UUID, String, String) async -> AssistantVoiceBridge.Receipt) {
    self.voice = voice
    self.bridge = bridge
    self.deliveryTimeout = deliveryTimeout
    self.includeAudio = includeAudio
    self.deliver = deliver
  }

  func begin() {
    switch state {
    case .idle, .message: break
    default: return
    }
    attachingAudio = includeAudio()
    state = .holding
    voice.start()
    observation = ObservationLoop.observe({ [voice] in
      voice.errorMessage ?? (voice.isTranscribing ? "Recording stopped. Nothing was sent." : nil)
    }) { [weak self] error in
      if let error, self?.state == .holding { self?.finish(.message(error)) }
    }
  }

  func end() {
    guard state == .holding else { return }
    observation?.cancel()
    guard voice.isListening else {
      finish(.message(voice.errorMessage ?? "Recording stopped. Hold the shortcut and try again."))
      return
    }
    voice.stop(requireSpeech: true) { samples in
      if self.attachingAudio && self.includeAudio() { self.recording = samples }
    }
    guard voice.isTranscribing else {
      finish(.message(voice.errorMessage ?? BubbleVoiceError.noSpeechDetected.userMessage))
      return
    }
    state = .transcribing
    deadline = Task { [weak self] in
      try? await Task.sleep(for: .seconds(60))
      if !Task.isCancelled { self?.finish(.message("Transcription took too long. Please try again.")) }
    }
    observation = ObservationLoop.observe({ [voice] in voice.isTranscribing }) { [weak self] active in
      guard !active, let self, state == .transcribing else { return }
      observation?.cancel()
      if voice.needsModel {
        finish(.setup)
      } else if !voice.transcript.isEmpty {
        send(voice.transcript)
      } else {
        finish(.message(voice.errorMessage ?? BubbleVoiceError.noSpeechDetected.userMessage))
      }
    }
  }

  func cancelCapture() {
    if state == .holding || state == .transcribing { reset() }
  }

  func download() {
    guard state == .setup else { return }
    state = .downloading
    work = Task { [weak self] in
      do {
        try await BubbleTranscriber.shared.prepare(allowDownload: true) { _ in }
        if !Task.isCancelled { self?.finish(.message("Ready. Hold the shortcut to speak again.")) }
      } catch {
        if !Task.isCancelled { self?.finish(.message(error.localizedDescription)) }
      }
    }
  }

  private func send(_ text: String) {
    state = .sending
    let id = UUID()
    deadline?.cancel()
    deadline = Task { [weak self, deliveryTimeout] in
      try? await Task.sleep(for: deliveryTimeout)
      if !Task.isCancelled { self?.finish(.review(text, reason: "Check the assistant before resending.")) }
    }
    work = Task { [weak self, deliver, recording, includeAudio] in
      let wav = await AssistantRecording.wavBase64(recording)
      while !Task.isCancelled {
        let result = await deliver(id, text, includeAudio() ? wav : "")
        guard !Task.isCancelled else { return }
        switch result {
        case .waiting:
          try? await Task.sleep(for: .milliseconds(250))
          continue
        case .sent: self?.finish(.idle)
        case .draft: self?.finish(.message("Saved as a draft. Review it before sending."))
        case .busy: self?.finish(.review(text, reason: "Axo is busy. Nothing was sent."))
        case .failed: self?.finish(.review(text, reason: "Check the assistant before resending."))
        }
        return
      }
    }
  }

  func reset() { finish(.idle) }

  private func finish(_ next: State) {
    observation?.cancel()
    observation = nil
    work?.cancel()
    work = nil
    deadline?.cancel()
    deadline = nil
    recording = []
    attachingAudio = false
    voice.cancel()
    state = next
  }
}
