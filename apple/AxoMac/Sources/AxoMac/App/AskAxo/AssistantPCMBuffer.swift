import Foundation

/// Bounds, audio format constants, and endpointing thresholds for one Ask Axo voice capture.
struct AssistantSpeechConfiguration: Equatable, Sendable {
  /// Sample rate for optional voice attachment WAV and RMS endpointing (16 kHz mono Float32).
  static let sampleRate = 16_000

  /// Hard upper bound on transcript length.
  let maxTranscriptCharacters: Int
  /// Hard ceiling on captured audio duration in seconds (bounds both memory and mic lifetime).
  let maxDurationSeconds: Double
  /// Whether energy-based natural end-of-speech detection automatically finishes capture on a pause.
  let enableNaturalEndOfSpeech: Bool
  /// Whether prolonged initial silence automatically ends capture.
  let enableInitialSilenceTimeout: Bool
  /// Minimum chunk RMS amplitude treated as active speech (0...1).
  let speechRMSThreshold: Float
  /// Continuous speech duration required to arm natural end-of-speech.
  let minSpeechDuration: Duration
  /// Trailing silence after speech before natural end-of-speech stops capture.
  let endOfSpeechSilence: Duration
  /// Maximum wait for initial speech before stopping cleanly when `enableInitialSilenceTimeout` is true.
  let initialSpeechTimeout: Duration
  /// Extra wall-clock slack above `maxDurationSeconds` for the backup timer when CoreAudio stalls.
  let wallClockSlack: Duration

  static let holdToTalk = AssistantSpeechConfiguration(
    enableNaturalEndOfSpeech: false,
    enableInitialSilenceTimeout: false
  )

  static let openMic = AssistantSpeechConfiguration(
    enableNaturalEndOfSpeech: true,
    enableInitialSilenceTimeout: true,
    endOfSpeechSilence: .milliseconds(1_600),
    initialSpeechTimeout: .seconds(12)
  )

  init(
    maxTranscriptCharacters: Int = 4_000,
    maxDurationSeconds: Double = 60,
    enableNaturalEndOfSpeech: Bool = true,
    enableInitialSilenceTimeout: Bool = true,
    speechRMSThreshold: Float = 0.015,
    minSpeechDuration: Duration = .milliseconds(250),
    endOfSpeechSilence: Duration = .milliseconds(1_600),
    initialSpeechTimeout: Duration = .seconds(12),
    wallClockSlack: Duration = .seconds(2)
  ) {
    self.maxTranscriptCharacters = max(1, maxTranscriptCharacters)
    self.maxDurationSeconds =
      maxDurationSeconds.isFinite && maxDurationSeconds > 0
      ? min(maxDurationSeconds, 90)
      : 60
    self.enableNaturalEndOfSpeech = enableNaturalEndOfSpeech
    self.enableInitialSilenceTimeout = enableInitialSilenceTimeout
    self.speechRMSThreshold =
      speechRMSThreshold.isFinite && speechRMSThreshold > 0
      ? min(speechRMSThreshold, 1)
      : 0.015
    self.minSpeechDuration = Self.clampPositive(minSpeechDuration, fallback: .milliseconds(250))
    self.endOfSpeechSilence = Self.clampPositive(endOfSpeechSilence, fallback: .milliseconds(1_600))
    self.initialSpeechTimeout = Self.clampPositive(initialSpeechTimeout, fallback: .seconds(12))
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

/// Bounded paged storage for mono 16 kHz Float32 microphone samples, with RMS level reporting
/// and lightweight endpointing for open-mic end-of-speech and initial-silence detection.
struct AssistantPCMBuffer: Sendable {
  enum Trigger: Equatable, Sendable {
    case endOfSpeech
    case reachedInitialSilence
    case reachedLimit
  }

  struct AppendOutcome: Equatable, Sendable {
    let level: Float
    let trigger: Trigger?
  }

  private let pageSize: Int
  private let maxSamples: Int
  private let enableNaturalEndOfSpeech: Bool
  private let enableInitialSilenceTimeout: Bool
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

  init(configuration: AssistantSpeechConfiguration = .openMic) {
    pageSize = AssistantSpeechConfiguration.sampleRate
    maxSamples = configuration.maxSamples
    enableNaturalEndOfSpeech = configuration.enableNaturalEndOfSpeech
    enableInitialSilenceTimeout = configuration.enableInitialSilenceTimeout
    speechRMSThreshold = configuration.speechRMSThreshold
    minSpeechSamples = configuration.minSpeechSamples
    endOfSpeechSilenceSamples = configuration.endOfSpeechSilenceSamples
    initialSpeechTimeoutSamples = configuration.initialSpeechTimeoutSamples
  }

  @discardableResult
  mutating func append(_ samples: [Float]) -> AppendOutcome {
    samples.withUnsafeBufferPointer { append($0) }
  }

  @discardableResult
  mutating func append(_ input: UnsafeBufferPointer<Float>) -> AppendOutcome {
    guard !input.isEmpty, count < maxSamples else {
      return AppendOutcome(level: 0, trigger: isAtLimit ? .reachedLimit : nil)
    }
    let acceptedCount = min(input.count, maxSamples - count)
    guard acceptedCount > 0 else { return AppendOutcome(level: 0, trigger: .reachedLimit) }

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
    // Normalize typical speech RMS (~0.01..0.20) to a smooth 0...1 bar height.
    let level = min(1, max(0, rms / 0.15))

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

    let trigger: Trigger?
    if count >= maxSamples {
      trigger = .reachedLimit
    } else if enableNaturalEndOfSpeech,
      hasDetectedSpeech,
      trailingSilenceSamples >= endOfSpeechSilenceSamples
    {
      trigger = .endOfSpeech
    } else if enableInitialSilenceTimeout, !hasDetectedSpeech, count >= initialSpeechTimeoutSamples {
      trigger = .reachedInitialSilence
    } else {
      trigger = nil
    }
    return AppendOutcome(level: level, trigger: trigger)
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

/// Combines finalized and volatile segments from streaming Apple Speech results into one clean string.
struct AssistantTranscriptAssembler: Equatable, Sendable {
  private var finalized = ""
  private var volatile = ""
  private let maxCharacters: Int

  init(maxCharacters: Int = 4_000) {
    self.maxCharacters = max(1, maxCharacters)
  }

  mutating func apply(segment: String, isFinal: Bool) -> String {
    if isFinal {
      finalized = Self.join(finalized, segment)
      volatile = ""
    } else {
      volatile = segment
    }
    return current
  }

  /// Replaces the full transcript (used by `SFSpeechRecognizer`, which always emits the full string).
  mutating func replaceFull(_ text: String) -> String {
    finalized = text
    volatile = ""
    return current
  }

  var current: String {
    AssistantTranscriptSanitizer.sanitize(Self.join(finalized, volatile), maxCharacters: maxCharacters)
  }

  private static func join(_ lhs: String, _ rhs: String) -> String {
    guard !lhs.isEmpty else { return rhs }
    guard !rhs.isEmpty else { return lhs }
    guard let last = lhs.last, let first = rhs.first else { return lhs + rhs }
    if last.isWhitespace || first.isWhitespace || ".,!?;:)'’\"".contains(first) {
      return lhs + rhs
    }
    return lhs + " " + rhs
  }
}

/// Sanitizes and bounds transcriber output before publishing it to UI or dispatching.
enum AssistantTranscriptSanitizer {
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
