import Foundation

/// Converted mono PCM for one phone dictation. Indices always count from the start of capture,
/// even after settled pages are freed. A slow recognizer can fall behind by at most ten minutes.
public struct PhoneDictationAudio: Sendable {
  private let pageSize: Int  // One second, allocated only as audio arrives.
  private var pages: [[Float]] = []
  private var firstPage = 0
  public private(set) var count = 0
  public var isAtLimit: Bool { count == limit }
  private var limit: Int { pageSize * 600 }

  public init(sampleRate: Int) {
    precondition(sampleRate > 0)
    pageSize = sampleRate
  }

  public mutating func append(_ input: UnsafeBufferPointer<Float>) {
    var remaining = input.prefix(limit - count)
    while !remaining.isEmpty {
      let offset = count % pageSize
      if offset == 0 {
        pages.append([])
        pages[pages.count - 1].reserveCapacity(pageSize)
      }
      let n = min(pageSize - offset, remaining.count)
      pages[pages.count - 1].append(contentsOf: remaining.prefix(n))
      remaining = remaining.dropFirst(n)
      count += n
    }
  }

  /// Copy only the requested decoder window. No inference can pin the tap's backing storage.
  public func snapshot(_ range: Range<Int>) -> [Float] {
    precondition(range.lowerBound >= firstPage * pageSize && range.upperBound <= count)
    precondition(range.count <= PhoneDictationSegments.windowSeconds * pageSize)
    var copy: [Float] = []
    copy.reserveCapacity(range.count)
    var start = range.lowerBound
    while start < range.upperBound {
      let page = pages[start / pageSize - firstPage]
      let offset = start % pageSize
      let n = min(page.count - offset, range.upperBound - start)
      copy.append(contentsOf: page[offset..<(offset + n)])
      start += n
    }
    return copy
  }

  public mutating func discardSettled(before sample: Int) {
    precondition(sample >= firstPage * pageSize && sample <= count)
    let nextPage = sample / pageSize
    pages.removeFirst(nextPage - firstPage)
    firstPage = nextPage
  }
}

/// The offline recognizer revises only the open segment. Once a segment settles, neither
/// previews nor finalization read its samples again. There is no text-based deduplication:
/// two identical words spoken across a boundary are two words.
public struct PhoneDictationSegments: Sendable {
  public enum Pass { case preview, finish }

  public struct Chunk: Sendable {
    public let samples: [Float]
    let range: Range<Int>
    let settles: Bool
  }

  fileprivate static let windowSeconds = 12
  private let rate: Int
  private var decodedThrough = 0
  public private(set) var settledThrough = 0
  public private(set) var heard = HeardText()
  public var text: String { heard.settled + heard.tentative }

  public init(sampleRate: Int) {
    precondition(sampleRate > 0)
    rate = sampleRate
  }

  public func nextChunk(available: Int, pass: Pass, snapshot: (Range<Int>) -> [Float]) -> Chunk? {
    // An exact preview is already the final decode if Stop arrived with no new samples.
    guard available > decodedThrough else { return nil }
    let windowEnd = settledThrough + Self.windowSeconds * rate
    if available > windowEnd || (available == windowEnd && pass == .preview) {
      var samples = snapshot(settledThrough..<windowEnd)
      let cut = quietCut(in: samples)
      samples.removeLast(samples.count - cut)
      return Chunk(samples: samples, range: settledThrough..<(settledThrough + cut), settles: true)
    }

    // Leave the boundary-search region uncommitted (and unpreviewed): settling at a pause
    // must never move the displayed transcript back behind the last preview's audio.
    let end = pass == .finish ? available : min(available, windowEnd - 2 * rate)
    let stride = (decodedThrough == 0 ? 2 : 4) * rate
    guard pass == .finish || end - decodedThrough >= stride else { return nil }
    let range = settledThrough..<end
    return Chunk(samples: snapshot(range), range: range, settles: pass == .finish)
  }

  /// Choose the middle of the lowest-energy 100 ms in the last two seconds. Pauses win
  /// when present; continuous speech still makes bounded forward progress.
  private func quietCut(in samples: [Float]) -> Int {
    let width = max(1, rate / 10)
    let first = samples.count - 2 * rate
    var cut = samples.count
    var lowest = Float.infinity
    for start in stride(from: first, through: samples.count - width, by: width) {
      let energy = samples[start..<(start + width)].reduce(Float.zero) { $0 + $1 * $1 }
      if energy < lowest {
        lowest = energy
        cut = start + (width + 1) / 2
      }
    }
    return cut
  }

  public mutating func accept(_ text: String, for chunk: Chunk) {
    precondition(chunk.range.lowerBound == settledThrough && chunk.range.upperBound > decodedThrough)
    let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let separator = heard.settled.isEmpty || words.isEmpty ? "" : " "
    heard.tentative = separator + words
    decodedThrough = chunk.range.upperBound
    if chunk.settles {
      heard.settled += heard.tentative
      heard.tentative = ""
      settledThrough = decodedThrough
    }
  }
}
