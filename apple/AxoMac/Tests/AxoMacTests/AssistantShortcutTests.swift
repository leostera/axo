import Carbon.HIToolbox
import CoreGraphics
import IOKit.hidsystem
import XCTest

@testable import AxoMac

final class AssistantShortcutTests: XCTestCase {
  private let press = AssistantKeyHold.Event.flags(code: kVK_RightOption, flags: .maskAlternate)
  private let release = AssistantKeyHold.Event.flags(code: kVK_RightOption, flags: [])

  func testOnlyALongSoloPressSendsOnRelease() {
    var hold = AssistantKeyHold()
    XCTAssertEqual(hold.handle(press, key: .rightOption), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption), .disarm)
    XCTAssertNil(hold.handle(.held, key: .rightOption))
    XCTAssertEqual(hold.handle(press, key: .rightOption), .arm)
    XCTAssertEqual(hold.handle(.held, key: .rightOption), .begin)
    XCTAssertNil(hold.handle(press, key: .rightOption))
    XCTAssertEqual(hold.handle(release, key: .rightOption), .send)
    XCTAssertNil(hold.handle(release, key: .rightOption))
  }

  func testEachKeyRequiresItsOwnSideAndFamily() {
    for key in AssistantTalkKey.allCases {
      guard let binding = key.binding else { continue }
      var hold = AssistantKeyHold()
      let down = AssistantKeyHold.Event.flags(code: binding.code, flags: [binding.flag, .maskAlphaShift])
      for other in AssistantTalkKey.allCases where other != key {
        XCTAssertNil(hold.handle(down, key: other))
      }
      XCTAssertEqual(hold.handle(down, key: key), .arm)
      XCTAssertEqual(hold.handle(.held, key: key), .begin)
      XCTAssertEqual(hold.handle(.flags(code: binding.code, flags: .maskAlphaShift), key: key), .send)
    }
  }

  func testChordsNeverStartOrSubmitDictation() {
    var hold = AssistantKeyHold()
    let withShift = AssistantKeyHold.Event.flags(code: kVK_RightOption, flags: [.maskAlternate, .maskShift])
    let bothOptions = AssistantKeyHold.Event.flags(code: kVK_RightOption, flags: [
      .maskAlternate, CGEventFlags(rawValue: UInt64(NX_DEVICELALTKEYMASK))
    ])
    XCTAssertNil(hold.handle(withShift, key: .rightOption))
    XCTAssertNil(hold.handle(bothOptions, key: .rightOption))
    for interruption in [AssistantKeyHold.Event.interrupt, withShift, bothOptions,
                         .flags(code: kVK_Shift, flags: [.maskAlternate, .maskShift])] {
      XCTAssertEqual(hold.handle(press, key: .rightOption), .arm)
      XCTAssertEqual(hold.handle(.held, key: .rightOption), .begin)
      XCTAssertEqual(hold.handle(interruption, key: .rightOption), .cancel)
      XCTAssertNil(hold.handle(release, key: .rightOption))
    }
  }

  func testEscapeOrLostFocusDuringHoldDelayCannotSend() {
    var hold = AssistantKeyHold()
    XCTAssertEqual(hold.handle(press, key: .rightOption), .arm)
    XCTAssertEqual(hold.handle(.interrupt, key: .rightOption), .disarm)
    XCTAssertNil(hold.handle(.held, key: .rightOption))
    XCTAssertNil(hold.handle(release, key: .rightOption))
  }
}
