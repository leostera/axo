import Foundation

/// Bounds, audio format constants, and endpointing thresholds for one Bubble voice capture.
struct BubbleVoiceConfiguration: Equatable, Sendable {
  /// Sample rate expected by Parakeet Unified English 0.6B CoreML (16 kHz mono Float32).
  static let sampleRate = 16_000

  /// Hard upper bound on `BubbleVoice.transcript` length.
  let maxTranscriptCharacters: Int
  /// Hard ceiling on captured audio duration in seconds (bounds both memory and mic lifetime).
  let maxDurationSeconds: Double
  /// Whether energy-based natural end-of-speech detection automatically ends recording on a pause.
  let enableNaturalEndOfSpeech: Bool
  /// Minimum chunk RMS amplitude treated as active speech (0...1).
  let speechRMSThreshold: Float
  /// Continuous speech duration required to arm natural end-of-speech.
  let minSpeechDuration: Duration
  /// Trailing silence after speech before natural end-of-speech stops capture and transcribes.
  let endOfSpeechSilence: Duration
  /// Maximum wait for initial speech before stopping cleanly with no-speech error.
  let initialSpeechTimeout: Duration
  /// Extra wall-clock slack above `maxDurationSeconds` for the backup timer when CoreAudio stalls.
  let wallClockSlack: Duration

  init(
    maxTranscriptCharacters: Int = 4_000,
    maxDurationSeconds: Double = 60,
    enableNaturalEndOfSpeech: Bool = true,
    speechRMSThreshold: Float = 0.015,
    minSpeechDuration: Duration = .milliseconds(250),
    endOfSpeechSilence: Duration = .milliseconds(1_500),
    initialSpeechTimeout: Duration = .seconds(8),
    wallClockSlack: Duration = .seconds(2)
  ) {
    self.maxTranscriptCharacters = max(1, maxTranscriptCharacters)
    self.maxDurationSeconds =
      maxDurationSeconds.isFinite && maxDurationSeconds > 0
      ? min(maxDurationSeconds, 90)
      : 60
    self.enableNaturalEndOfSpeech = enableNaturalEndOfSpeech
    self.speechRMSThreshold =
      speechRMSThreshold.isFinite && speechRMSThreshold > 0
      ? min(speechRMSThreshold, 1)
      : 0.015
    self.minSpeechDuration = Self.clampPositive(minSpeechDuration, fallback: .milliseconds(250))
    self.endOfSpeechSilence = Self.clampPositive(endOfSpeechSilence, fallback: .milliseconds(1_500))
    self.initialSpeechTimeout = Self.clampPositive(initialSpeechTimeout, fallback: .seconds(8))
    self.wallClockSlack = Self.clampPositive(wallClockSlack, fallback: .seconds(2))
  }

  var maxSamples: Int {
    max(1, Int((maxDurationSeconds * Double(Self.sampleRate)).rounded()))
  }

  var minSpeechSamples: Int {
    Self.sampleCount(for: minSpeechDuration)
  }

  var endOfSpeechSilenceSamples: Int {
    Self.sampleCount(for: endOfSpeechSilence)
  }

  var initialSpeechTimeoutSamples: Int {
    Self.sampleCount(for: initialSpeechTimeout)
  }

  var wallClockMaxDuration: Duration {
    Duration.seconds(maxDurationSeconds) + wallClockSlack
  }

  private static func clampPositive(_ duration: Duration, fallback: Duration) -> Duration {
    duration > .zero ? duration : fallback
  }

  private static func sampleCount(for duration: Duration) -> Int {
    let (seconds, attoseconds) = duration.components
    let totalSeconds = Double(seconds) + Double(attoseconds) / 1e18
    guard totalSeconds.isFinite, totalSeconds > 0 else { return 1 }
    let raw = (totalSeconds * Double(sampleRate)).rounded()
    return max(1, Int(min(raw, Double(Int.max))))
  }
}

/// Bounded paged storage for mono 16 kHz Float32 microphone samples, with lightweight RMS
/// endpointing for natural end-of-speech and initial-silence detection.
struct BubbleVoicePCMBuffer: Sendable {
  enum Trigger: Equatable, Sendable {
    case endOfSpeech
    case reachedInitialSilence
    case reachedLimit
  }

  private let pageSize: Int
  private let maxSamples: Int
  private let enableNaturalEndOfSpeech: Bool
  private let speechRMSThreshold: Float
  private let minSpeechSamples: Int
  private let endOfSpeechSilenceSamples: Int
  private let initialSpeechTimeoutSamples: Int

