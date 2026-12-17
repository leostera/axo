import AxoCompanion
import Foundation
import XCTest
import os

@testable import AxoMac

private final class FakeRecordingSession: BubbleVoiceRecordingSession, @unchecked Sendable {
  private struct State {
    var capture: BubbleVoiceRecordingCapture
    var stopAndTakeCount = 0
    var teardownCount = 0
  }

  private let lock: OSAllocatedUnfairLock<State>
  let emit: @Sendable (BubbleVoiceRecordingEvent) -> Void

  init(
    capture: BubbleVoiceRecordingCapture = BubbleVoiceRecordingCapture(
      samples: [0.1, -0.1, 0.2, -0.2],
      hasDetectedSpeech: true
    ),
    emit: @escaping @Sendable (BubbleVoiceRecordingEvent) -> Void
  ) {
    self.lock = OSAllocatedUnfairLock(initialState: State(capture: capture))
    self.emit = emit
  }

  var stopAndTakeCount: Int { lock.withLock { $0.stopAndTakeCount } }
  var teardownCount: Int { lock.withLock { $0.teardownCount } }

  func setCapture(_ capture: BubbleVoiceRecordingCapture) {
    lock.withLock { $0.capture = capture }
  }

  func stopAndTakeCapture() -> BubbleVoiceRecordingCapture {
    lock.withLock { state in
      state.stopAndTakeCount += 1
      let out = state.capture
      state.capture = BubbleVoiceRecordingCapture(samples: [], hasDetectedSpeech: false)
      return out
    }
  }

  func teardown() {
    lock.withLock { state in
      state.teardownCount += 1
      state.capture = BubbleVoiceRecordingCapture(samples: [], hasDetectedSpeech: false)
    }
  }
}

@MainActor
private final class FakeRecorder: BubbleVoiceRecorder {
  var status: BubbleVoicePermissionStatus = .authorized
  var statusChecks = 0
  var permissionRequests = 0
  var permissionGate: CheckedContinuation<Bool, Never>?
  var autoGrantPermission: Bool?
  var startError: Error?
  var nextCapture = BubbleVoiceRecordingCapture(
    samples: [0.1, -0.2, 0.3, -0.4],
    hasDetectedSpeech: true
  )
  var sessions: [FakeRecordingSession] = []

  func microphonePermissionStatus() -> BubbleVoicePermissionStatus {
    statusChecks += 1
    return status
  }

  func requestMicrophonePermission() async -> Bool {
    permissionRequests += 1
    if let autoGrantPermission {
      status = autoGrantPermission ? .authorized : .denied
      return autoGrantPermission
    }
    return await withCheckedContinuation { continuation in
      permissionGate = continuation
    }
  }

  func resolvePermission(_ granted: Bool) {
    status = granted ? .authorized : .denied
    let gate = permissionGate
    permissionGate = nil
    gate?.resume(returning: granted)
  }

  func startRecording(
    onEvent: @escaping @Sendable (BubbleVoiceRecordingEvent) -> Void
  ) throws -> any BubbleVoiceRecordingSession {
    if let startError {
      throw startError
    }
    let session = FakeRecordingSession(capture: nextCapture, emit: onEvent)
    sessions.append(session)
    return session
  }
}

private final class FakeTranscriber: @unchecked Sendable {
  private struct State {
    var calls: [[Float]] = []
    var continuations: [CheckedContinuation<String, Error>] = []
    var immediateResult: Result<String, Error>?
  }

  private let lock = OSAllocatedUnfairLock(initialState: State())

  init(immediateResult: Result<String, Error>? = nil) {
    if let immediateResult {
      lock.withLock { $0.immediateResult = immediateResult }
    }
  }

  var calls: [[Float]] { lock.withLock { $0.calls } }
  var pendingCount: Int { lock.withLock { $0.continuations.count } }

  var closure: @Sendable ([Float]) async throws -> String {
    { [self] samples in try await self.transcribe(samples) }
  }

