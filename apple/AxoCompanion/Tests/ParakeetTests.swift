#if os(macOS)
import AVFoundation
import Foundation
import XCTest
@testable import AxoCompanion

final class ParakeetTests: XCTestCase {
  func testMissingModelFailsWithoutDownloadAndRetiresStaging() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let staging = root.appendingPathComponent("staging")
    let revision = root.appendingPathComponent(ParakeetAssets.revision)
    try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: revision, withIntermediateDirectories: true)
    let speech = ParakeetSpeech(cacheRoot: root)

    for _ in 0..<2 {
      do {
        try await speech.prepare(for: UUID(), allowDownload: false)
        XCTFail("An incomplete cache must never be used")
      } catch { XCTAssertEqual(error as? ParakeetError, .modelNotReady) }
    }
    XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: root.path).isEmpty)
  }

  func testInstalledLiveCaptureCanStartBeforeVerificationButCannotTranscribeUnverifiedFiles() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let revision = root.appendingPathComponent(ParakeetAssets.revision)
    try FileManager.default.createDirectory(at: revision, withIntermediateDirectories: true)
    let speech = ParakeetSpeech(cacheRoot: root)
    let first = UUID()
    let next = UUID()
    let startup = try await speech.reserveLive(for: first) { _ in XCTFail("Installed capture showed setup") }
    XCTAssertEqual(startup, .loadDuringCapture)
    do {
      try await speech.prepare(for: next, allowDownload: false)
      XCTFail("Watch should not take the live microphone's lease")
    } catch { XCTAssertEqual(error as? ParakeetError, .busy) }
    await speech.release(first) // cancelled before loading
    let retry = try await speech.reserveLive(for: next) { _ in XCTFail("Installed capture showed setup") }
    XCTAssertEqual(retry, .loadDuringCapture)
    do {
      try await speech.loadDuringCapture(for: first)
      XCTFail("Late startup cannot load another recording's recognizer")
    } catch { XCTAssertEqual(error as? ParakeetError, .busy) }
    do {
      try await speech.loadDuringCapture(for: next)
      XCTFail("A directory alone is not a verified speech model")
    } catch { XCTAssertEqual(error as? ParakeetError, .modelNotReady) }
    XCTAssertFalse(FileManager.default.fileExists(atPath: revision.path))
  }

  func testAssetVerificationRejectsSameSizeCorruption() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let file = ParakeetAssets.File("sample", 3, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    let url = root.appendingPathComponent(file.path)
    try Data("abc".utf8).write(to: url)
    XCTAssertTrue(try file.verify(in: root))
    try Data("xyz".utf8).write(to: url)
    XCTAssertFalse(try file.verify(in: root))
  }

  func testRealParakeetOnPCMAndWatchAACWhenRequested() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let fixture = env["AXO_PARAKEET_FIXTURE"], let cache = env["AXO_PARAKEET_TEST_CACHE"] else {
      throw XCTSkip("Opt in with a synthetic 16 kHz mono WAV and sibling .m4a; ordinary tests do not download models")
    }
    let pcm = URL(fileURLWithPath: fixture)
    let aac = pcm.deletingPathExtension().appendingPathExtension("m4a")
    let speech = ParakeetSpeech(cacheRoot: URL(fileURLWithPath: cache))
    let id = UUID()
    let clock = ContinuousClock()
    let setupStart = clock.now
    try await speech.prepare(for: id, allowDownload: env["AXO_PARAKEET_OFFLINE"] != "1")
    let setup = setupStart.duration(to: clock.now)
    do {
      try await speech.prepare(for: UUID(), allowDownload: false)
      XCTFail("A second recording must not load another recognizer")
    } catch { XCTAssertEqual(error as? ParakeetError, .busy) }
    let pcmFile = try AVAudioFile(forReading: pcm)
    XCTAssertEqual(pcmFile.processingFormat.sampleRate, 16_000)
    XCTAssertEqual(pcmFile.processingFormat.channelCount, 1)
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: pcmFile.processingFormat,
      frameCapacity: AVAudioFrameCount(pcmFile.length)))
    try pcmFile.read(into: buffer)
    let channel = try XCTUnwrap(buffer.floatChannelData?[0])
    let samples = Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
    let pcmStart = clock.now
    let text = try await speech.transcribe(samples, for: id)
    let pcmElapsed = pcmStart.duration(to: clock.now)
    await speech.release(id)

    // A later tap only needs a lease before it can accept this first PCM buffer. Model
    // verification and loading complete after that point, not before the recording starts.
    let second = UUID()
    let tap = clock.now
    let cached = try await speech.reserveLive(for: second) { _ in XCTFail("Unexpected repeat setup") }
    let gate = tap.duration(to: clock.now)
    XCTAssertEqual(cached, .loadDuringCapture)
    try await speech.loadDuringCapture(for: second)
    let fromFirstBuffer = try await speech.transcribe(samples, for: second)
    XCTAssertEqual(fromFirstBuffer, text)
    await speech.release(second)
    print("Installed recognizer lease (excludes audio hardware): \(gate)")
    let watchStart = clock.now
    let watchText = try await CompanionAudioTranscriber(speech: speech).transcribe(aac)
    let watchElapsed = watchStart.duration(to: clock.now)
    let expected = env["AXO_PARAKEET_EXPECTED"] ?? "Hello world. The little bird is singing in the garden."
    print("Parakeet v2 setup: \(setup); clip: \(Double(samples.count) / 16_000) s")
    for (input, transcript, elapsed) in [("PCM", text, pcmElapsed), ("Watch AAC", watchText, watchElapsed)] {
      print("Parakeet v2 synthetic fixture [\(input), \(elapsed)]: \(transcript)")
      // Punctuation can legitimately differ across inputs and Core ML compute units.
      let words = transcript.lowercased().split { !$0.isLetter }.map(String.init)
      XCTAssertEqual(words, expected.lowercased().split { !$0.isLetter }.map(String.init))
    }
  }
}
#endif
