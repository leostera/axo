import WebKit
import XCTest
@testable import AxoMobileModel

/// Exercise the phone's actual iframe document in WebKit, not a mock JS evaluator.
@MainActor
final class WidgetDocumentTests: XCTestCase {
  func testLiveEnvironmentInAnOpaqueFrame() async throws {
    let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 320), configuration: {
      let configuration = WKWebViewConfiguration()
      configuration.websiteDataStore = .nonPersistent()
      return configuration
    }())
    let initial = expectation(description: "Widget started with the app's light appearance")
    let update = expectation(description: "Widget received dark appearance and reduced motion without reload")
    let receiver = Probe { value in
      XCTAssertEqual(value["version"] as? Int, 1)
      XCTAssertEqual(value["isolated"] as? Bool, true)
      if value["colorScheme"] as? String == "dark" {
        XCTAssertEqual(value["reducedMotion"] as? Bool, true)
        update.fulfill()
      } else {
        XCTAssertEqual(value["colorScheme"] as? String, "light")
        XCTAssertEqual(value["reducedMotion"] as? Bool, false)
        initial.fulfill()
      }
    }
    let scripts = view.configuration.userContentController
    scripts.add(receiver, contentWorld: .defaultClient, name: "probe")
    scripts.addUserScript(WKUserScript(source: "addEventListener('message', e => { if(e.data?.probe) webkit.messageHandlers.probe.postMessage(e.data.probe) });", injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))
    let html = """
    <script>
    function report() {
      let isolated=false;
      try { parent.document.body } catch { isolated=true }
      parent.postMessage({probe:{...window.axoWidget.environment, isolated}}, '*');
    }
    report(); addEventListener('axo:environment', report);
    </script>
    """
    view.loadHTMLString(WidgetEnvironment(dark: false, reducedMotion: false).document(html: html), baseURL: nil)
    await fulfillment(of: [initial], timeout: 10)
    _ = try await view.evaluateJavaScript(WidgetEnvironment(dark: true, reducedMotion: true).updateScript + "; true")
    await fulfillment(of: [update], timeout: 10)
  }

  private final class Probe: NSObject, WKScriptMessageHandler {
    let report: ([String: Any]) -> Void
    init(report: @escaping ([String: Any]) -> Void) { self.report = report }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      if message.frameInfo.isMainFrame, let value = message.body as? [String: Any] { report(value) }
    }
  }
}
