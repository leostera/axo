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
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(0)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(80)), .disarm)
    XCTAssertNil(hold.handle(.held, key: .rightOption, at: .milliseconds(220)))
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(900)), .arm)
    XCTAssertEqual(hold.handle(.held, key: .rightOption, at: .milliseconds(1_120)), .beginHold)
    XCTAssertNil(hold.handle(press, key: .rightOption, at: .milliseconds(1_200)))
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(1_500)), .sendHold)
    XCTAssertNil(hold.handle(release, key: .rightOption, at: .milliseconds(1_600)))
  }

  func testEachKeyRequiresItsOwnSideAndFamily() {
    for key in AssistantTalkKey.allCases {
      guard let binding = key.binding else { continue }
      var hold = AssistantKeyHold()
      let down = AssistantKeyHold.Event.flags(code: binding.code, flags: [binding.flag, .maskAlphaShift])
      for other in AssistantTalkKey.allCases where other != key {
        XCTAssertNil(hold.handle(down, key: other, at: .milliseconds(0)))
      }
      XCTAssertEqual(hold.handle(down, key: key, at: .milliseconds(0)), .arm)
      XCTAssertEqual(hold.handle(.held, key: key, at: .milliseconds(250)), .beginHold)
      XCTAssertEqual(
        hold.handle(.flags(code: binding.code, flags: .maskAlphaShift), key: key, at: .milliseconds(600)),
        .sendHold
      )
    }
  }

  func testChordsAndEscapeNeverStartOrSubmitHoldDictation() {
    var hold = AssistantKeyHold()
    let withShift = AssistantKeyHold.Event.flags(code: kVK_RightOption, flags: [.maskAlternate, .maskShift])
    let bothOptions = AssistantKeyHold.Event.flags(code: kVK_RightOption, flags: [
      .maskAlternate, CGEventFlags(rawValue: UInt64(NX_DEVICELALTKEYMASK))
    ])
    XCTAssertNil(hold.handle(withShift, key: .rightOption, at: .milliseconds(0)))
    XCTAssertNil(hold.handle(bothOptions, key: .rightOption, at: .milliseconds(10)))
    let interruptions: [AssistantKeyHold.Event] = [
      .interrupt,
      .escape,
      .nonModifierInput,
      withShift,
      bothOptions,
      .flags(code: kVK_Shift, flags: [.maskAlternate, .maskShift]),
    ]
    for (index, interruption) in interruptions.enumerated() {
      let base = index * 1_000
      XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(base)), .arm)
      XCTAssertEqual(hold.handle(.held, key: .rightOption, at: .milliseconds(base + 220)), .beginHold)
      XCTAssertEqual(hold.handle(interruption, key: .rightOption, at: .milliseconds(base + 300)), .cancelHold)
      XCTAssertNil(hold.handle(release, key: .rightOption, at: .milliseconds(base + 400)))
    }
  }

  func testEscapeOrLostFocusDuringHoldDelayCannotSend() {
    var hold = AssistantKeyHold()
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(0)), .arm)
    XCTAssertEqual(hold.handle(.escape, key: .rightOption, at: .milliseconds(50)), .disarm)
    XCTAssertNil(hold.handle(.held, key: .rightOption, at: .milliseconds(250)))
    XCTAssertNil(hold.handle(release, key: .rightOption, at: .milliseconds(300)))
  }

  func testCleanSoloDoubleTapTogglesOpenMic() {
    var hold = AssistantKeyHold()
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(0)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(80)), .disarm)
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(200)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(280)), .toggleOpenMic)
  }

  func testSlowDoubleTapDoesNotToggleOpenMic() {
    var hold = AssistantKeyHold()
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(0)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(80)), .disarm)
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(600)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(680)), .disarm)
  }

  func testTypingOrChordBetweenTapsPreventsFalseOpenMic() {
    var hold = AssistantKeyHold()
    // Tap 1, then press a regular key (e.g. typing or Option-Space), then Tap 2 quickly.
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(0)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(60)), .disarm)
    XCTAssertNil(hold.handle(.nonModifierInput, key: .rightOption, at: .milliseconds(120)))
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(160)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(220)), .disarm)

    // Option-Space chord during second tap never toggles open mic.
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(1_000)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(1_050)), .disarm)
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(1_150)), .arm)
    XCTAssertEqual(hold.handle(.nonModifierInput, key: .rightOption, at: .milliseconds(1_180)), .disarm)
    XCTAssertNil(hold.handle(release, key: .rightOption, at: .milliseconds(1_210)))
  }

  func testTapThenHoldEntersHoldToTalkInsteadOfOpenMic() {
    var hold = AssistantKeyHold()
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(0)), .arm)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(60)), .disarm)
    XCTAssertEqual(hold.handle(press, key: .rightOption, at: .milliseconds(150)), .arm)
    XCTAssertEqual(hold.handle(.held, key: .rightOption, at: .milliseconds(370)), .beginHold)
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(800)), .sendHold)
  }

  func testOpenMicSendsOnSoloTapAndCancelsOnEscapeOrSystemInterrupt() {
    var hold = AssistantKeyHold()

    // Normal clicking or typing in another app must NOT disturb open-mic listening.
    XCTAssertNil(hold.handle(.nonModifierInput, key: .rightOption, at: .milliseconds(100), openMicActive: true))

    // Option-Space chord while open-mic is active must NOT send or cancel.
    XCTAssertNil(hold.handle(press, key: .rightOption, at: .milliseconds(200), openMicActive: true))
    XCTAssertNil(hold.handle(.nonModifierInput, key: .rightOption, at: .milliseconds(240), openMicActive: true))
    XCTAssertNil(hold.handle(release, key: .rightOption, at: .milliseconds(280), openMicActive: true))

    // Option-Shift chord while open-mic is active must NOT send or cancel.
    let withShift = AssistantKeyHold.Event.flags(code: kVK_RightOption, flags: [.maskAlternate, .maskShift])
    XCTAssertNil(hold.handle(press, key: .rightOption, at: .milliseconds(300), openMicActive: true))
    XCTAssertNil(hold.handle(withShift, key: .rightOption, at: .milliseconds(330), openMicActive: true))
    XCTAssertNil(hold.handle(release, key: .rightOption, at: .milliseconds(360), openMicActive: true))

    // Clean solo Option tap sends open-mic.
    XCTAssertNil(hold.handle(press, key: .rightOption, at: .milliseconds(400), openMicActive: true))
    XCTAssertEqual(hold.handle(release, key: .rightOption, at: .milliseconds(460), openMicActive: true), .sendOpenMic)

    // Escape cancels open-mic immediately.
    XCTAssertEqual(hold.handle(.escape, key: .rightOption, at: .milliseconds(500), openMicActive: true), .cancelOpenMic)

    // Sleep / system interrupt cancels open-mic immediately.
    XCTAssertEqual(hold.handle(.interrupt, key: .rightOption, at: .milliseconds(600), openMicActive: true), .cancelOpenMic)

    // Disabling the key cancels active open-mic.
    XCTAssertEqual(hold.handle(.interrupt, key: .off, at: .milliseconds(700), openMicActive: true), .cancelOpenMic)
  }
}
