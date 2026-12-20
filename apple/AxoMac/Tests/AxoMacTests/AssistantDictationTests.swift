import Foundation
import XCTest
import os

@testable import AxoMac

private final class FakeSpeechSession: AssistantSpeechSession, @unchecked Sendable {
  private struct State {
    var result: Result<AssistantSpeechResult, Error>
    var finishCount = 0
    var cancelCount = 0
    var finishContinuation: CheckedContinuation<AssistantSpeechResult, Error>?
    var deferFinish = false
  }

  private let lock: OSAllocatedUnfairLock<State>
  let configuration: AssistantSpeechConfiguration
  let emit: @Sendable (AssistantSpeechEvent) -> Void

  init(
    configuration: AssistantSpeechConfiguration,
    result: Result<AssistantSpeechResult, Error> = .success(
      AssistantSpeechResult(
        transcript: "Ask Spock about DST.",
        samples: [0.1, -0.1, 0.2, -0.2],
        hasDetectedSpeech: true
      )
    ),
    deferFinish: Bool = false,
    emit: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) {
    self.configuration = configuration
    self.emit = emit
    self.lock = OSAllocatedUnfairLock(
      initialState: State(result: result, deferFinish: deferFinish)
    )
  }

  var finishCount: Int { lock.withLock { $0.finishCount } }
  var cancelCount: Int { lock.withLock { $0.cancelCount } }

  func setResult(_ result: Result<AssistantSpeechResult, Error>) {
    lock.withLock { $0.result = result }
  }

  func finish() async throws -> AssistantSpeechResult {
    let immediate: Result<AssistantSpeechResult, Error>? = lock.withLock { state in
      state.finishCount += 1
      return state.deferFinish ? nil : state.result
    }
    if let immediate {
      return try immediate.get()
    }
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        lock.withLock { $0.finishContinuation = continuation }
      }
    } onCancel: {
      let continuation: CheckedContinuation<AssistantSpeechResult, Error>? = lock.withLock { s in
        let c = s.finishContinuation
        s.finishContinuation = nil
        return c
      }
      continuation?.resume(throwing: CancellationError())
    }
  }

  func resolveFinish(_ result: Result<AssistantSpeechResult, Error>) {
    let continuation: CheckedContinuation<AssistantSpeechResult, Error>? = lock.withLock { s in
      let c = s.finishContinuation
      s.finishContinuation = nil
      return c
    }
    continuation?.resume(with: result)
  }

  func cancel() {
    let continuation: CheckedContinuation<AssistantSpeechResult, Error>? = lock.withLock { s in
      s.cancelCount += 1
      let c = s.finishContinuation
      s.finishContinuation = nil
      return c
    }
    continuation?.resume(throwing: CancellationError())
  }
}

@MainActor
private final class FakeSpeechEngine: AssistantSpeechEngine {
  var nextResult: Result<AssistantSpeechResult, Error> = .success(
    AssistantSpeechResult(
      transcript: "  Ask Spock\nabout DST. ",
      samples: [0.1, -0.1, 0.2, -0.2],
      hasDetectedSpeech: true
    )
  )
  var startError: Error?
  var deferStart = false
  var deferFinish = false
  var sessions: [FakeSpeechSession] = []
  private var pendingStart: CheckedContinuation<Void, Error>?

  func startSession(
    configuration: AssistantSpeechConfiguration,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) async throws -> any AssistantSpeechSession {
    if deferStart {
      try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
          pendingStart = continuation
        }
      } onCancel: {
        Task { @MainActor [weak self] in
          let c = self?.pendingStart
          self?.pendingStart = nil
          c?.resume(throwing: CancellationError())
        }
      }
    }
    if let startError {
      throw startError
    }
    let session = FakeSpeechSession(
      configuration: configuration,
      result: nextResult,
      deferFinish: deferFinish,
      emit: onEvent
    )
    sessions.append(session)
    return session
  }

  func completeDeferredStart() {
    let c = pendingStart
    pendingStart = nil
    c?.resume()
  }
}

