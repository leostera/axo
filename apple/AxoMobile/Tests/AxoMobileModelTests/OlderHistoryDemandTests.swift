import XCTest
@testable import AxoMobileModel

final class OlderHistoryDemandTests: XCTestCase {
  func testLayoutAndInitialDisplayNeverAskForHistory() {
    var demand = OlderHistoryDemand()
    XCTAssertFalse(demand.scrolled(to: 0, viewport: 800, readingEarlier: false, hasOlder: true))
    XCTAssertFalse(demand.scrolled(to: -1, viewport: 800, readingEarlier: true, hasOlder: true))
  }

  func testOneGestureCanOnlyReadOnePageEvenWhenResponsesAreImmediate() {
    var demand = OlderHistoryDemand()
    demand.beganDragging(at: 900, hasOlder: true)
    XCTAssertFalse(demand.scrolled(to: 850, viewport: 800, readingEarlier: true, hasOlder: true))
    XCTAssertTrue(demand.scrolled(to: 790, viewport: 800, readingEarlier: true, hasOlder: true))
    for offset in stride(from: 780, through: -40, by: -20) {
      XCTAssertFalse(demand.scrolled(to: Double(offset), viewport: 800, readingEarlier: true, hasOlder: true),
        "Neither deceleration nor a loaded response rearms the same gesture")
    }
  }

  func testANewGestureCanAskForTheNextPage() {
    var demand = OlderHistoryDemand()
    for _ in 0..<3 {
      demand.beganDragging(at: 500, hasOlder: true)
      XCTAssertTrue(demand.scrolled(to: 450, viewport: 800, readingEarlier: true, hasOlder: true))
      XCTAssertFalse(demand.scrolled(to: 400, viewport: 800, readingEarlier: true, hasOlder: true))
    }
  }

  func testMovingTowardNewerMessagesDoesNotSpendTheGesture() {
    var demand = OlderHistoryDemand()
    demand.beganDragging(at: 100, hasOlder: true)
    XCTAssertFalse(demand.scrolled(to: 150, viewport: 800, readingEarlier: false, hasOlder: true))
    XCTAssertFalse(demand.scrolled(to: 150, viewport: 800, readingEarlier: true, hasOlder: true))
    XCTAssertTrue(demand.scrolled(to: 140, viewport: 800, readingEarlier: true, hasOlder: true))
  }

  func testProgrammaticAnchorCorrectionCannotCreateOrConsumeDemand() {
    var demand = OlderHistoryDemand()
    demand.beganDragging(at: 500, hasOlder: true)
    XCTAssertFalse(demand.scrolled(to: 100, viewport: 800, readingEarlier: false, hasOlder: true))
    XCTAssertFalse(demand.scrolled(to: 600, viewport: 800, readingEarlier: true, hasOlder: true))
    XCTAssertTrue(demand.scrolled(to: 550, viewport: 800, readingEarlier: true, hasOlder: true))
  }

  func testAnExhaustedOrLoadingPageCannotBeRequested() {
    var demand = OlderHistoryDemand()
    demand.beganDragging(at: 500, hasOlder: true)
    XCTAssertFalse(demand.scrolled(to: 450, viewport: 800, readingEarlier: true, hasOlder: false))
    XCTAssertTrue(demand.scrolled(to: 400, viewport: 800, readingEarlier: true, hasOlder: true))
  }

  func testAGestureBegunWhileLoadingCannotQueueAnotherPageBehindTheResponse() {
    var demand = OlderHistoryDemand()
    demand.beganDragging(at: 500, hasOlder: false)
    XCTAssertFalse(demand.scrolled(to: 450, viewport: 800, readingEarlier: true, hasOlder: false))
    XCTAssertFalse(demand.scrolled(to: 400, viewport: 800, readingEarlier: true, hasOlder: true))
    demand.beganDragging(at: 400, hasOlder: true)
    XCTAssertTrue(demand.scrolled(to: 350, viewport: 800, readingEarlier: true, hasOlder: true))
  }

  func testSwitchingChatsClearsTheOldGesture() {
    var demand = OlderHistoryDemand()
    demand.beganDragging(at: 500, hasOlder: true)
    demand = OlderHistoryDemand()
    XCTAssertFalse(demand.scrolled(to: 450, viewport: 800, readingEarlier: true, hasOlder: true))
  }
}
