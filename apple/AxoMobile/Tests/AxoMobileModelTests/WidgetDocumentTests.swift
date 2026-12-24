import AxoProtocol
import WebKit
import XCTest
@testable import AxoMobileModel

/// Exercises both the pure MCP Apps `WidgetBridge` state machine and the real iframe document in WebKit.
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
    scripts.addUserScript(WKUserScript(
      source: "addEventListener('message', e => { if(e.data?.probe) webkit.messageHandlers.probe.postMessage(e.data.probe) });",
      injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))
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

  func testMcpAppFullProtocolLifecycleInWebKit() async throws {
    let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 320), configuration: {
      let configuration = WKWebViewConfiguration()
      configuration.websiteDataStore = .nonPersistent()
      return configuration
    }())

    let gotInit = expectation(description: "MCP App received ui/initialize response with hostContext")
    let gotToolInput = expectation(description: "MCP App received ui/notifications/tool-input")
    let gotToolResult = expectation(description: "MCP App received ui/notifications/tool-result")
    let gotPing = expectation(description: "MCP App received ping reply")
    let gotOpenLinkAllowed = expectation(description: "MCP App received open-link success")
    let gotOpenLinkBlocked = expectation(description: "MCP App received open-link error for javascript:")
    let gotHostContextChanged = expectation(description: "MCP App received host-context-changed on theme toggle")
    let gotResized = expectation(description: "Host received ui/notifications/size-changed")
    var openedURLs: [URL] = []
    var lastHeight: Int?

    let toolContext = WidgetToolContext(
      toolName: "mcpfs_call",
      arguments: .object([
        "server": .string("charts"),
        "tool": .string("render"),
        "arguments": .object(["metric": .string("dau")]),
      ]),
      result: .object([
        "content": .array([.object(["type": .string("text"), "text": .string("1234")])]),
        "structuredContent": .object(["dau": .number(1234)]),
        "isError": .bool(false),
      ])
    )
    let bridgeHandler = BridgeHost(
      view: view,
      bridge: WidgetBridge(
        environment: WidgetEnvironment(dark: true, reducedMotion: false),
        reservedHeight: 320,
        toolContext: toolContext,
        hostVersion: "1.0"
      ),
      onResize: { height in
        lastHeight = height
        if height == 480 { gotResized.fulfill() }
      },
      onOpen: { url in openedURLs.append(url) }
    )
    let probe = Probe { value in
      switch value["event"] as? String {
      case "init":
        XCTAssertEqual(value["protocolVersion"] as? String, "2026-01-26")
        XCTAssertEqual(value["theme"] as? String, "dark")
        XCTAssertEqual(value["platform"] as? String, "mobile")
        gotInit.fulfill()
      case "toolInput":
        XCTAssertEqual(value["metric"] as? String, "dau")
        gotToolInput.fulfill()
      case "toolResult":
        XCTAssertEqual(value["dau"] as? Int, 1234)
        gotToolResult.fulfill()
      case "ping":
        gotPing.fulfill()
      case "openAllowed":
        XCTAssertEqual(value["isError"] as? Bool, false)
        gotOpenLinkAllowed.fulfill()
      case "openBlocked":
        XCTAssertEqual(value["isError"] as? Bool, true)
        gotOpenLinkBlocked.fulfill()
      case "hostContextChanged":
        XCTAssertEqual(value["theme"] as? String, "light")
        gotHostContextChanged.fulfill()
      default:
        break
      }
    }

    let scripts = view.configuration.userContentController
    scripts.add(bridgeHandler, contentWorld: .defaultClient, name: "axo")
    scripts.add(probe, contentWorld: .defaultClient, name: "probe")
    scripts.addUserScript(WKUserScript(
      source: WidgetEnvironment.bridgeUserScript,
      injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))
    scripts.addUserScript(WKUserScript(
      source: "addEventListener('message', e => { if(e.data?.probe) webkit.messageHandlers.probe.postMessage(e.data.probe) });",
      injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))

    let html = """
    <script>
    addEventListener('message', event => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== '2.0') return;
      if (msg.id === 1 && msg.result) {
        parent.postMessage({
          probe: {
            event: 'init',
            protocolVersion: msg.result.protocolVersion,
            theme: msg.result.hostContext?.theme,
            platform: msg.result.hostContext?.platform
          }
        }, '*');
        parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
        parent.postMessage({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, '*');
        parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 480 } }, '*');
        parent.postMessage({ jsonrpc: '2.0', id: 3, method: 'ui/open-link', params: { url: 'https://example.com/report' } }, '*');
        parent.postMessage({ jsonrpc: '2.0', id: 4, method: 'ui/open-link', params: { url: 'javascript:alert(1)' } }, '*');
      } else if (msg.id === 2 && msg.result) {
        parent.postMessage({ probe: { event: 'ping' } }, '*');
      } else if (msg.id === 3 && msg.result) {
        parent.postMessage({ probe: { event: 'openAllowed', isError: Boolean(msg.result.isError) } }, '*');
      } else if (msg.id === 4 && msg.result) {
        parent.postMessage({ probe: { event: 'openBlocked', isError: Boolean(msg.result.isError) } }, '*');
      } else if (msg.method === 'ui/notifications/tool-input') {
        parent.postMessage({ probe: { event: 'toolInput', metric: msg.params?.arguments?.metric } }, '*');
      } else if (msg.method === 'ui/notifications/tool-result') {
        parent.postMessage({ probe: { event: 'toolResult', dau: msg.params?.structuredContent?.dau } }, '*');
      } else if (msg.method === 'ui/notifications/host-context-changed') {
        parent.postMessage({ probe: { event: 'hostContextChanged', theme: msg.params?.theme } }, '*');
      }
    });
    parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { appInfo: { name: 'Charts', version: '1' } } }, '*');
    </script>
    """

    let customCSP = WidgetCSP(connectDomains: ["https://api.charts.example"], resourceDomains: ["https://cdn.charts.example"])
    let doc = WidgetEnvironment(dark: true, reducedMotion: false).document(html: html, csp: customCSP, defaultAxoCSP: false)
    XCTAssertTrue(doc.contains("connect-src https://api.charts.example"))
    XCTAssertTrue(doc.contains("script-src 'unsafe-inline' https://cdn.charts.example"))
    XCTAssertFalse(doc.contains("cdn.jsdelivr.net"))

    view.loadHTMLString(doc, baseURL: nil)
    await fulfillment(
      of: [gotInit, gotToolInput, gotToolResult, gotPing, gotOpenLinkAllowed, gotOpenLinkBlocked, gotResized],
      timeout: 10
    )
    XCTAssertEqual(lastHeight, 480)
    XCTAssertEqual(openedURLs.map(\.absoluteString), ["https://example.com/report"])

    // Live host-context update delivers ui/notifications/host-context-changed without reload.
    _ = try await view.evaluateJavaScript(WidgetEnvironment(dark: false, reducedMotion: true).updateScript + "; true")
    await fulfillment(of: [gotHostContextChanged], timeout: 10)
  }

  func testSrcdocWidgetCannotNavigateItselfOffSrcdocEvenWithFrameDomains() async throws {
    let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 320), configuration: {
      let configuration = WKWebViewConfiguration()
      configuration.websiteDataStore = .nonPersistent()
      return configuration
    }())
    let sawSelfNavigation = expectation(description: "Saw widget self-navigation attempt")
    let sawNestedIframe = expectation(description: "Saw nested iframe navigation")
    var selfNavAllowed: Bool?
    var nestedAllowed: Bool?
    let csp = WidgetCSP(frameDomains: ["https://embed.example.com"])

    let nav = NavProbe(csp: csp) { url, allowed in
      if url == "https://embed.example.com/escape" {
        selfNavAllowed = allowed
        sawSelfNavigation.fulfill()
      } else if url == "https://embed.example.com/nested" {
        nestedAllowed = allowed
        sawNestedIframe.fulfill()
      }
    }
    view.navigationDelegate = nav
    let html = """
    <iframe src="https://embed.example.com/nested"></iframe>
    <script>
    setTimeout(() => { location.href = 'https://embed.example.com/escape'; }, 50);
    </script>
    """
    view.loadHTMLString(WidgetEnvironment(dark: false, reducedMotion: false).document(html: html, csp: csp, defaultAxoCSP: false), baseURL: nil)
    await fulfillment(of: [sawNestedIframe, sawSelfNavigation], timeout: 10)
    XCTAssertEqual(nestedAllowed, true, "Nested iframe matching frameDomains should be allowed")
    XCTAssertEqual(selfNavAllowed, false, "Direct srcdoc widget iframe MUST NOT navigate itself to a remote origin")
  }

  func testWidgetBridgeHandlesLegacyAndErrorCasesDirectly() {
    var bridge = WidgetBridge(
      environment: WidgetEnvironment(dark: false, reducedMotion: false),
      reservedHeight: 320
    )

    // Legacy resize & open work.
    let legacyResize = bridge.handle(.object(["axo": .string("size"), "height": .number(512)]))
    XCTAssertTrue(legacyResize.handled)
    XCTAssertEqual(legacyResize.resizedHeight, 512)

    let legacyOpen = bridge.handle(.object(["axo": .string("open"), "url": .string("https://axo.leostera.dev/docs")]))
    XCTAssertTrue(legacyOpen.handled)
    XCTAssertEqual(legacyOpen.openURL?.absoluteString, "https://axo.leostera.dev/docs")

    let legacyBadOpen = bridge.handle(.object(["axo": .string("open"), "url": .string("http://insecure.example")]))
    XCTAssertTrue(legacyBadOpen.handled)
    XCTAssertNil(legacyBadOpen.openURL)

    // Once MCP Apps size-changed is received, legacy ResizeObserver size updates do not clobber it.
    let mcpResize = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/size-changed"),
      "params": .object(["height": .number(640)]),
    ]))
    XCTAssertEqual(mcpResize.resizedHeight, 640)
    let ignoredLegacyResize = bridge.handle(.object(["axo": .string("size"), "height": .number(100)]))
    XCTAssertTrue(ignoredLegacyResize.handled)
    XCTAssertNil(ignoredLegacyResize.resizedHeight)

    // tools/call and unknown ui/* requests return JSON-RPC -32601.
    let toolCall = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .string("req-1"),
      "method": .string("tools/call"),
      "params": .object(["name": .string("danger")]),
    ]))
    XCTAssertEqual(toolCall.outboundMessages.first?["id"]?.stringValue, "req-1")
    XCTAssertEqual(toolCall.outboundMessages.first?["error"]?["code"]?.numberValue, -32_601)

    let unknownUI = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(9),
      "method": .string("ui/unknown-method"),
    ]))
    XCTAssertEqual(unknownUI.outboundMessages.first?["id"]?.numberValue, 9)
    XCTAssertEqual(unknownUI.outboundMessages.first?["error"]?["code"]?.numberValue, -32_601)

    // ui/notifications/initialized is one-shot (second call does not re-emit tool-input / tool-result).
    var oneShotBridge = WidgetBridge(
      environment: WidgetEnvironment(dark: false, reducedMotion: false, displayMode: .inline, availableDisplayModes: [.inline, .fullscreen]),
      reservedHeight: 320,
      toolContext: WidgetToolContext(
        toolName: "mcpfs_call",
        arguments: .object(["server": .string("charts"), "tool": .string("list")]),
        result: .object(["content": .array([]), "isError": .bool(false)])
      )
    )
    let firstInit = oneShotBridge.handle(.object(["jsonrpc": .string("2.0"), "method": .string("ui/notifications/initialized")]))
    XCTAssertEqual(firstInit.outboundMessages.count, 2)
    // mcpfs_call without inner `arguments` must NOT leak wrapper {server, tool} keys.
    XCTAssertEqual(firstInit.outboundMessages[0]["params"]?["arguments"], .object([:]))
    let secondInit = oneShotBridge.handle(.object(["jsonrpc": .string("2.0"), "method": .string("ui/notifications/initialized")]))
    XCTAssertTrue(secondInit.outboundMessages.isEmpty)

    // ui/request-display-mode respects availableDisplayModes.
    let modeReq = oneShotBridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(10),
      "method": .string("ui/request-display-mode"),
      "params": .object(["mode": .string("fullscreen")]),
    ]))
    XCTAssertEqual(modeReq.requestedDisplayMode, .fullscreen)
    XCTAssertEqual(modeReq.outboundMessages.first?["result"]?["mode"]?.stringValue, "fullscreen")
  }

  private final class Probe: NSObject, WKScriptMessageHandler {
    let report: ([String: Any]) -> Void
    init(report: @escaping ([String: Any]) -> Void) { self.report = report }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      if message.frameInfo.isMainFrame, let value = message.body as? [String: Any] { report(value) }
    }
  }

  private final class BridgeHost: NSObject, WKScriptMessageHandler {
    weak var view: WKWebView?
    var bridge: WidgetBridge
    let onResize: (Int) -> Void
    let onOpen: (URL) -> Void

    init(view: WKWebView, bridge: WidgetBridge, onResize: @escaping (Int) -> Void, onOpen: @escaping (URL) -> Void) {
      self.view = view
      self.bridge = bridge
      self.onResize = onResize
      self.onOpen = onOpen
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any] else { return }
      let outcome = bridge.handleScriptMessageBody(body)
      if let height = outcome.resizedHeight { onResize(height) }
      if let url = outcome.openURL { onOpen(url) }
      if !outcome.outboundMessages.isEmpty {
        view?.evaluateJavaScript(WidgetEnvironment.postMessagesScript(outcome.outboundMessages), completionHandler: nil)
      }
    }
  }

  private final class NavProbe: NSObject, WKNavigationDelegate {
    let csp: WidgetCSP
    let record: (String, Bool) -> Void
    init(csp: WidgetCSP, record: @escaping (String, Bool) -> Void) {
      self.csp = csp
      self.record = record
    }
    func webView(
      _ webView: WKWebView,
      decidePolicyFor navigation: WKNavigationAction,
      decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
      let url = navigation.request.url
      let raw = url?.absoluteString ?? ""
      guard let targetFrame = navigation.targetFrame else {
        decisionHandler(.cancel)
        return
      }
      if targetFrame.isMainFrame {
        let allowed = navigation.navigationType == .other && (raw == "about:blank" || raw == "about:srcdoc")
        decisionHandler(allowed ? .allow : .cancel)
        return
      }
      if raw == "about:blank" || raw == "about:srcdoc" {
        decisionHandler(.allow)
        return
      }
      if targetFrame.request.url?.absoluteString == "about:srcdoc" {
        record(raw, false)
        decisionHandler(.cancel)
        return
      }
      let allowed = url.map { csp.allowsFrameURL($0) } ?? false
      record(raw, allowed)
      // Cancel actual external network load in test after recording decision.
      decisionHandler(.cancel)
    }
  }
}
