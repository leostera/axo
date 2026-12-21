import UIKit
import XCTest

final class AxoMobileSidebarIndicatorTests: XCTestCase {
  private struct Marker {
    let bounds: CGRect
    let pixels: Data
    let rowWidth: CGFloat
  }

  /// Unread blue and request red are distinct from both the title and the neutral background.
  /// Read only their pixels so text antialiasing cannot be mistaken for spinner movement.
  @MainActor
  private func marker(_ row: XCUIElement, red: Bool = false) throws -> Marker {
    let image = try XCTUnwrap(UIImage(data: row.screenshot().pngRepresentation)?.cgImage)
    let colorSpace = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
    let context = try XCTUnwrap(CGContext(data: nil, width: image.width, height: image.height,
      bitsPerComponent: 8, bytesPerRow: image.width * 4, space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue))
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    let bytes = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
    var bounds = CGRect.null
    var pixels = Data()
    // Session logos/emoji can contain red or blue too. Only the trailing status slot
    // belongs to this assertion; the leading navigation icon is deliberately independent.
    let statusStart = Int(CGFloat(image.width) * 0.8)
    for y in 0..<image.height {
      for x in statusStart..<image.width {
        let index = (y * image.width + x) * 4
        let r = Int(bytes[index]), g = Int(bytes[index + 1]), b = Int(bytes[index + 2])
        guard red ? (r > g + 30 && r > b + 30) : (b > r + 30 && b > g + 15) else { continue }
        bounds = bounds.union(CGRect(x: x, y: y, width: 1, height: 1))
        pixels.append(bytes[index + (red ? 2 : 0)])
      }
    }
    let scale = row.frame.width / CGFloat(image.width)
    let points = bounds.applying(CGAffineTransform(scaleX: scale, y: scale))
    XCTAssertFalse(bounds.isNull, red ? "A request turns the marker red" : "An unread chat has a blue marker")
    XCTAssertGreaterThan(points.minX, row.frame.width * 0.8, "The marker replaces the trailing time")
    XCTAssertLessThan(points.width, 25, "The row has one marker")
    return Marker(bounds: points, pixels: pixels, rowWidth: row.frame.width)
  }

  @MainActor
  func testWorkingSpinnerStaysWithItsConversationAfterPinningAnotherRow() throws {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_MENU": "1", "AXO_PHONE_PREVIEW_UNSEEN": "1"]
    app.launch()
    let working = app.buttons["Ship the remote Workbench"]
    XCTAssertTrue(working.waitForExistence(timeout: 15))
    XCTAssertTrue((working.value as? String)?.contains("Working") == true)
    let original = try marker(working)
    let other = app.buttons["Plan the week"]
    let idle = try marker(other)
    XCTAssertGreaterThan(original.bounds.width, idle.bounds.width, "The working spinner replaces the unread dot")
    Snapshots.save(working.screenshot().pngRepresentation, named: "sidebar-working-indicator-before")
    var changed = false
    for _ in 0..<5 {
      if try marker(working).pixels != original.pixels { changed = true; break }
    }
    XCTAssertTrue(changed, "The working marker spins while the agent is busy")

    let originalY = working.frame.minY
    other.press(forDuration: 0.8)
    let pin = app.buttons["Pin to the top"]
    XCTAssertTrue(pin.waitForExistence(timeout: 5))
    pin.tapWhereItIs()
    let moved = NSPredicate { _, _ in working.frame.minY > originalY + 10 }
    XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: moved, object: app)], timeout: 5), .completed)
    XCTAssertTrue((working.value as? String)?.contains("Working") == true)
    XCTAssertFalse((other.value as? String)?.contains("Working") == true)
    Snapshots.save(working.screenshot().pngRepresentation, named: "sidebar-working-indicator-after-pin")
    let after = try marker(working)
    XCTAssertEqual(after.rowWidth - after.bounds.midX, original.rowWidth - original.bounds.midX, accuracy: 2)
    XCTAssertEqual(after.bounds.midY, original.bounds.midY, accuracy: 2)
    XCTAssertEqual(after.bounds.width, original.bounds.width, accuracy: 3)
    XCTAssertEqual(try marker(other).bounds.width, idle.bounds.width, accuracy: 1)
  }

  @MainActor
  func testOutstandingRequestTurnsTheWorkingSpinnerRed() throws {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment = ["AXO_PHONE_PREVIEW": "1", "AXO_PHONE_PREVIEW_MENU": "1",
                             "AXO_PHONE_PREVIEW_CHAT": "1", "AXO_PHONE_PREVIEW_LIVE": "elicitation"]
    app.launch()
    let working = app.buttons["Ship the remote Workbench"]
    let requested = NSPredicate(format: "value CONTAINS %@", "Needs your attention")
    XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: requested, object: working)], timeout: 20), .completed)
    let request = try marker(working, red: true)
    XCTAssertGreaterThan(request.bounds.width, 8.5, "A pending question keeps the background spinner")
  }
}
