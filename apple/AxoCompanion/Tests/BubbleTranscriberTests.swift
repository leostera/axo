#if os(macOS)
import Foundation
import XCTest
@testable import AxoCompanion

final class BubbleTranscriberTests: XCTestCase {
  func testRefusesUnpreparedAudioAndNeverFetchesWithoutConsent() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let transcriber = BubbleTranscriber(root: root)
    do {
      try await transcriber.prepare(allowDownload: false) { _ in }
      XCTFail("Missing model was accepted")
    } catch ParakeetError.modelNotReady {}
    do {
      _ = try await transcriber.transcribe([0])
      XCTFail("Accepted samples without a verified model")
    } catch ParakeetError.modelLoad {}
    XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
  }

  func testUnifiedEnglishOffline() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let sample = env["AXO_BUBBLE_TEST_PCM"], let root = env["AXO_BUBBLE_TEST_CACHE"] else {
      throw XCTSkip("Provide a 16 kHz mono Float32 recording of ‘Bring up the session about the design review’ and a local test model cache")
    }
    let scratch = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: scratch) }
    let revision = BubbleTranscriber.revision
    try FileManager.default.createSymbolicLink(at: scratch.appendingPathComponent(revision),
      withDestinationURL: URL(fileURLWithPath: root).appendingPathComponent(revision))
    let transcriber = BubbleTranscriber(root: scratch)
    try await transcriber.prepare(allowDownload: false) { _ in }
    let data = try Data(contentsOf: URL(fileURLWithPath: sample))
    let samples = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    let text = try await transcriber.transcribe(samples)
    XCTAssertTrue(text.localizedCaseInsensitiveContains("design review"), text)
  }
}
#endif
