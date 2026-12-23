import UIKit
import XCTest

final class AxoMobileSystemEventTests: XCTestCase {
  @MainActor func testAlivePillsInLightAppearance() throws { try verify("light") }
  @MainActor func testAlivePillsInDarkAppearance() throws { try verify("dark") }

  @MainActor private func verify(_ appearance: String) throws {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_CHAT": "2", "AXO_PHONE_PREVIEW_ALIVE": "1"]
    app.launchArguments = ["-appearance", appearance]
    app.launch()
    let list = app.collectionViews["conversation-list"]
    XCTAssertTrue(list.waitForExistence(timeout: 20))
    let human = app.otherElements["human-message-e1"]
    let mail = app.buttons["system-event-toggle-e2"]
    for _ in 0..<3 where !mail.exists || !human.exists { list.swipeDown() }
    XCTAssertTrue(mail.waitForExistence(timeout: 10))
    XCTAssertEqual(mail.value as? String, "Collapsed")
    XCTAssertTrue(mail.label.contains("Clankmail: You got mail!"))
    XCTAssertTrue(mail.label.contains("leo@clank.im"))
    XCTAssertFalse(app.buttons["system-event-copy-e2"].exists)
    XCTAssertFalse(app.otherElements["human-message-e2"].exists)
    let humanElement = human.exists ? human : app.descendants(matching: .any)["human-message-e1"]
    XCTAssertTrue(humanElement.exists)
    XCTAssertTrue(try blueFill(in: humanElement.frame, app: app), "The normal human message keeps its blue bubble")
    XCTAssertFalse(try blueFill(in: mail.frame, app: app), "Mail uses its sky category tint, not a human bubble")
    let row = app.cells["conversation-row-e2"]
    let before = row.frame.minY
    mail.tapWhereItIs()
    XCTAssertEqual(mail.value as? String, "Expanded")
    XCTAssertTrue(app.buttons["system-event-copy-e2"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["system-event-open-e2"].exists)
    XCTAssertTrue(app.descendants(matching: .any)["system-event-payload-e2"].exists)
    XCTAssertTrue(app.staticTexts["Mail delivery for Leo."].exists)
    XCTAssertLessThan(abs(row.frame.minY - before), 3, "Expansion holds the tapped row instead of jumping the list")
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "alive-event-expanded-\(appearance)"
    shot.lifetime = .keepAlways
    add(shot)
    mail.tapWhereItIs()
    XCTAssertEqual(mail.value as? String, "Collapsed")
    XCTAssertFalse(app.buttons["system-event-copy-e2"].exists)
    XCTAssertTrue(humanElement.exists)
    for (id, title) in [("e3", "Message from 🧭 Axo Coordinator"), ("e4", "SEP-3415 Alignment finished"),
      ("e5", "Timer: Deployment"), ("e6", "Linear: Build ready")] {
      let pill = app.buttons["system-event-toggle-\(id)"]
      for _ in 0..<3 where !pill.exists { list.swipeUp() }
      XCTAssertTrue(pill.exists)
      XCTAssertTrue(pill.label.contains(title), pill.label)
      XCTAssertEqual(pill.value as? String, "Collapsed")
      XCTAssertFalse(app.otherElements["human-message-\(id)"].exists)
    }
  }

  /// Screenshot evidence of the existing blue bubble, not just an accessibility label claiming it.
  @MainActor private func blueFill(in frame: CGRect, app: XCUIApplication) throws -> Bool {
    let image = try XCTUnwrap(app.screenshot().image.cgImage)
    let scale = CGFloat(image.width) / app.frame.width
    let crop = frame.insetBy(dx: 3, dy: 3).applying(CGAffineTransform(scaleX: scale, y: scale))
    let clipped = try XCTUnwrap(image.cropping(to: crop))
    let width = clipped.width, height = clipped.height
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    let blue = pixels.withUnsafeMutableBytes { data -> Int in
      guard let context = CGContext(data: data.baseAddress, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
      context.draw(clipped, in: CGRect(x: 0, y: 0, width: width, height: height))
      let bytes = data.bindMemory(to: UInt8.self)
      return stride(from: 0, to: bytes.count, by: 4).reduce(0) { count, i in
        let r = Int(bytes[i]), g = Int(bytes[i + 1]), b = Int(bytes[i + 2])
        return count + (b > r + 25 && b > g + 15 ? 1 : 0)
      }
    }
    // A few blue glyphs/icons are not a filled human bubble; require a substantial surface.
    return Double(blue) / Double(width * height) > 0.25
  }
}