private final class ManualClock: @unchecked Sendable {
  private let lock = OSAllocatedUnfairLock<[CheckedContinuation<Void, Error>]>(initialState: [])

  var sleepClosure: @Sendable (Duration) async throws -> Void {
    { [self] duration in try await self.sleep(duration) }
  }

  func sleep(_ duration: Duration) async throws {
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        lock.withLock { $0.append(continuation) }
      }
    } onCancel: {
      let pending = lock.withLock { list -> [CheckedContinuation<Void, Error>] in
        let copy = list
        list.removeAll()
        return copy
      }
      for continuation in pending {
        continuation.resume(throwing: CancellationError())
      }
    }
  }

  func fireNext() {
    let next: CheckedContinuation<Void, Error>? = lock.withLock { list in
      guard !list.isEmpty else { return nil }
      return list.removeFirst()
    }
    next?.resume(returning: ())
  }
}

@MainActor
final class AssistantDictationTests: XCTestCase {
  private func waitUntil(_ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(2)
    while !condition() {
      guard ContinuousClock.now < deadline else {
        return XCTFail("Timed out waiting for dictation state")
      }
      try await Task.sleep(for: .milliseconds(10))
    }
  }

  // MARK: - Hold-to-talk

  func testHoldStreamsPartialTranscriptAndSendsOnceOnReleaseWithAudio() async throws {
    let engine = FakeSpeechEngine()
    var ids: [UUID] = []
    let dictation = AssistantDictation(
      engine: engine,
      bridge: AssistantVoiceBridge(),
      includeAudio: { true }
    ) { id, text, wav in
      XCTAssertEqual(text, "Ask Spock about DST.")
      XCTAssertEqual(Data(base64Encoded: wav)?.count, 44 + 4 * 2)
      ids.append(id)
      return ids.count == 1 ? .waiting : .sent
    }

    dictation.beginHold()
    dictation.beginHold() // Duplicate ignored
    try await waitUntil { dictation.state == .listening(.holdToTalk) }
    XCTAssertEqual(engine.sessions.count, 1)
    XCTAssertFalse(engine.sessions[0].configuration.enableNaturalEndOfSpeech)
    XCTAssertFalse(engine.sessions[0].configuration.enableInitialSilenceTimeout)

    engine.sessions[0].emit(.level(0.6))
    engine.sessions[0].emit(.partial("Ask Spock"))
    try await waitUntil { dictation.liveTranscript == "Ask Spock" }
    XCTAssertEqual(dictation.audioLevel, 0.6, accuracy: 0.001)
    XCTAssertTrue(ids.isEmpty)

    dictation.endHold()
    dictation.endHold() // Duplicate ignored
    try await waitUntil { dictation.state == .idle }

    XCTAssertEqual(ids.count, 2)
    XCTAssertEqual(Set(ids).count, 1) // Same idempotent delivery UUID
    XCTAssertEqual(engine.sessions[0].finishCount, 1)
    XCTAssertEqual(dictation.liveTranscript, "")
  }

  func testHoldOmitsAudioWhenPreferenceIsOff() async throws {
    let engine = FakeSpeechEngine()
    var receivedWav: String?
    let dictation = AssistantDictation(
      engine: engine,
      bridge: AssistantVoiceBridge(),
      includeAudio: { false }
    ) { _, text, wav in
      XCTAssertEqual(text, "Ask Spock about DST.")
      receivedWav = wav
      return .sent
    }

    dictation.beginHold()
    try await waitUntil { dictation.state == .listening(.holdToTalk) }
    dictation.endHold()
    try await waitUntil { dictation.state == .idle }
    XCTAssertEqual(receivedWav, "")
  }

  func testReleaseDuringPrepareCancelsWithoutDispatch() async throws {
    let engine = FakeSpeechEngine()
    engine.deferStart = true
    let dictation = AssistantDictation(
      engine: engine,
      bridge: AssistantVoiceBridge()
    ) { _, _, _ in
      XCTFail("Should never dispatch when released before capture starts")
      return .failed
    }

    dictation.beginHold()
    XCTAssertEqual(dictation.state, .preparing(.holdToTalk))
    dictation.endHold()
    XCTAssertEqual(dictation.state, .idle)
    engine.completeDeferredStart()
    try await Task.sleep(for: .milliseconds(30))
    XCTAssertEqual(dictation.state, .idle)
  }

