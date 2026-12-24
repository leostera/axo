import AxoClient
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

  func testStaticWidgetOmitsServerToolsCapabilityAndDeniesToolsCall() {
    var bridge = WidgetBridge(
      environment: WidgetEnvironment(dark: false, reducedMotion: false),
      reservedHeight: 320,
      serverToolsEnabled: false
    )
    let initOutcome = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(1),
      "method": .string("ui/initialize"),
      "params": .object(["protocolVersion": .string("2026-01-26")]),
    ]))
    let caps = initOutcome.outboundMessages.first?["result"]?["hostCapabilities"]
    XCTAssertNotNil(caps?["openLinks"])
    XCTAssertNil(caps?["serverTools"])

    let callOutcome = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .string("c1"),
      "method": .string("tools/call"),
      "params": .object(["name": .string("update_issue"), "arguments": .object(["id": .string("ENG-1")])]),
    ]))
    XCTAssertNil(callOutcome.pendingToolCall)
    XCTAssertEqual(callOutcome.outboundMessages.first?["id"]?.stringValue, "c1")
    XCTAssertEqual(callOutcome.outboundMessages.first?["error"]?["code"]?.numberValue, -32_601)
  }

  func testAuthorizedMcpAppAdvertisesServerToolsAndExecutesViaMockedURLProtocol() async throws {
    // 1. Bridge advertises `hostCapabilities.serverTools = {}` and validates `tools/call` params.
    var bridge = WidgetBridge(
      environment: WidgetEnvironment(dark: false, reducedMotion: false),
      reservedHeight: 320,
      serverToolsEnabled: true
    )
    let initOutcome = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(1),
      "method": .string("ui/initialize"),
      "params": .object(["protocolVersion": .string("2026-01-26")]),
    ]))
    XCTAssertEqual(initOutcome.outboundMessages.first?["result"]?["hostCapabilities"]?["serverTools"], .object([:]))

    // Reject invalid params locally with -32602 before hitting the network.
    let badName = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(2),
      "method": .string("tools/call"),
      "params": .object(["name": .string("bad\nname")]),
    ]))
    XCTAssertNil(badName.pendingToolCall)
    XCTAssertEqual(badName.outboundMessages.first?["error"]?["code"]?.numberValue, -32_602)

    let badArgs = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(3),
      "method": .string("tools/call"),
      "params": .object(["name": .string("update_issue"), "arguments": .array([.string("not-object")])]),
    ]))
    XCTAssertNil(badArgs.pendingToolCall)
    XCTAssertEqual(badArgs.outboundMessages.first?["error"]?["code"]?.numberValue, -32_602)

    let nullArgs = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(30),
      "method": .string("tools/call"),
      "params": .object(["name": .string("update_issue"), "arguments": .null]),
    ]))
    XCTAssertNil(nullArgs.pendingToolCall)
    XCTAssertEqual(nullArgs.outboundMessages.first?["error"]?["code"]?.numberValue, -32_602)

    // Oversized or non-finite JSON-RPC `id` is ignored rather than echoed into JS.
    let hugeIDCall = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .string(String(repeating: "a", count: 300)),
      "method": .string("tools/call"),
      "params": .object(["name": .string("update_issue")]),
    ]))
    XCTAssertNil(hugeIDCall.pendingToolCall)
    XCTAssertTrue(hugeIDCall.outboundMessages.isEmpty)

    let nanIDCall = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(.nan),
      "method": .string("tools/call"),
      "params": .object(["name": .string("update_issue")]),
    ]))
    XCTAssertNil(nanIDCall.pendingToolCall)
    XCTAssertTrue(nanIDCall.outboundMessages.isEmpty)

    let protoPollution = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .number(4),
      "method": .string("tools/call"),
      "params": .object([
        "name": .string("update_issue"),
        "arguments": .object(["__proto__": .object(["admin": .bool(true)])]),
      ]),
    ]))
    XCTAssertNil(protoPollution.pendingToolCall)
    XCTAssertEqual(protoPollution.outboundMessages.first?["error"]?["code"]?.numberValue, -32_602)

    // Valid call emits PendingToolCall.
    let goodCall = bridge.handle(.object([
      "jsonrpc": .string("2.0"),
      "id": .string("call-42"),
      "method": .string("tools/call"),
      "params": .object([
        "name": .string("update_issue"),
        "arguments": .object(["issueId": .string("ENG-7"), "state": .string("Done")]),
      ]),
    ]))
    let pending = try XCTUnwrap(goodCall.pendingToolCall)
    XCTAssertEqual(pending.id, .string("call-42"))
    XCTAssertEqual(pending.name, "update_issue")
    XCTAssertEqual(pending.arguments, .object(["issueId": .string("ENG-7"), "state": .string("Done")]))

    // 2. Execute against mocked URLProtocol session and verify request shape + Bearer token + response passthrough.
    let session = makeMockedSession()
    var capturedRequest: URLRequest?
    var capturedBody: JSONValue?
    MockToolCallURLProtocol.handler = { request in
      capturedRequest = request
      let bodyData = Self.readBody(from: request)
      capturedBody = bodyData.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }
      let responseJSON = #"""
      {
        "content": [{"type": "text", "text": "Updated ENG-7"}],
        "structuredContent": {"id": "ENG-7", "state": "Done"},
        "isError": false,
        "_meta": {"traceId": "abc123"}
      }
      """#
      let http = HTTPURLResponse(
        url: request.url!,
        statusCode: 200,
        httpVersion: nil,
        headerFields: ["Content-Type": "application/json"]
      )!
      return (http, Data(responseJSON.utf8))
    }
    defer { MockToolCallURLProtocol.handler = nil }

    let context = try XCTUnwrap(McpAppToolCallContext(
      server: "linear",
      resourceURI: "ui://linear/issues",
      sourceTool: "list_issues"
    ))
    let tokenValue = "axo1.00000000-0000-4000-8000-000000000001.\(String(repeating: "A", count: 43))"
    let outcome = await McpAppToolCallClient.execute(
      endpoint: .production,
      tokens: StaticTokenProvider(token: try XCTUnwrap(SessionToken(tokenValue))),
      context: context,
      name: pending.name,
      arguments: pending.arguments,
      loader: session
    )

    XCTAssertEqual(capturedRequest?.httpMethod, "POST")
    XCTAssertEqual(capturedRequest?.url?.absoluteString, "https://axo.leostera.dev/api/v1/account/mcpfs/tools/call")
    XCTAssertEqual(capturedRequest?.value(forHTTPHeaderField: "Authorization"), "Bearer \(tokenValue)")
    XCTAssertEqual(capturedRequest?.value(forHTTPHeaderField: "Content-Type"), "application/json")
    XCTAssertEqual(capturedBody, .object([
      "server": .string("linear"),
      "name": .string("update_issue"),
      "arguments": .object(["issueId": .string("ENG-7"), "state": .string("Done")]),
      "resourceUri": .string("ui://linear/issues"),
      "sourceTool": .string("list_issues"),
    ]))

    switch outcome {
    case .success(let payload):
      XCTAssertEqual(payload["content"]?.arrayValue?.first?["text"]?.stringValue, "Updated ENG-7")
      XCTAssertEqual(payload["structuredContent"]?["state"]?.stringValue, "Done")
      XCTAssertEqual(payload["isError"]?.boolValue, false)
      XCTAssertEqual(payload["_meta"]?["traceId"]?.stringValue, "abc123")
    case .failure(let error):
      XCTFail("Expected success, got error: \(error)")
    }
  }

  func testMcpAppToolCallClientValidatesBodyAndMapsHTTPErrors() async throws {
    // Body validation: missing/invalid resourceUri, static Axo widget URI, oversized arguments, deep nesting.
    let hex = String(repeating: "ab", count: 32)
    for badURI in ["", "https://example.com/app", "ui://axo/widget/\(hex)", "ui://bad uri"] {
      let res = McpAppToolCallClient.buildRequestBody(
        server: "linear", name: "list", arguments: .object([:]), resourceURI: badURI
      )
      guard case .failure(let err) = res else {
        XCTFail("Expected failure for URI \(badURI)")
        continue
      }
      XCTAssertEqual(err.code, -32_602)
    }

    let oversizedArgs: JSONValue = .object(["blob": .string(String(repeating: "x", count: 33 * 1024))])
    if case .failure(let err) = McpAppToolCallClient.buildRequestBody(
      server: "linear", name: "list", arguments: oversizedArgs, resourceURI: "ui://linear/issues"
    ) {
      XCTAssertEqual(err.code, -32_602)
    } else {
      XCTFail("Expected oversized arguments rejection")
    }

    var deep: JSONValue = .object(["leaf": .bool(true)])
    for _ in 0..<20 { deep = .object(["n": deep]) }
    if case .failure(let err) = McpAppToolCallClient.validateArguments(deep) {
      XCTAssertEqual(err.code, -32_602)
    } else {
      XCTFail("Expected deep arguments rejection")
    }

    // HTTP status mapping via mocked URLProtocol.
    let cases: [(Int, Int, String)] = [
      (400, -32_602, "Invalid MCP App tool call request"),
      (403, -32_603, "Tool is model-only and cannot be called from an app"),
      (404, -32_601, "Unknown mcpfs tool"),
      (409, -32_603, "mcpfs is not connected"),
      (413, -32_603, "Tool call request body exceeds 65536 byte limit"),
      (415, -32_603, "Content-Type must be application/json"),
      (429, -32_603, "Too many concurrent MCP App tool calls"),
      (501, -32_601, "mcpfs server does not support tools/call"),
      (502, -32_603, "Upstream mcpfs error"),
      (504, -32_603, "mcpfs did not respond in time"),
    ]
    let session = makeMockedSession()
    let token = try XCTUnwrap(SessionToken("axo1.00000000-0000-4000-8000-000000000001.\(String(repeating: "A", count: 43))"))
    let context = try XCTUnwrap(McpAppToolCallContext(server: "linear", resourceURI: "ui://linear/issues"))
    defer { MockToolCallURLProtocol.handler = nil }

    for (status, expectedCode, expectedMessage) in cases {
      MockToolCallURLProtocol.handler = { request in
        let body = Data(#"{"error":{"message":"\#(expectedMessage)"}}"#.utf8)
        let http = HTTPURLResponse(
          url: request.url!,
          statusCode: status,
          httpVersion: nil,
          headerFields: ["Content-Type": "application/json"]
        )!
        return (http, body)
      }
      let result = await McpAppToolCallClient.execute(
        endpoint: .production,
        tokens: StaticTokenProvider(token: token),
        context: context,
        name: "list_issues",
        arguments: .object([:]),
        loader: session
      )
      guard case .failure(let err) = result else {
        XCTFail("Expected failure for HTTP \(status)")
        continue
      }
      XCTAssertEqual(err.code, expectedCode, "Wrong JSON-RPC code for HTTP \(status)")
      XCTAssertEqual(err.message, expectedMessage, "Wrong message for HTTP \(status)")
    }

    // Oversized 200 response (> 256 KiB) fails cleanly with -32603.
    MockToolCallURLProtocol.handler = { request in
      let huge = Data(repeating: UInt8(ascii: " "), count: McpAppToolCallClient.maxResultBytes + 64)
      let http = HTTPURLResponse(
        url: request.url!,
        statusCode: 200,
        httpVersion: nil,
        headerFields: ["Content-Type": "application/json"]
      )!
      return (http, huge)
    }
    let hugeResult = await McpAppToolCallClient.execute(
      endpoint: .production,
      tokens: StaticTokenProvider(token: token),
      context: context,
      name: "list_issues",
      arguments: .object([:]),
      loader: session
    )
    if case .failure(let err) = hugeResult {
      XCTAssertEqual(err.code, -32_603)
    } else {
      XCTFail("Expected > 256 KiB response to be rejected")
    }

    // Deeply nested or `__proto__`-polluting 200 response is rejected by `parseResponse`.
    let protoResponse = Data(#"{"content":[{"type":"text","text":"ok"}],"structuredContent":{"__proto__":{"p":1}}}"#.utf8)
    if case .failure(let err) = McpAppToolCallClient.parseResponse(data: protoResponse, statusCode: 200) {
      XCTAssertEqual(err.code, -32_603)
    } else {
      XCTFail("Expected __proto__ in response to be rejected")
    }
    var deepPayload: JSONValue = .object(["x": .bool(true)])
    for _ in 0..<20 { deepPayload = .object(["n": deepPayload]) }
    let deepRespData = try JSONEncoder().encode(JSONValue.object([
      "content": .array([]),
      "structuredContent": deepPayload,
    ]))
    if case .failure(let err) = McpAppToolCallClient.parseResponse(data: deepRespData, statusCode: 200) {
      XCTAssertEqual(err.code, -32_603)
    } else {
      XCTFail("Expected deeply nested response to be rejected")
    }

    // Transport error returns a static sanitized message (never leaks internal host/URL).
    MockToolCallURLProtocol.handler = { _ in
      throw URLError(.cannotFindHost, userInfo: [NSLocalizedDescriptionKey: "internal.relay.secret failed"])
    }
    let netErr = await McpAppToolCallClient.execute(
      endpoint: .production,
      tokens: StaticTokenProvider(token: token),
      context: context,
      name: "list_issues",
      arguments: .object([:]),
      loader: session
    )
    if case .failure(let err) = netErr {
      XCTAssertEqual(err.code, -32_603)
      XCTAssertEqual(err.message, "Tool call failed due to a network error")
      XCTAssertFalse(err.message.contains("internal.relay.secret"))
    } else {
      XCTFail("Expected network error failure")
    }
  }

  private func makeMockedSession() -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockToolCallURLProtocol.self]
    return URLSession(configuration: config)
  }

  private static func readBody(from request: URLRequest) -> Data? {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return nil }
    stream.open()
    defer { stream.close() }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while stream.hasBytesAvailable {
      let count = stream.read(&buffer, maxLength: buffer.count)
      if count <= 0 { break }
      data.append(buffer, count: count)
    }
    return data
  }

  private struct StaticTokenProvider: SessionTokenProvider {
    let token: SessionToken
    func sessionToken() async throws -> SessionToken { token }
  }

  private final class MockToolCallURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
      guard let handler = Self.handler else {
        client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
        return
      }
      do {
        let (response, data) = try handler(request)
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
      } catch {
        client?.urlProtocol(self, didFailWithError: error)
      }
    }
    override func stopLoading() {}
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
