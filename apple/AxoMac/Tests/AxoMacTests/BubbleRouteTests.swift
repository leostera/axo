import AxoProtocol
import XCTest
@testable import AxoMac

final class BubbleRouteTests: XCTestCase {
  private var catalog: [TerminalSession] {
    [TerminalSession(id: 1, folder: "/src/axo", shells: [], name: "Design review"),
     TerminalSession(id: 2, folder: "/src/axo", shells: [], name: "Design review follow-up"),
     TerminalSession(id: 3, folder: "/src/site", shells: [], manualName: "Café menu")]
  }

  func testOpenCommandsUseWholeWordsAndPreferExactTitles() {
    for text in ["Open Design Review.", "Bring up the session about the design review.", "resume my design review session"] {
      XCTAssertEqual(BubbleRoute(text, sessions: catalog).destination, .open(1), text)
    }
    XCTAssertEqual(BubbleRoute("Show me cafe", sessions: catalog).destination, .open(3))
    XCTAssertEqual(BubbleRoute("go to site", sessions: catalog).destination, .open(3))
  }

  func testNeverGuessBetweenCandidatesOrOnEmptySpeech() {
    for text in ["open design", "axo"] {
      let result = BubbleRoute(text, sessions: catalog)
      XCTAssertEqual(result.matches, [1, 2])
      XCTAssertEqual(result.destination, .choose)
    }
    for text in ["", "…", "open", "open missing project"] {
      XCTAssertEqual(BubbleRoute(text, sessions: catalog).destination, .choose)
    }
    let duplicate = TerminalSession(id: 4, folder: "/src/other", shells: [], name: "Design review")
    XCTAssertEqual(BubbleRoute("Design review", sessions: catalog + [duplicate]).destination, .choose)
  }

  func testNewTasksKeepDraftsIncludingCodeAndPunctuation() {
    let request = "Explain foo(x) + bar!"
    for text in [request, "New session: " + request, "Start a new chat, " + request] {
      let result = BubbleRoute(text, sessions: catalog)
      XCTAssertEqual(result.destination, .create)
      XCTAssertEqual(result.draft, request)
    }
    XCTAssertEqual(BubbleRoute("new session", sessions: catalog).destination, .create)
    XCTAssertEqual(BubbleRoute("New chat.", sessions: catalog).draft, "")
  }

  @MainActor func testDropAndPickerStayWithinSecondaryDisplay() {
    let screen = CGRect(x: -1380, y: 30, width: 1380, height: 880)
    for point in [CGPoint(x: -1380, y: 30), CGPoint(x: -1, y: 909)] {
      let center = FloatingAxoWorld.bounded(point, diameter: 68, in: screen)
      let face = CGRect(x: center.x - 34, y: center.y - 34, width: 68, height: 68)
      let panel = BubbleWindows.pickerFrame(at: center, in: screen)
      XCTAssertTrue(screen.contains(panel))
      XCTAssertTrue(screen.contains(face))
      XCTAssertFalse(face.intersects(panel))
    }
  }
}