  func testHoldCancelInterruptTimeoutAndEmptySpeechNeverDispatch() async throws {
    let engine = FakeSpeechEngine()
    let clock = ManualClock()
    let dictation = AssistantDictation(
      engine: engine,
      bridge: AssistantVoiceBridge(),
      sleep: clock.sleepClosure
    ) { _, _, _ in
      XCTFail("No complete hold prompt should dispatch")
      return .failed
    }

    // 1. Cancel (Escape) while holding
    dictation.beginHold()
    try await waitUntil { dictation.state == .listening(.holdToTalk) }
    engine.sessions[0].emit(.partial("Partial words"))
    try await waitUntil { dictation.liveTranscript == "Partial words" }
    dictation.cancelCapture()
    XCTAssertEqual(dictation.state, .idle)
    XCTAssertEqual(engine.sessions[0].cancelCount, 1)

    // 2. Audio interruption while holding
    dictation.beginHold()
    try await waitUntil { dictation.state == .listening(.holdToTalk) }
    engine.sessions[1].emit(.audioInterrupted)
    try await waitUntil { dictation.state == .message(AssistantSpeechError.audioInterrupted.userMessage) }
    dictation.endHold()
    XCTAssertEqual(engine.sessions[1].finishCount, 0)

    // 3. Wall-clock timeout during hold never sends
    dictation.beginHold()
    try await waitUntil { dictation.state == .listening(.holdToTalk) }
    clock.fireNext()
    try await waitUntil { dictation.state == .message(AssistantSpeechError.timedOut.userMessage) }

    // 4. Empty speech on clean release shows noSpeechDetected
    engine.nextResult = .success(AssistantSpeechResult(transcript: "   ", samples: [], hasDetectedSpeech: false))
    dictation.beginHold()
    try await waitUntil { dictation.state == .listening(.holdToTalk) }
    dictation.endHold()
    try await waitUntil { dictation.state == .message(AssistantSpeechError.noSpeechDetected.userMessage) }
  }

  // MARK: - Open-Mic Mode

  func testOpenMicToggleStartsStreamsAndSendsOnNaturalEndOfSpeech() async throws {
    let engine = FakeSpeechEngine()
    var delivered: [String] = []
    let dictation = AssistantDictation(
      engine: engine,
      bridge: AssistantVoiceBridge(),
      includeAudio: { false }
    ) { _, text, _ in
      delivered.append(text)
      return .sent
    }

    dictation.toggleOpenMic()
    try await waitUntil { dictation.state == .listening(.openMic) }
    XCTAssertTrue(dictation.isOpenMicActive)
    XCTAssertTrue(engine.sessions[0].configuration.enableNaturalEndOfSpeech)
    XCTAssertTrue(engine.sessions[0].configuration.enableInitialSilenceTimeout)

    engine.sessions[0].emit(.partial("Check the build"))
    try await waitUntil { dictation.liveTranscript == "Check the build" }

    engine.sessions[0].emit(.endOfSpeech)
    try await waitUntil { dictation.state == .idle }
    XCTAssertEqual(delivered, ["Ask Spock about DST."])
    XCTAssertFalse(dictation.isOpenMicActive)
  }

  func testOpenMicSilentToggleTurnsOffCleanlyWithoutError() async throws {
    let engine = FakeSpeechEngine()
    engine.nextResult = .success(AssistantSpeechResult(transcript: "", samples: [], hasDetectedSpeech: false))
    let dictation = AssistantDictation(
      engine: engine,
      bridge: AssistantVoiceBridge()
    ) { _, _, _ in
      XCTFail("Silent open-mic toggle off must not send")
      return .failed
    }

    dictation.toggleOpenMic()
    try await waitUntil { dictation.state == .listening(.openMic) }
    dictation.toggleOpenMic()
    try await waitUntil { dictation.state == .idle }
    XCTAssertFalse(dictation.isOpenMicActive)
  }

