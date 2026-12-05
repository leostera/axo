import XCTest

@testable import AxoMobileModel

final class PhoneDictationAudioTests: XCTestCase {
  func testTenMinutesOfActualPCMStopsOnTheLastSampleEvenWithNoPreview() {
    let rate = 16_000
    let cap = 600 * rate
    var audio = PhoneDictationAudio(sampleRate: rate)
    // Each second begins with its spoken marker. A second late callback and the part of the
    // final tap buffer beyond the cap must not enter any snapshot or the final transcript.
    for second in 1...600 {
      var page = [Float](repeating: 0, count: second == 600 ? rate - 1 : rate)
      page[0] = Float(second)
      page.withUnsafeBufferPointer { audio.append($0) }
    }
    XCTAssertEqual(audio.count, cap - 1)
    XCTAssertFalse(audio.isAtLimit)
    [Float(601), 999].withUnsafeBufferPointer { audio.append($0) }
    [Float(999)].withUnsafeBufferPointer { audio.append($0) }
    XCTAssertTrue(audio.isAtLimit)
    XCTAssertEqual(audio.count, cap)

    var segments = PhoneDictationSegments(sampleRate: rate)
    var consumed = 0
    while let chunk = segments.nextChunk(available: audio.count, pass: .finish, snapshot: { range in
      XCTAssertEqual(range.lowerBound, consumed)
      XCTAssertLessThanOrEqual(range.count, 12 * rate, "Even a ten-minute backlog takes only a bounded snapshot")
      return audio.snapshot(range)
    }) {
      consumed += chunk.samples.count
      segments.accept(markers(in: chunk), for: chunk)
      audio.discardSettled(before: segments.settledThrough)
    }
    XCTAssertEqual(consumed, cap)
    XCTAssertEqual(segments.text, (1...601).map(String.init).joined(separator: " "))
  }

  func testLivePreviewsAndFinalizationPastNinetySecondsNeverReadSettledAudio() {
    let rate = 1_000
    var audio = PhoneDictationAudio(sampleRate: rate)
    var segments = PhoneDictationSegments(sampleRate: rate)
    var settledAtNinety = 0
    var liveReads = 0
    var totalRead = 0

    for second in 1...97 {
      var page = [Float](repeating: 0, count: rate)
      page[rate / 2] = Float(second)
      page.withUnsafeBufferPointer { audio.append($0) }
      while let chunk = segments.nextChunk(available: audio.count, pass: .preview, snapshot: { range in
        XCTAssertEqual(range.lowerBound, segments.settledThrough)
        XCTAssertLessThanOrEqual(range.count, 12 * rate)
        totalRead += range.count
        return audio.snapshot(range)
      }) {
        liveReads += 1
        segments.accept(markers(in: chunk), for: chunk)
        audio.discardSettled(before: segments.settledThrough)
      }
      if second == 90 { settledAtNinety = segments.settledThrough }
    }
    XCTAssertGreaterThan(settledAtNinety, 75 * rate, "Live decoding actually advances the settled cursor")
    XCTAssertGreaterThan(liveReads, 9, "There are live previews between settled windows")
    XCTAssertLessThan(totalRead, 4 * audio.count, "Live work does not grow with the recording prefix")

    [Float(98)].withUnsafeBufferPointer { audio.append($0) }  // A last syllable after the last preview.
    while let chunk = segments.nextChunk(available: audio.count, pass: .finish, snapshot: { range in
      XCTAssertGreaterThanOrEqual(range.lowerBound, settledAtNinety)
      return audio.snapshot(range)
    }) {
      segments.accept(markers(in: chunk), for: chunk)
    }
    XCTAssertEqual(segments.text, (1...98).map(String.init).joined(separator: " "))
  }

  func testBoundaryPrefersAPauseAndTentativeRevisionsDoNotDuplicateOrEatWords() throws {
    let rate = 100
    var pcm = [Float](repeating: 0.5, count: 16 * rate)
    let pause = 1_080..<1_100
    for i in pause { pcm[i] = 0 }
    let snapshot: (Range<Int>) -> [Float] = { Array(pcm[$0]) }
    var segments = PhoneDictationSegments(sampleRate: rate)
    let tentative = try XCTUnwrap(segments.nextChunk(available: 2 * rate, pass: .preview, snapshot: snapshot))
    segments.accept(" first guess ", for: tentative)
    XCTAssertEqual(segments.heard, HeardText(tentative: "first guess"))
    let settled = try XCTUnwrap(segments.nextChunk(available: 12 * rate, pass: .preview, snapshot: snapshot))
    segments.accept("  go  ", for: settled)
    XCTAssertTrue(pause.contains(segments.settledThrough), "Cut in the pause instead of mid-speech at a fixed second")
    XCTAssertEqual(segments.heard, HeardText(settled: "go"))
    let tail = try XCTUnwrap(segments.nextChunk(available: pcm.count, pass: .preview, snapshot: snapshot))
    segments.accept("go again", for: tail)
    XCTAssertEqual(segments.heard, HeardText(settled: "go", tentative: " go again"))
    XCTAssertEqual(segments.text, "go go again")
    XCTAssertNil(segments.nextChunk(available: pcm.count, pass: .finish) { _ in
      XCTFail("Stop reuses the exact last preview"); return []
    })
  }

  func testStopOnEmptyAndSubPreviewLengthAudio() throws {
    var segments = PhoneDictationSegments(sampleRate: 16_000)
    for pass in [PhoneDictationSegments.Pass.preview, .finish] {
      XCTAssertNil(segments.nextChunk(available: 0, pass: pass) { _ in XCTFail("No audio"); return [] })
    }
    XCTAssertNil(segments.nextChunk(available: 1, pass: .preview) { _ in XCTFail("Too early"); return [] })
    let chunk = try XCTUnwrap(segments.nextChunk(available: 1, pass: .finish) { _ in [0.5] })
    segments.accept("Hi.", for: chunk)
    XCTAssertEqual(segments.text, "Hi.")
  }

  private func markers(in chunk: PhoneDictationSegments.Chunk) -> String {
    chunk.samples.compactMap { $0 == 0 ? nil : String(Int($0)) }.joined(separator: " ")
  }
}