  private var pages: [[Float]] = []
  private(set) var count = 0
  private(set) var hasDetectedSpeech = false
  private var consecutiveSpeechSamples = 0
  private var trailingSilenceSamples = 0

  var isAtLimit: Bool { count >= maxSamples }

  init(configuration: BubbleVoiceConfiguration = BubbleVoiceConfiguration()) {
    pageSize = BubbleVoiceConfiguration.sampleRate
    maxSamples = configuration.maxSamples
    enableNaturalEndOfSpeech = configuration.enableNaturalEndOfSpeech
    speechRMSThreshold = configuration.speechRMSThreshold
    minSpeechSamples = configuration.minSpeechSamples
    endOfSpeechSilenceSamples = configuration.endOfSpeechSilenceSamples
    initialSpeechTimeoutSamples = configuration.initialSpeechTimeoutSamples
  }

  @discardableResult
  mutating func append(_ samples: [Float]) -> Trigger? {
    samples.withUnsafeBufferPointer { append($0) }
  }

  @discardableResult
  mutating func append(_ input: UnsafeBufferPointer<Float>) -> Trigger? {
    guard !input.isEmpty, count < maxSamples else { return isAtLimit ? .reachedLimit : nil }
    let acceptedCount = min(input.count, maxSamples - count)
    guard acceptedCount > 0 else { return .reachedLimit }

    var sumSquares: Double = 0
    var cursor = 0
    while cursor < acceptedCount {
      let offset = count % pageSize
      if offset == 0 {
        pages.append([])
        pages[pages.count - 1].reserveCapacity(min(pageSize, maxSamples - count))
      }
      let chunkCount = min(pageSize - offset, acceptedCount - cursor)
      let pageIndex = pages.count - 1
      for index in cursor..<(cursor + chunkCount) {
        let raw = input[index]
        let clean: Float = raw.isFinite ? min(1, max(-1, raw)) : 0
        pages[pageIndex].append(clean)
        sumSquares += Double(clean) * Double(clean)
      }
      count += chunkCount
      cursor += chunkCount
    }

    let rms = Float((sumSquares / Double(acceptedCount)).squareRoot())
    if rms >= speechRMSThreshold {
      consecutiveSpeechSamples += acceptedCount
      trailingSilenceSamples = 0
      if consecutiveSpeechSamples >= minSpeechSamples {
        hasDetectedSpeech = true
      }
    } else {
      consecutiveSpeechSamples = 0
      if hasDetectedSpeech {
        trailingSilenceSamples += acceptedCount
      }
    }

    if count >= maxSamples {
      return .reachedLimit
    }
    if enableNaturalEndOfSpeech,
      hasDetectedSpeech,
      trailingSilenceSamples >= endOfSpeechSilenceSamples
    {
      return .endOfSpeech
    }
    if !hasDetectedSpeech, count >= initialSpeechTimeoutSamples {
      return .reachedInitialSilence
    }
    return nil
  }

  /// Copies all captured mono 16 kHz samples into one contiguous Float array and frees pages.
  mutating func takeSamples() -> [Float] {
    guard count > 0 else {
      clear()
      return []
    }
    var result: [Float] = []
    result.reserveCapacity(count)
    for page in pages {
      result.append(contentsOf: page)
    }
    clear()
    return result
  }

  mutating func clear() {
    pages.removeAll(keepingCapacity: false)
    count = 0
    hasDetectedSpeech = false
    consecutiveSpeechSamples = 0
    trailingSilenceSamples = 0
  }
}

/// Sanitizes and bounds transcriber output before publishing it to UI.
enum BubbleVoiceTranscriptSanitizer {
  static func sanitize(_ raw: String, maxCharacters: Int) -> String {
    let limit = max(0, maxCharacters)
    guard limit > 0, !raw.isEmpty else { return "" }

    var normalized = String()
    normalized.reserveCapacity(min(raw.count, limit))
    var pendingSpace = false

    for scalar in raw.unicodeScalars {
      if CharacterSet.whitespacesAndNewlines.contains(scalar) {
        if !normalized.isEmpty {
          pendingSpace = true
        }
        continue
      }
      if CharacterSet.controlCharacters.contains(scalar) {
        continue
      }
      if pendingSpace {
        normalized.append(" ")
        pendingSpace = false
      }
      normalized.unicodeScalars.append(scalar)
    }

    guard normalized.count > limit else { return normalized }
    return String(normalized.prefix(limit)).trimmingCharacters(in: .whitespaces)
  }
}