  func testOpenMicSendNowDispatchesAndInitialSilenceStopsCleanly() async throws {
    let engine = FakeSpeechEngine()
    var delivered: [String] = []
    let dictation = AssistantDictation(
      engine: engine,
      bridge: AssistantVoiceBridge(),
      includeAudio: { false }
    ) { _, text, _ in
      delivered.append(text)
      return .sent
    }

    // Explicit sendOpenMic (tap Option or Send button)
    dictation.toggleOpenMic()
    try await waitUntil { dictation.state == .listening(.openMic) }
    dictation.sendOpenMic()
    try await waitUntil { dictation.state == .idle }
    XCTAssertEqual(delivered, ["Ask Spock about DST."])

    // Initial silence timeout stops open-mic cleanly
    dictation.toggleOpenMic()
    try await waitUntil { dictation.state == .listening(.openMic) }
    engine.sessions[1].emit(.reachedInitialSilence)
    try await waitUntil { dictation.state == .message("No speech heard. Open mic stopped.") }
    XCTAssertFalse(dictation.isOpenMicActive)
  }

  func testOpenMicEscapeAndAudioInterruptionNeverDispatch() async throws {
    let engine = FakeSpeechEngine()
    let dictation = AssistantDictation(
      engine: engine,
      bridge: AssistantVoiceBridge()
    ) { _, _, _ in
      XCTFail("Canceled or interrupted open-mic must never send")
      return .failed
    }

    dictation.toggleOpenMic()
    try await waitUntil { dictation.state == .listening(.openMic) }
    engine.sessions[0].emit(.partial("Do not send this"))
    try await waitUntil { dictation.liveTranscript == "Do not send this" }
    dictation.cancelCapture()
    XCTAssertEqual(dictation.state, .idle)
    XCTAssertEqual(engine.sessions[0].cancelCount, 1)

    dictation.toggleOpenMic()
    try await waitUntil { dictation.state == .listening(.openMic) }
    engine.sessions[1].emit(.audioInterrupted)
    try await waitUntil { dictation.state == .message(AssistantSpeechError.audioInterrupted.userMessage) }
  }

  // MARK: - Permissions, Delivery Receipts, and Teardown

  func testPermissionsAndStartErrorsSurfaceActionableMessages() async throws {
    let errors: [AssistantSpeechError] = [
      .microphoneDenied,
      .speechRecognitionDenied,
      .speechUnavailable,
      .noAudioInput,
      .audioStartFailed,
    ]
    for error in errors {
      let engine = FakeSpeechEngine()
      engine.startError = error
      let dictation = AssistantDictation(
        engine: engine,
        bridge: AssistantVoiceBridge()
      ) { _, _, _ in .sent }
      dictation.beginHold()
      try await waitUntil { dictation.state == .message(error.userMessage) }
    }
  }

  func testDeliveryOutcomesAndDeinitCleanup() async throws {
    // Busy -> review with copyable text
    let busyEngine = FakeSpeechEngine()
    let busyDictation = AssistantDictation(
      engine: busyEngine,
      bridge: AssistantVoiceBridge(),
      includeAudio: { false }
    ) { _, _, _ in .busy }
    busyDictation.beginHold()
    try await waitUntil { busyDictation.state == .listening(.holdToTalk) }
    busyDictation.endHold()
    try await waitUntil {
      busyDictation.state == .review("Ask Spock about DST.", reason: "Axo is busy. Nothing was sent.")
    }

    // Draft -> confirmation message
    let draftEngine = FakeSpeechEngine()
    let draftDictation = AssistantDictation(
      engine: draftEngine,
      bridge: AssistantVoiceBridge(),
      includeAudio: { false }
    ) { _, _, _ in .draft }
    draftDictation.beginHold()
    try await waitUntil { draftDictation.state == .listening(.holdToTalk) }
    draftDictation.endHold()
    try await waitUntil {
      draftDictation.state == .message("Saved as a draft. Review it before sending.")
    }

    // Deinit cancels active session immediately
    let teardownEngine = FakeSpeechEngine()
    do {
      let scoped = AssistantDictation(
        engine: teardownEngine,
        bridge: AssistantVoiceBridge()
      ) { _, _, _ in .sent }
      scoped.toggleOpenMic()
      try await waitUntil { scoped.state == .listening(.openMic) }
    }
    XCTAssertEqual(teardownEngine.sessions.first?.cancelCount, 1)
  }