  func transcribe(_ samples: [Float]) async throws -> String {
    let immediate: Result<String, Error>? = lock.withLock { state in
      state.calls.append(samples)
      return state.immediateResult
    }
    if let immediate {
      return try immediate.get()
    }
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        lock.withLock { $0.continuations.append(continuation) }
      }
    } onCancel: {
      let pending = lock.withLock { state -> [CheckedContinuation<String, Error>] in
        let copy = state.continuations
        state.continuations.removeAll()
        return copy
      }
      for continuation in pending {
        continuation.resume(throwing: CancellationError())
      }
    }
  }

  func resolveNext(_ result: Result<String, Error>) {
    let continuation: CheckedContinuation<String, Error>? = lock.withLock { state in
      guard !state.continuations.isEmpty else { return nil }
      return state.continuations.removeFirst()
    }
    continuation?.resume(with: result)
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
final class BubbleVoiceTests: XCTestCase {
  private func makeVoice(
    recorder: FakeRecorder,
    transcriber: FakeTranscriber = FakeTranscriber(),
    clock: ManualClock = ManualClock(),
    configuration: BubbleVoiceConfiguration = BubbleVoiceConfiguration()
  ) -> BubbleVoice {
    BubbleVoice(
      recorder: recorder,
      transcribe: transcriber.closure,
      configuration: configuration,
      sleep: clock.sleepClosure
    )
  }

  private func drainMainActor(turns: Int = 6) async {
    for _ in 0..<turns {
      await Task.yield()
    }
  }

  private func waitForDictation(_ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(2)
    while !condition() {
      guard ContinuousClock.now < deadline else { return XCTFail("Timed out waiting for dictation") }
      try await Task.sleep(for: .milliseconds(10))
    }
  }

  func testHoldingSendsOnceOnReleaseAndRetriesOnlyWhenWaiting() async throws {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber(immediateResult: .success("  Ask Spock\nabout DST. "))
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)
    var ids = [UUID]()
    let dictation = AssistantDictation(voice: voice, bridge: AssistantVoiceBridge(), includeAudio: { true }) { id, text, wav in
      XCTAssertEqual(text, "Ask Spock about DST.")
      XCTAssertEqual(Data(base64Encoded: wav)?.count, 44 + 4 * 2)
      ids.append(id)
      return ids.count == 1 ? .waiting : .sent
    }
    dictation.begin()
    dictation.begin()
    XCTAssertTrue(voice.isListening)
    XCTAssertEqual(recorder.sessions.count, 1)
    XCTAssertTrue(ids.isEmpty)
    dictation.end()
    dictation.end()
    XCTAssertFalse(voice.isListening)
    try await waitForDictation { dictation.state == .idle }
    XCTAssertEqual(ids.count, 2)
    XCTAssertEqual(Set(ids).count, 1)
    XCTAssertEqual(transcriber.calls.count, 1)
  }

  func testSilenceCancellationAndInterruptionNeverDispatch() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber(immediateResult: .success("Partial text"))
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)
    let dictation = AssistantDictation(voice: voice, bridge: AssistantVoiceBridge()) { _, _, _ in
      XCTFail("No complete prompt"); return .failed
    }
    dictation.begin()
    dictation.cancelCapture()
    dictation.end()
    XCTAssertEqual(recorder.sessions.first?.teardownCount, 1)
    dictation.begin()
    recorder.sessions.last?.setCapture(.init(samples: [0, 0, 0], hasDetectedSpeech: false))
    dictation.end()
    XCTAssertTrue(transcriber.calls.isEmpty)
    dictation.begin()
    recorder.sessions.last?.emit(.audioInterrupted)
    await drainMainActor()
    dictation.end()
    await drainMainActor()
    XCTAssertFalse(voice.isListening)
  }

  func testUnconfirmedPromptsRemainAvailableWithoutOverwritingDrafts() async throws {
    for result in [AssistantVoiceBridge.Receipt.busy, .failed, .waiting] {
      let voice = makeVoice(recorder: FakeRecorder(), transcriber: FakeTranscriber(immediateResult: .success("Keep me")))
      var attempts = 0
      let dictation = AssistantDictation(voice: voice, bridge: AssistantVoiceBridge(), deliveryTimeout: .milliseconds(60)) { _, _, _ in
        attempts += 1
        return result
      }
      dictation.begin()
      dictation.end()
      try await waitForDictation { if case .review = dictation.state { return true }; return false }
      dictation.begin()
      guard case .review(let text, _) = dictation.state else { return XCTFail("Lost transcript") }
      XCTAssertEqual(text, "Keep me")
      XCTAssertEqual(attempts, 1)
    }
  }

  func testMissingModelPromptsForDownloadWithoutSending() async throws {
    let transcriber = FakeTranscriber(immediateResult: .failure(ParakeetError.modelNotReady))
    let voice = makeVoice(recorder: FakeRecorder(), transcriber: transcriber)
    let dictation = AssistantDictation(voice: voice, bridge: AssistantVoiceBridge()) { _, _, _ in
      XCTFail("Cannot send without transcription"); return .failed
    }
    dictation.begin()
    dictation.end()
    try await waitForDictation { dictation.state == .setup }
  }

  func testRecordingIsIncludedOnlyWhenEnabledForThisHold() async throws {
    var includeAudio = true
    let voice = makeVoice(recorder: FakeRecorder(), transcriber: FakeTranscriber(immediateResult: .success("test")))
    var recordings = [String]()
    let dictation = AssistantDictation(voice: voice, bridge: AssistantVoiceBridge(), includeAudio: { includeAudio }) { _, _, wav in
      recordings.append(wav)
      return .sent
    }
    for enabled in [true, false] {
      includeAudio = enabled
      dictation.begin()
      XCTAssertEqual(dictation.attachingAudio, enabled)
      dictation.end()
      try await waitForDictation { dictation.state == .idle }
    }
    XCTAssertEqual(recordings.map(\.isEmpty), [false, true])
  }

  func testVoiceAttachmentIsBoundedMonoLittleEndianPCM16() async throws {
    let base64 = await AssistantRecording.wavBase64([0, 1, -1, .nan])
    let bytes = try XCTUnwrap(Data(base64Encoded: base64))
    XCTAssertEqual(bytes.count, 52)
    XCTAssertEqual(String(decoding: bytes.prefix(4), as: UTF8.self), "RIFF")
    XCTAssertEqual(String(decoding: bytes[8..<16], as: UTF8.self), "WAVEfmt ")
    XCTAssertEqual(Array(bytes[20..<28]), [1, 0, 1, 0, 0x80, 0x3e, 0, 0])
    XCTAssertEqual(Array(bytes[32..<36]), [2, 0, 16, 0])
    XCTAssertEqual(Array(bytes[40...]), [8, 0, 0, 0, 0, 0, 255, 127, 0, 128, 0, 0])
    let longest = await AssistantRecording.wavBase64(Array(repeating: 1, count: 960_004))
    XCTAssertEqual(Data(base64Encoded: longest)?.count, 1_920_044)
  }

  func testCancellingAssistantTranscriptionDoesNotSubmitALateResult() async throws {
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: FakeRecorder(), transcriber: transcriber)
    let dictation = AssistantDictation(voice: voice, bridge: AssistantVoiceBridge()) { _, _, _ in
      XCTFail("Cancelled speech must not send")
      return .failed
    }
    dictation.begin()
    dictation.end()
    try await waitForDictation { transcriber.pendingCount == 1 }
    dictation.cancelCapture()
    transcriber.resolveNext(.success("Late transcript"))
    await drainMainActor()
    XCTAssertEqual(dictation.state, .idle)
    XCTAssertFalse(dictation.attachingAudio)
    XCTAssertEqual(voice.transcript, "")
  }

  // MARK: - Init & permissions

  func testInitDoesNotTouchPermissionsOrStartRecording() {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    XCTAssertEqual(voice.transcript, "")
    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertNil(voice.errorMessage)
    XCTAssertEqual(recorder.statusChecks, 0)
    XCTAssertEqual(recorder.permissionRequests, 0)
    XCTAssertTrue(recorder.sessions.isEmpty)
    XCTAssertTrue(transcriber.calls.isEmpty)
  }

  func testStartWhenAuthorizedBeginsListeningSynchronously() {
    let recorder = FakeRecorder()
    recorder.status = .authorized
    let voice = makeVoice(recorder: recorder)

    voice.start()

    XCTAssertTrue(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertNil(voice.errorMessage)
    XCTAssertEqual(recorder.permissionRequests, 0)
    XCTAssertEqual(recorder.sessions.count, 1)
    voice.cancel()
  }

  func testStartRequestsPermissionOnlyOnUserActionAndBeginsListeningWhenGranted() async {
    let recorder = FakeRecorder()
    recorder.status = .notDetermined
    let voice = makeVoice(recorder: recorder)

    voice.start()
    await drainMainActor()

    XCTAssertEqual(recorder.permissionRequests, 1)
    XCTAssertFalse(voice.isListening)
    XCTAssertTrue(recorder.sessions.isEmpty)

    recorder.resolvePermission(true)
    await drainMainActor()

    XCTAssertTrue(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertNil(voice.errorMessage)
    XCTAssertEqual(recorder.sessions.count, 1)
    voice.cancel()
  }

  func testStartFailsImmediatelyWhenMicrophoneDeniedOrRestricted() {
    for status in [BubbleVoicePermissionStatus.denied, .restricted] {
      let recorder = FakeRecorder()
      recorder.status = status
      let voice = makeVoice(recorder: recorder)

      voice.start()

      XCTAssertFalse(voice.isListening)
      XCTAssertFalse(voice.isTranscribing)
      XCTAssertEqual(voice.errorMessage, BubbleVoiceError.microphoneDenied.userMessage)
      XCTAssertEqual(recorder.permissionRequests, 0)
      XCTAssertTrue(recorder.sessions.isEmpty)
    }
  }

  func testStartFailsWhenPermissionPromptDenied() async {
    let recorder = FakeRecorder()
    recorder.status = .notDetermined
    let voice = makeVoice(recorder: recorder)

    voice.start()
    await drainMainActor()
    recorder.resolvePermission(false)
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.errorMessage, BubbleVoiceError.microphoneDenied.userMessage)
    XCTAssertTrue(recorder.sessions.isEmpty)
  }

  func testStartFailureFromRecorderSurfacesErrorAndLeavesIdle() {
    for error in [
      BubbleVoiceError.noAudioInput,
      .audioConversionFailed,
      .audioStartFailed,
    ] {
      let recorder = FakeRecorder()
      recorder.startError = error
      let voice = makeVoice(recorder: recorder)

      voice.start()

      XCTAssertFalse(voice.isListening)
      XCTAssertFalse(voice.isTranscribing)
      XCTAssertEqual(voice.errorMessage, error.userMessage)
    }
  }

  // MARK: - Explicit stop, cancel & observation

  func testExplicitStopTransitionsToTranscribingAndPublishesSanitizedTranscript() async {
    let recorder = FakeRecorder()
    let expectedSamples: [Float] = [0.25, -0.25, 0.5, -0.5]
    recorder.nextCapture = BubbleVoiceRecordingCapture(
      samples: expectedSamples,
      hasDetectedSpeech: true
    )
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    let listeningChanged = await observesChange(of: { _ = voice.isListening }) {
      voice.start()
    }
    XCTAssertTrue(listeningChanged)
    XCTAssertTrue(voice.isListening)

    let transcribingChanged = await observesChange(of: { _ = voice.isTranscribing }) {
      voice.stop()
    }
    XCTAssertTrue(transcribingChanged)
    XCTAssertFalse(voice.isListening)
    XCTAssertTrue(voice.isTranscribing)
    XCTAssertEqual(recorder.sessions[0].stopAndTakeCount, 1)

    await drainMainActor()
    XCTAssertEqual(transcriber.calls, [expectedSamples])

    let transcriptChanged = await observesChange(of: { _ = voice.transcript }) {
      transcriber.resolveNext(.success("  open\t\nnew   session\u{0007}  "))
      await drainMainActor()
    }
    XCTAssertTrue(transcriptChanged)
    XCTAssertEqual(voice.transcript, "open new session")
    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertNil(voice.errorMessage)
  }

  func testExplicitStopWithNoAudioCapturedDoesNotInvokeTranscriber() async {
    let recorder = FakeRecorder()
    recorder.nextCapture = BubbleVoiceRecordingCapture(samples: [], hasDetectedSpeech: false)
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    voice.stop()
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.transcript, "")
    XCTAssertNil(voice.errorMessage)
    XCTAssertTrue(transcriber.calls.isEmpty)
  }

  func testExplicitStopWhileAwaitingPermissionAbortsStartup() async {
    let recorder = FakeRecorder()
    recorder.status = .notDetermined
    let voice = makeVoice(recorder: recorder)

    voice.start()
    await drainMainActor()
    voice.stop()

    recorder.resolvePermission(true)
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertNil(voice.errorMessage)
    XCTAssertTrue(recorder.sessions.isEmpty)
  }

  func testExplicitStopWhileTranscribingIsNoOpAndLetsTranscriptionFinish() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    voice.stop()
    await drainMainActor()
    XCTAssertTrue(voice.isTranscribing)

    voice.stop()
    XCTAssertTrue(voice.isTranscribing)

    transcriber.resolveNext(.success("finish this"))
    await drainMainActor()

    XCTAssertEqual(voice.transcript, "finish this")
    XCTAssertFalse(voice.isTranscribing)
  }

  func testExplicitCancelDuringListeningDiscardsAudioAndClearsState() {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    voice.cancel()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.transcript, "")
    XCTAssertNil(voice.errorMessage)
    XCTAssertEqual(recorder.sessions[0].teardownCount, 1)
    XCTAssertEqual(recorder.sessions[0].stopAndTakeCount, 0)
    XCTAssertTrue(transcriber.calls.isEmpty)
  }

  func testExplicitCancelDuringTranscriptionIgnoresLateTranscriptAndClearsState() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    voice.stop()
    await drainMainActor()
    XCTAssertTrue(voice.isTranscribing)

    voice.cancel()
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.transcript, "")
    XCTAssertNil(voice.errorMessage)

    transcriber.resolveNext(.success("late result"))
    await drainMainActor()

    XCTAssertEqual(voice.transcript, "")
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertNil(voice.errorMessage)
  }

  func testExplicitCancelWhileIdleClearsPreviousTranscriptAndError() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber(immediateResult: .success("hello world"))
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    voice.stop()
    await drainMainActor()
    XCTAssertEqual(voice.transcript, "hello world")

    voice.cancel()
    XCTAssertEqual(voice.transcript, "")
    XCTAssertNil(voice.errorMessage)
  }

  func testDuplicateStartWhileStartingListeningOrTranscribingIsIgnored() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    voice.start()
    XCTAssertEqual(recorder.sessions.count, 1)

    voice.stop()
    await drainMainActor()
    XCTAssertTrue(voice.isTranscribing)

    voice.start()
    XCTAssertEqual(recorder.sessions.count, 1)
    XCTAssertTrue(voice.isTranscribing)

    voice.cancel()
  }

  // MARK: - Natural end of speech, limits & interruptions

  func testNaturalEndOfSpeechEventStopsRecordingAndTranscribes() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber(immediateResult: .success("check the logs"))
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    recorder.sessions[0].emit(.endOfSpeech)
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.transcript, "check the logs")
    XCTAssertNil(voice.errorMessage)
    XCTAssertEqual(transcriber.calls.count, 1)
  }

  func testRecordingLimitEventStopsRecordingAndTranscribes() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber(immediateResult: .success("max length utterance"))
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    recorder.sessions[0].emit(.reachedLimit)
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.transcript, "max length utterance")
    XCTAssertNil(voice.errorMessage)
  }

  func testInitialSilenceEventStopsWithoutCallingTranscriber() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    recorder.sessions[0].emit(.reachedInitialSilence)
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.errorMessage, BubbleVoiceError.noSpeechDetected.userMessage)
    XCTAssertTrue(transcriber.calls.isEmpty)
    XCTAssertEqual(recorder.sessions[0].teardownCount, 1)
  }

  func testAudioInterruptionTranscribesWhenSpeechWasDetected() async {
    let recorder = FakeRecorder()
    recorder.nextCapture = BubbleVoiceRecordingCapture(
      samples: [0.3, -0.3, 0.3],
      hasDetectedSpeech: true
    )
    let transcriber = FakeTranscriber(immediateResult: .success("keep this"))
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    recorder.sessions[0].emit(.audioInterrupted)
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.transcript, "keep this")
    XCTAssertNil(voice.errorMessage)
  }

  func testAudioInterruptionFailsWithoutTranscribingWhenNoSpeechWasDetected() async {
    let recorder = FakeRecorder()
    recorder.nextCapture = BubbleVoiceRecordingCapture(
      samples: [0.001, -0.001],
      hasDetectedSpeech: false
    )
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    recorder.sessions[0].emit(.audioInterrupted)
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.errorMessage, BubbleVoiceError.audioInterrupted.userMessage)
    XCTAssertTrue(transcriber.calls.isEmpty)
  }

  func testCaptureFailureStopsAndReportsError() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    recorder.sessions[0].emit(.captureFailed)
    await drainMainActor()

    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(voice.errorMessage, BubbleVoiceError.audioCaptureFailed.userMessage)
    XCTAssertEqual(recorder.sessions[0].teardownCount, 1)
  }

  func testWallClockSafetyTimeoutTranscribesSpeechOrReportsTimeout() async {
    let recorder = FakeRecorder()
    recorder.nextCapture = BubbleVoiceRecordingCapture(
      samples: [0.2, -0.2],
      hasDetectedSpeech: true
    )
    let transcriber = FakeTranscriber(immediateResult: .success("saved before wall timeout"))
    let clock = ManualClock()
    let voice = makeVoice(recorder: recorder, transcriber: transcriber, clock: clock)

    voice.start()
    await drainMainActor()
    clock.fireNext()
    await drainMainActor()

    XCTAssertEqual(voice.transcript, "saved before wall timeout")
    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)

    // Without detected speech, wall-clock timeout fails with timedOut and skips transcription.
    recorder.nextCapture = BubbleVoiceRecordingCapture(samples: [], hasDetectedSpeech: false)
    voice.start()
    await drainMainActor()
    clock.fireNext()
    await drainMainActor()

    XCTAssertEqual(voice.errorMessage, BubbleVoiceError.timedOut.userMessage)
    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertEqual(transcriber.calls.count, 1)
  }

  func testTranscriberErrorAndEmptyTranscriptSurfaceErrors() async {
    let recorder = FakeRecorder()

    let emptyTranscriber = FakeTranscriber(immediateResult: .success("   \n\t  "))
    let voice1 = makeVoice(recorder: recorder, transcriber: emptyTranscriber)
    voice1.start()
    voice1.stop()
    await drainMainActor()
    XCTAssertEqual(voice1.transcript, "")
    XCTAssertEqual(voice1.errorMessage, BubbleVoiceError.noSpeechDetected.userMessage)
    XCTAssertFalse(voice1.isTranscribing)

    struct DummyError: LocalizedError {
      var errorDescription: String? { "Parakeet model is still loading." }
    }
    let failingTranscriber = FakeTranscriber(immediateResult: .failure(DummyError()))
    let voice2 = makeVoice(recorder: recorder, transcriber: failingTranscriber)
    voice2.start()
    voice2.stop()
    await drainMainActor()
    XCTAssertEqual(voice2.errorMessage, "Parakeet model is still loading.")
    XCTAssertFalse(voice2.isTranscribing)
  }

  // MARK: - Stale callback & teardown guards

  func testStaleCallbacksAfterStopCancelAndRestartAreIgnored() async {
    let recorder = FakeRecorder()
    let transcriber = FakeTranscriber(immediateResult: .success("second utterance"))
    let voice = makeVoice(recorder: recorder, transcriber: transcriber)

    voice.start()
    let firstSession = recorder.sessions[0]
    voice.cancel()

    // Stale events from session 1 after cancel must be ignored.
    firstSession.emit(.captureFailed)
    firstSession.emit(.endOfSpeech)
    firstSession.emit(.audioInterrupted)
    await drainMainActor()
    XCTAssertFalse(voice.isListening)
    XCTAssertFalse(voice.isTranscribing)
    XCTAssertNil(voice.errorMessage)

    // Start session 2 and fire stale events from session 1 while session 2 is active.
    voice.start()
    XCTAssertTrue(voice.isListening)
    firstSession.emit(.captureFailed)
    firstSession.emit(.reachedInitialSilence)
    await drainMainActor()
    XCTAssertTrue(voice.isListening)
    XCTAssertNil(voice.errorMessage)

    voice.stop()
    await drainMainActor()
    XCTAssertEqual(voice.transcript, "second utterance")
  }

  func testStalePermissionResolutionAfterCancelAndRestartIsIgnored() async {
    let recorder = FakeRecorder()
    recorder.status = .notDetermined
    let voice = makeVoice(recorder: recorder)

    voice.start()
    await drainMainActor()
    let staleGate = recorder.permissionGate
    recorder.permissionGate = nil

    voice.cancel()
    recorder.status = .authorized
    voice.start()
    XCTAssertTrue(voice.isListening)

    // First permission request resolves false after session 2 has already started.
    staleGate?.resume(returning: false)
    await drainMainActor()

    XCTAssertTrue(voice.isListening)
    XCTAssertNil(voice.errorMessage)
    voice.cancel()
  }

  func testDeinitTearsDownActiveSession() {
    let recorder = FakeRecorder()

    do {
      let voice = makeVoice(recorder: recorder)
      voice.start()
      XCTAssertEqual(recorder.sessions.count, 1)
      XCTAssertEqual(recorder.sessions[0].teardownCount, 0)
    }

    XCTAssertEqual(recorder.sessions[0].teardownCount, 1)
  }

  // MARK: - Bounded PCM buffer, VAD & sanitizer

  func testPCMBufferBoundsSanitizesAndDetectsNaturalEndOfSpeech() {
    let config = BubbleVoiceConfiguration(
      maxDurationSeconds: 1.0,
      enableNaturalEndOfSpeech: true,
      speechRMSThreshold: 0.05,
      minSpeechDuration: .milliseconds(100),
      endOfSpeechSilence: .milliseconds(200),
      initialSpeechTimeout: .milliseconds(500)
    )

    // 1. Sustained speech followed by silence triggers .endOfSpeech and clamps non-finite samples.
    var speechBuffer = BubbleVoicePCMBuffer(configuration: config)
    let briefClick = [Float](repeating: 0.2, count: 800)  // 50ms < 100ms minSpeechDuration
    XCTAssertNil(speechBuffer.append(briefClick))
    XCTAssertFalse(speechBuffer.hasDetectedSpeech)

    let quiet = [Float](repeating: 0.001, count: 1_600)  // 100ms silence resets consecutive speech
    XCTAssertNil(speechBuffer.append(quiet))
    XCTAssertFalse(speechBuffer.hasDetectedSpeech)

    var loudWithBadValues = [Float](repeating: 0.2, count: 1_600)  // 100ms speech
    loudWithBadValues[0] = .nan
    loudWithBadValues[1] = .infinity
    loudWithBadValues[2] = 5.0
    loudWithBadValues[3] = -5.0
    XCTAssertNil(speechBuffer.append(loudWithBadValues))
    XCTAssertTrue(speechBuffer.hasDetectedSpeech)

    let trailingSilence = [Float](repeating: 0.001, count: 3_200)  // 200ms silence
    XCTAssertEqual(speechBuffer.append(trailingSilence), .endOfSpeech)

    let taken = speechBuffer.takeSamples()
    XCTAssertEqual(taken.count, 800 + 1_600 + 1_600 + 3_200)
    XCTAssertEqual(taken[2_400], 0)  // NaN sanitized to 0
    XCTAssertEqual(taken[2_401], 0)  // +inf sanitized to 0
    XCTAssertEqual(taken[2_402], 1)  // clamped to 1
    XCTAssertEqual(taken[2_403], -1)  // clamped to -1
    XCTAssertEqual(speechBuffer.count, 0)

    // 2. Pure silence reaches initial speech timeout.
    var silentBuffer = BubbleVoicePCMBuffer(configuration: config)
    XCTAssertEqual(
      silentBuffer.append([Float](repeating: 0.0, count: 8_000)),
      .reachedInitialSilence
    )

    // 3. Oversized input is strictly capped at maxSamples.
    var cappedBuffer = BubbleVoicePCMBuffer(configuration: config)
    XCTAssertEqual(
      cappedBuffer.append([Float](repeating: 0.1, count: 25_000)),
      .reachedLimit
    )
    XCTAssertEqual(cappedBuffer.count, 16_000)
    XCTAssertTrue(cappedBuffer.isAtLimit)
  }

  func testTranscriptSanitizerStripsControlCharactersCollapsesWhitespaceAndClampsLength() {
    XCTAssertEqual(
      BubbleVoiceTranscriptSanitizer.sanitize(" \n\t Hello\u{0000}\u{0007}   world!\r\n ", maxCharacters: 50),
      "Hello world!"
    )
    XCTAssertEqual(
      BubbleVoiceTranscriptSanitizer.sanitize("abcdef", maxCharacters: 4),
      "abcd"
    )
    XCTAssertEqual(
      BubbleVoiceTranscriptSanitizer.sanitize("   ", maxCharacters: 10),
      ""
    )
  }

  func testConfigurationClampsInvalidBounds() {
    let config = BubbleVoiceConfiguration(
      maxTranscriptCharacters: -5,
      maxDurationSeconds: -10,
      speechRMSThreshold: .nan,
      minSpeechDuration: .zero,
      endOfSpeechSilence: .seconds(-1),
      initialSpeechTimeout: .zero,
      wallClockSlack: .zero
    )
    XCTAssertEqual(config.maxTranscriptCharacters, 1)
    XCTAssertEqual(config.maxDurationSeconds, 60)
    XCTAssertEqual(config.speechRMSThreshold, 0.015)
    XCTAssertGreaterThan(config.minSpeechSamples, 0)
    XCTAssertGreaterThan(config.endOfSpeechSilenceSamples, 0)
    XCTAssertGreaterThan(config.initialSpeechTimeoutSamples, 0)
  }
}
