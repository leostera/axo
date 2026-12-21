import AxoProtocol
import Foundation
import XCTest

@testable import AxoMobileModel

/// Opt in with AXO_FEED_BENCH_OUTPUT and the provenance variables below, then run
/// `swift test -c release --filter ConversationFeedPerformanceTests`.
/// Measures feed reconciliation, not transcript parsing, UIKit, persistence or iPhone frames.
@MainActor
final class ConversationFeedPerformanceTests: XCTestCase {
  private enum Operation: String, CaseIterable {
    case unchangedUpdate, singleReplyUpdate
  }

  @MainActor
  private struct Fixture {
    let feed = ConversationFeed(ticks: false)
    let initial: ChatTranscript
    let updates: [ChatTranscript]
    let identities: [ObjectIdentifier]

    init(heldRows: Int, updates: Int) {
      // All records, JSON/Markdown parsing and snapshots are prepared before timing.
      let records = (1..<heldRows).map { index in
        piRecord(Int64(index), message: #"{"role":"user","content":"Held message \#(index)"}"#)
      }
      var transcript = ChatTranscript(records: records)
      transcript.settle(working: true)
      var versions: [ChatTranscript] = []
      for index in 0...updates {
        transcript.progress(slot: "message", snapshot: jsonValue(
          #"{"message":{"role":"assistant","timestamp":1792810292069,"content":[{"type":"text","text":"A short streaming reply with stable row identity, snapshot \#(index)."}]}}"#))
        versions.append(transcript)
      }
      initial = versions[0]
      self.updates = Array(versions.dropFirst())
      feed.update(transcript: initial, pending: [])
      feed.opened()
      identities = feed.items.map(ObjectIdentifier.init)
    }
  }

  func testHeldRowUpdateTimings() throws {
    let environment = ProcessInfo.processInfo.environment
    guard let path = environment["AXO_FEED_BENCH_OUTPUT"] else {
      throw XCTSkip("Set AXO_FEED_BENCH_OUTPUT to opt into repeated held-row timing")
    }
    let variant = try XCTUnwrap(environment["AXO_FEED_BENCH_VARIANT"])
    XCTAssertTrue(["baseline", "candidate"].contains(variant))
    let sizes = [50, 1_000, 10_000]
    let warmups = 2
    let repetitions = 7
    var points: [[String: Any]] = []
    let output = URL(fileURLWithPath: path)
    let provenance: [String: Any] = [
      "headCommit": try XCTUnwrap(environment["AXO_FEED_BENCH_HEAD"]),
      "dirty": true,
      "feedSourceGitBlob": try XCTUnwrap(environment["AXO_FEED_BENCH_SOURCE_BLOB"]),
      "benchmarkSourceGitBlob": try XCTUnwrap(environment["AXO_FEED_BENCH_HARNESS_BLOB"]),
      "toolchain": try XCTUnwrap(environment["AXO_FEED_BENCH_TOOLCHAIN"]),
      "machine": try XCTUnwrap(environment["AXO_FEED_BENCH_MACHINE"]),
      "loadBeforeRun": try XCTUnwrap(environment["AXO_FEED_BENCH_LOAD"]),
      "operatingSystem": ProcessInfo.processInfo.operatingSystemVersionString,
      "activeProcessorCount": ProcessInfo.processInfo.activeProcessorCount,
    ]
    let notes = [
      "Baseline feed implementation is exactly 160878daf17f805683c6c9648c3b50f79fa40b9a, git blob ec685eccb4d83925e00f53ce0cd9c415a4b129b7.",
      "Shared perf-ios-scale worktree includes other agents' uncommitted directory/index/UI changes; HEAD alone does not identify the tested tree. Feed and harness blobs identify this comparison.",
      "Candidate is an uncommitted draft changing only the kept-row removal decision in ConversationFeed.keep; this benchmark is not a release-commit test.",
      "DraftTextStore scheduling, atomic archive format, write-before-return behavior and credentials are unchanged and unmeasured.",
      "Each point has exactly heldRows items: heldRows-1 recorded user messages and one live reply; this is NOT 10k account sessions or 1k projects.",
      "Fixture creation, transcript parsing/progress, initial feed population/open, two warmups, assertions and JSON output are outside the timed region.",
      "Each raw sample times one on-screen feed.update with ticks disabled and no UIKit callback, using ContinuousClock. Full feed rebuild is included, not only keep.",
      "Release SwiftPM host-Mac microbenchmark; not iPhone frame latency, UI diffing, persistence durability or end-to-end throughput. Seven samples cannot establish production tail latency.",
    ]
    func save() throws {
      let result: [String: Any] = [
        "schemaVersion": 1,
        "generatedAt": ISO8601DateFormatter().string(from: .now),
        "question": "Does eliminating kept.contains identity scans reduce a 10k-held-row feed update without changing row identity, order or lookup?",
        "variant": variant,
        "configuration": _isDebugAssertConfiguration() ? "SwiftPM debug" : "SwiftPM release",
        "provenance": provenance,
        "warmupsPerPoint": warmups,
        "repetitionsPerPoint": repetitions,
        "clock": "ContinuousClock monotonic wall time",
        "notes": notes,
        "points": points,
      ]
      let data = try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
      try data.write(to: output, options: .atomic)
    }

    for size in sizes {
      for operation in Operation.allCases {
        let fixture = Fixture(heldRows: size, updates: warmups + repetitions)
        XCTAssertEqual(fixture.feed.items.count, size)
        var samples: [Double] = []
        for iteration in 0..<(warmups + repetitions) {
          let transcript = operation == .unchangedUpdate ? fixture.initial : fixture.updates[iteration]
          let start = ContinuousClock.now
          fixture.feed.update(transcript: transcript, pending: [])
          let elapsed = start.duration(to: .now).components
          if iteration >= warmups {
            samples.append(Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)
          }
          // Validate every sample, but never include assertions in the timing.
          XCTAssertEqual(fixture.feed.items.map(ObjectIdentifier.init), fixture.identities)
          XCTAssertTrue(fixture.feed.items.allSatisfy { fixture.feed.item($0.id) === $0 })
          guard case .message(let last) = fixture.feed.items.last?.row else { return XCTFail("Live reply is missing") }
          XCTAssertEqual(last.message.text, transcript.live.first?.text)
        }
        points.append([
          "operation": operation.rawValue, "heldRows": size, "samplesMS": samples,
          "validatedUpdates": warmups + repetitions, "errors": 0,
          "identityOrderAndLookupPreserved": true,
        ])
        try save()
        print("FEED_RESULT \(variant) \(operation.rawValue) heldRows=\(size) samplesMS=\(samples)")
      }
    }
  }
}