  // MARK: - PCM Buffer, Transcript Assembler & WAV Recording

  func testPCMBufferTriggersEndOfSpeechInitialSilenceAndLimit() {
    let config = AssistantSpeechConfiguration(
      maxDurationSeconds: 1.0,
      enableNaturalEndOfSpeech: true,
      enableInitialSilenceTimeout: true,
      speechRMSThreshold: 0.05,
      minSpeechDuration: .milliseconds(100),
      endOfSpeechSilence: .milliseconds(200),
      initialSpeechTimeout: .milliseconds(250)
    )

    // Natural end of speech
    var speech = AssistantPCMBuffer(configuration: config)
    let loud = Array(repeating: Float(0.2), count: 1_600) // 100ms
    let quiet = Array(repeating: Float(0.001), count: 3_200) // 200ms
    let loudOutcome = speech.append(loud)
    XCTAssertNil(loudOutcome.trigger)
    XCTAssertGreaterThan(loudOutcome.level, 0.5)
    XCTAssertTrue(speech.hasDetectedSpeech)
    let endOutcome = speech.append(quiet)
    XCTAssertEqual(endOutcome.trigger, .endOfSpeech)

    // Initial silence timeout
    var silent = AssistantPCMBuffer(configuration: config)
    XCTAssertEqual(silent.append(Array(repeating: Float(0), count: 4_000)).trigger, .reachedInitialSilence)

    // Hold-to-talk ignores initial silence & end-of-speech, only triggers on max limit
    var hold = AssistantPCMBuffer(
      configuration: AssistantSpeechConfiguration(
        maxDurationSeconds: 0.5,
        enableNaturalEndOfSpeech: false,
        enableInitialSilenceTimeout: false,
        initialSpeechTimeout: .milliseconds(100)
      )
    )
    XCTAssertNil(hold.append(Array(repeating: Float(0), count: 4_000)).trigger)
    XCTAssertEqual(hold.append(Array(repeating: Float(0), count: 4_000)).trigger, .reachedLimit)
    XCTAssertEqual(hold.takeSamples().count, 8_000)
  }

  func testTranscriptAssemblerJoinsFinalizedAndVolatileSegmentsCleanly() {
    var assembler = AssistantTranscriptAssembler(maxCharacters: 64)
    XCTAssertEqual(assembler.apply(segment: "Hello", isFinal: false), "Hello")
    XCTAssertEqual(assembler.apply(segment: "Hello world", isFinal: true), "Hello world")
    XCTAssertEqual(assembler.apply(segment: "how are", isFinal: false), "Hello world how are")
    XCTAssertEqual(assembler.apply(segment: "how are you?", isFinal: true), "Hello world how are you?")
    XCTAssertEqual(assembler.apply(segment: ".", isFinal: true), "Hello world how are you?.")

    XCTAssertEqual(
      AssistantTranscriptSanitizer.sanitize(" \n\t Hello\u{0000}\u{0007}   world!\r\n ", maxCharacters: 50),
      "Hello world!"
    )
    XCTAssertEqual(AssistantTranscriptSanitizer.sanitize("abcdef", maxCharacters: 4), "abcd")
    XCTAssertEqual(AssistantTranscriptSanitizer.sanitize("   ", maxCharacters: 10), "")
  }

  func testWAVRecordingEncodesValidPCMHeader() async {
    let encoded = await AssistantRecording.wavBase64([0, 0.5, -0.5, 1.0])
    let data = Data(base64Encoded: encoded)
    XCTAssertEqual(data?.count, 44 + 4 * 2)
    XCTAssertEqual(String(data: data!.prefix(4), encoding: .ascii), "RIFF")
    XCTAssertEqual(String(data: data!.subdata(in: 8..<12), encoding: .ascii), "WAVE")
  }
}
