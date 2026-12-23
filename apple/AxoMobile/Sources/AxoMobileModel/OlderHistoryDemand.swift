/// One upward gesture can ask for one earlier page. Layout, a fast response, or the rest of
/// that gesture's deceleration cannot spend the same intent again. Explicit button taps are
/// independent of this automatic prefetch gate.
public struct OlderHistoryDemand: Sendable {
  private var eligible = false
  private var previousOffset = 0.0

  public init() {}

  public mutating func beganDragging(at offset: Double) {
    previousOffset = offset
    eligible = true
  }

  public mutating func scrolled(to offset: Double, viewport: Double, readerScrolling: Bool, hasOlder: Bool) -> Bool {
    guard readerScrolling else { return false }
    let movingEarlier = offset < previousOffset
    previousOffset = offset
    guard eligible, movingEarlier, offset < viewport, hasOlder else { return false }
    eligible = false
    return true
  }
}
