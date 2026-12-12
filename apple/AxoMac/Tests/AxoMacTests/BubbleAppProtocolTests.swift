import XCTest
import WebKit

@testable import AxoMac

final class BubbleAppProtocolTests: XCTestCase {

  // MARK: - HTML Validation & Sandbox Document Construction

  func testValidateHTMLRejectsEmptyAndOversizePayloads() {
    XCTAssertEqual(BubbleAppDocument.validateHTML(""), .failure(.empty))
    XCTAssertEqual(BubbleAppDocument.validateHTML("   \n\t  "), .failure(.empty))

    let oversized = String(repeating: "a", count: BubbleAppLimits.maxHTMLBytes + 1)
    XCTAssertEqual(
      BubbleAppDocument.validateHTML(oversized),
      .failure(.exceedsByteLimit(actual: oversized.utf8.count, limit: BubbleAppLimits.maxHTMLBytes)))

    let valid = "<div>Hello</div>"
    XCTAssertEqual(BubbleAppDocument.validateHTML(valid), .success(valid))
  }

  func testInnerCSPIsStrictlyOfflineAndBlocksNetworkFilesFramesWorkersAndObjects() {
    let csp = BubbleAppDocument.innerCSP
    XCTAssertTrue(csp.contains("default-src 'none'"))
    XCTAssertTrue(csp.contains("script-src 'unsafe-inline'"))
    XCTAssertTrue(csp.contains("style-src 'unsafe-inline'"))
    XCTAssertTrue(csp.contains("img-src data: blob:"))
    XCTAssertTrue(csp.contains("font-src data:"))
    XCTAssertTrue(csp.contains("media-src data: blob:"))
    XCTAssertTrue(csp.contains("connect-src 'none'"))
    XCTAssertTrue(csp.contains("frame-src 'none'"))
    XCTAssertTrue(csp.contains("child-src 'none'"))
    XCTAssertTrue(csp.contains("worker-src 'none'"))
    XCTAssertTrue(csp.contains("object-src 'none'"))
    XCTAssertTrue(csp.contains("form-action 'none'"))
    XCTAssertTrue(csp.contains("base-uri 'none'"))
    XCTAssertTrue(csp.contains("manifest-src 'none'"))

    // Never permits any network, file, or unsafe-eval origin.
    XCTAssertFalse(csp.contains("http:"))
    XCTAssertFalse(csp.contains("https:"))
    XCTAssertFalse(csp.contains("ws:"))
    XCTAssertFalse(csp.contains("wss:"))
    XCTAssertFalse(csp.contains("file:"))
    XCTAssertFalse(csp.contains("unsafe-eval"))
  }

  func testShellHTMLUsesOpaqueSandboxAndEscapesAttributeBreakout() {
    let hostile = """
      " onload="alert(1)" src="https://evil.example"><iframe src="file:///etc/passwd"></iframe>
      <meta http-equiv="Content-Security-Policy" content="default-src *">
      <script>parent.document.body</script>
      """
    let shell = BubbleAppDocument.buildShellHTML(appHTML: hostile, theme: .dark)

    // Outer shell enforces offline CSP and embeds a single sandboxed iframe.
    XCTAssertTrue(shell.contains("content=\"\(BubbleAppDocument.outerCSP)\""))
    XCTAssertTrue(BubbleAppDocument.outerCSP.contains("connect-src 'none'"))
    XCTAssertTrue(BubbleAppDocument.outerCSP.contains("frame-src about:"))
    XCTAssertFalse(BubbleAppDocument.outerCSP.contains("http:"))
    XCTAssertFalse(BubbleAppDocument.outerCSP.contains("https:"))
    XCTAssertFalse(BubbleAppDocument.outerCSP.contains("file:"))
    XCTAssertTrue(shell.contains("sandbox=\"allow-scripts\""))
    XCTAssertTrue(shell.contains("referrerpolicy=\"no-referrer\""))
    XCTAssertTrue(shell.contains("allow=\"\""))
    XCTAssertFalse(shell.contains("allow-same-origin"))
    XCTAssertFalse(shell.contains("allow-popups"))
    XCTAssertFalse(shell.contains("allow-top-navigation"))
    XCTAssertFalse(shell.contains("allow-forms"))
    XCTAssertFalse(shell.contains("allow-modals"))

    // Hostile quotes must be escaped inside srcdoc so they cannot break out of the attribute.
    XCTAssertFalse(shell.contains("\" onload=\"alert(1)\""))
    XCTAssertTrue(shell.contains("&quot; onload=&quot;alert(1)&quot;"))

    // Strict CSP is prepended before the hostile document's own meta tag.
    let inner = BubbleAppDocument.buildInnerHTML(appHTML: "\u{FEFF}<!DOCTYPE html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src *\"></head></html>")
    XCTAssertTrue(inner.hasPrefix("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"\(BubbleAppDocument.innerCSP)\">"))
  }

  // MARK: - Navigation Policy

  func testNavigationPolicyAllowsOnlyInitialSyntheticFrames() {
    XCTAssertTrue(
      BubbleAppNavigationPolicy.isAllowed(
        url: URL(string: "about:blank"), navigationType: .other, hasTargetFrame: true))
    XCTAssertTrue(
      BubbleAppNavigationPolicy.isAllowed(
        url: URL(string: "about:srcdoc"), navigationType: .other, hasTargetFrame: true))

    // Denies popups (targetFrame == nil) even for about:blank.
    XCTAssertFalse(
      BubbleAppNavigationPolicy.isAllowed(
        url: URL(string: "about:blank"), navigationType: .other, hasTargetFrame: false))

    // Denies link clicks, form submits, reloads, back/forward.
    XCTAssertFalse(
      BubbleAppNavigationPolicy.isAllowed(
        url: URL(string: "about:blank"), navigationType: .linkActivated, hasTargetFrame: true))
    XCTAssertFalse(
      BubbleAppNavigationPolicy.isAllowed(
        url: URL(string: "about:srcdoc"), navigationType: .formSubmitted, hasTargetFrame: true))
    XCTAssertFalse(
      BubbleAppNavigationPolicy.isAllowed(
        url: URL(string: "about:blank"), navigationType: .reload, hasTargetFrame: true))

    // Denies all network, file, data, javascript, and custom URL schemes.
    let blockedURLs = [
      "https://example.com",
      "http://localhost:8080",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "javascript:alert(1)",
      "blob:null/1234",
      "mailto:test@example.com",
      "axo://pair/secret",
    ]
    for raw in blockedURLs {
      XCTAssertFalse(
        BubbleAppNavigationPolicy.isAllowed(
          url: URL(string: raw), navigationType: .other, hasTargetFrame: true),
        "Expected navigation to be denied for \(raw)")
    }
    XCTAssertFalse(
      BubbleAppNavigationPolicy.isAllowed(url: nil, navigationType: .other, hasTargetFrame: true))
  }

  // MARK: - Height Clamping & JSON Fidelity

  func testHeightClampingHandlesBoundsAndInvalidNumbers() {
    XCTAssertEqual(BubbleAppLimits.clampHeight(240.4), 240)
    XCTAssertEqual(BubbleAppLimits.clampHeight(240.6), 241)
    XCTAssertEqual(BubbleAppLimits.clampHeight(5), BubbleAppLimits.minHeight)
    XCTAssertEqual(BubbleAppLimits.clampHeight(99_999), BubbleAppLimits.maxHeight)
    XCTAssertEqual(BubbleAppLimits.clampHeight(900, maxHeight: 500), 500)
    XCTAssertEqual(BubbleAppLimits.clampHeight(-10, fallback: 250), 250)
    XCTAssertEqual(BubbleAppLimits.clampHeight(.nan, fallback: 250), 250)
    XCTAssertEqual(BubbleAppLimits.clampHeight(.infinity, fallback: 250), 250)
    XCTAssertEqual(BubbleAppLimits.clampHeight(nil, fallback: 250), 250)
  }

  func testJSONPreservesBoolVsIntAndEscapesJavaScriptTerminators() {
    let parsed = BubbleAppJSON.parse(jsonString: #"{"flag":true,"count":1,"ratio":1.5,"nil":null}"#)
    XCTAssertEqual(parsed?["flag"], .bool(true))
    XCTAssertEqual(parsed?["count"], .int(1))
    XCTAssertEqual(parsed?["ratio"], .double(1.5))
    XCTAssertEqual(parsed?["nil"], .null)

    let encoded = BubbleAppJSON.object(["html": .string("</script>\u{2028}\u{2029}")]).toJSONString()
    XCTAssertNotNil(encoded)
    XCTAssertFalse(encoded!.contains("</script>"))
    XCTAssertTrue(encoded!.contains("\\u003c/script>"))
    XCTAssertTrue(encoded!.contains("\\u2028"))
    XCTAssertTrue(encoded!.contains("\\u2029"))
  }

  // MARK: - MCP Apps Bridge Lifecycle & Truthful Capabilities

  func testInitializeNegotiatesVersionAndAdvertisesTruthfulCapabilities() {
    let toolInfo = BubbleAppToolInfo(id: .int(7), name: "weather_card", description: "Shows weather")
    let bridge = BubbleAppBridge(
      hostInfo: BubbleAppHostInfo(name: "Axo", version: "0.115"),
      hostContext: BubbleAppHostContext(
        theme: .dark,
        containerWidth: 480,
        maxHeight: 600,
        locale: "en-US",
        timeZone: "UTC"),
      toolContext: BubbleAppToolContext(toolInfo: toolInfo))

    let effects = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(1),
      "method": .string("ui/initialize"),
      "params": .object([
        "protocolVersion": .string("2026-01-26"),
        "appInfo": .object(["name": .string("WeatherApp"), "version": .string("1.2.3")]),
        "appCapabilities": .object([
          "availableDisplayModes": .array([.string("inline"), .string("fullscreen")])
        ]),
      ]),
    ])

    XCTAssertEqual(bridge.lifecycleState, .initializing)
    XCTAssertEqual(bridge.negotiatedProtocolVersion, "2026-01-26")
    XCTAssertEqual(bridge.appName, "WeatherApp")
    XCTAssertEqual(bridge.appVersion, "1.2.3")
    XCTAssertEqual(bridge.appAvailableDisplayModes, [.inline, .fullscreen])

    guard case .send(let reply)? = effects.first else {
      return XCTFail("Expected initialize response")
    }
    XCTAssertEqual(reply["jsonrpc"], .string("2.0"))
    XCTAssertEqual(reply["id"], .int(1))

    let result = reply["result"]
    XCTAssertEqual(result?["protocolVersion"], .string("2026-01-26"))
    XCTAssertEqual(result?["hostInfo"]?["name"], .string("Axo"))
    XCTAssertEqual(result?["hostInfo"]?["version"], .string("0.115"))

    // Truthful hostCapabilities: ONLY empty sandbox CSP & empty permissions; no privileged capabilities.
    let caps = result?["hostCapabilities"]?.objectValue
    XCTAssertNotNil(caps)
    XCTAssertNil(caps?["openLinks"])
    XCTAssertNil(caps?["downloadFile"])
    XCTAssertNil(caps?["serverTools"])
    XCTAssertNil(caps?["serverResources"])
    XCTAssertNil(caps?["logging"])
    XCTAssertNil(caps?["updateModelContext"])
    XCTAssertNil(caps?["message"])
    XCTAssertNil(caps?["sampling"])
    XCTAssertEqual(caps?["sandbox"]?["csp"]?["connectDomains"], .array([]))
    XCTAssertEqual(caps?["sandbox"]?["csp"]?["resourceDomains"], .array([]))
    XCTAssertEqual(caps?["sandbox"]?["csp"]?["frameDomains"], .array([]))
    XCTAssertEqual(caps?["sandbox"]?["csp"]?["baseUriDomains"], .array([]))
    XCTAssertEqual(caps?["sandbox"]?["permissions"], .object([:]))

    // Truthful hostContext: inline only, dark theme + CSS variables, dimensions, desktop hover.
    let ctx = result?["hostContext"]
    XCTAssertEqual(ctx?["theme"], .string("dark"))
    XCTAssertEqual(ctx?["displayMode"], .string("inline"))
    XCTAssertEqual(ctx?["availableDisplayModes"], .array([.string("inline")]))
    XCTAssertEqual(ctx?["containerDimensions"]?["width"], .int(480))
    XCTAssertEqual(ctx?["containerDimensions"]?["maxHeight"], .int(600))
    XCTAssertEqual(ctx?["platform"], .string("desktop"))
    XCTAssertEqual(ctx?["locale"], .string("en-US"))
    XCTAssertEqual(ctx?["timeZone"], .string("UTC"))
    XCTAssertEqual(ctx?["toolInfo"]?["tool"]?["name"], .string("weather_card"))
    XCTAssertNotNil(ctx?["styles"]?["variables"]?["--color-background-primary"]?.stringValue)
    XCTAssertNotNil(ctx?["styles"]?["variables"]?["--color-text-primary"]?.stringValue)
  }

  func testPreInitializationGatingAndToolNotificationOrdering() {
    let bridge = BubbleAppBridge(
      hostContext: BubbleAppHostContext(theme: .light, containerWidth: 400, maxHeight: 800),
      toolContext: BubbleAppToolContext(
        arguments: ["city": .string("London")],
        result: [
          "content": .array([.object(["type": .string("text"), "text": .string("18°C")])]),
          "structuredContent": .object(["tempC": .int(18)]),
        ]))

    // Host must NOT send notifications before ui/notifications/initialized.
    XCTAssertTrue(bridge.updateTheme(.dark).isEmpty)
    XCTAssertTrue(bridge.updateContainerSize(width: 520, maxHeight: 800).isEmpty)

    // ping works before initialization.
    let pingEffects = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .string("p1"),
      "method": .string("ping"),
    ])
    XCTAssertEqual(
      pingEffects,
      [.send(["jsonrpc": .string("2.0"), "id": .string("p1"), "result": .object([:])])])

    // ui/request-display-mode is rejected before initialization.
    let earlyModeEffects = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(2),
      "method": .string("ui/request-display-mode"),
      "params": .object(["mode": .string("inline")]),
    ])
    if case .send(let err)? = earlyModeEffects.first {
      XCTAssertEqual(err["error"]?["code"], .int(BubbleAppProtocol.notInitializedErrorCode))
    } else {
      XCTFail("Expected not-initialized error")
    }

    // Complete ui/initialize, then change theme before ui/notifications/initialized.
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(3),
      "method": .string("ui/initialize"),
      "params": .object(["protocolVersion": .string("2026-01-26")]),
    ])
    XCTAssertTrue(bridge.updateTheme(.light).isEmpty)

    // Receiving ui/notifications/initialized flushes deferred context diff, tool-input, then tool-result.
    let initEffects = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/initialized"),
    ])
    XCTAssertEqual(bridge.lifecycleState, .initialized)
    XCTAssertEqual(initEffects.count, 4)
    XCTAssertEqual(initEffects[0], .didInitialize)

    guard case .send(let ctxNotif) = initEffects[1],
      case .send(let inputNotif) = initEffects[2],
      case .send(let resultNotif) = initEffects[3]
    else {
      return XCTFail("Expected host-context-changed, tool-input, and tool-result notifications")
    }
    XCTAssertEqual(ctxNotif["method"], .string("ui/notifications/host-context-changed"))
    XCTAssertEqual(ctxNotif["params"]?["theme"], .string("light"))
    XCTAssertEqual(inputNotif["method"], .string("ui/notifications/tool-input"))
    XCTAssertEqual(inputNotif["params"]?["arguments"]?["city"], .string("London"))
    XCTAssertEqual(resultNotif["method"], .string("ui/notifications/tool-result"))
    XCTAssertEqual(resultNotif["params"]?["structuredContent"]?["tempC"], .int(18))

    // Re-updating with the same toolContext does not duplicate notifications.
    let duplicate = bridge.updateToolContext(
      BubbleAppToolContext(
        arguments: ["city": .string("London")],
        result: ["structuredContent": .object(["tempC": .int(18)])]))
    XCTAssertTrue(duplicate.isEmpty)
  }

  func testToolInputAlwaysPrecedesToolResultEvenWhenArgumentsOmitted() {
    let bridge = BubbleAppBridge(
      hostContext: BubbleAppHostContext(theme: .light),
      toolContext: BubbleAppToolContext(result: ["content": .array([])]))

    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(1),
      "method": .string("ui/initialize"),
      "params": .object(["protocolVersion": .string("2026-01-26")]),
    ])
    let effects = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/initialized"),
    ])
    let methods = effects.compactMap { effect -> String? in
      guard case .send(let msg) = effect else { return nil }
      return msg["method"]?.stringValue
    }
    XCTAssertEqual(methods, ["ui/notifications/tool-input", "ui/notifications/tool-result"])
  }

  func testStreamingPartialInputThenCancellation() {
    let bridge = BubbleAppBridge(hostContext: BubbleAppHostContext(theme: .light))
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(1),
      "method": .string("ui/initialize"),
      "params": .object(["protocolVersion": .string("2026-01-26")]),
    ])
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/initialized"),
    ])

    let partial = bridge.updateToolContext(
      BubbleAppToolContext(partialArguments: ["q": .string("par")]))
    guard case .send(let partialMsg)? = partial.first else {
      return XCTFail("Expected tool-input-partial")
    }
    XCTAssertEqual(partialMsg["method"], .string("ui/notifications/tool-input-partial"))

    let cancelled = bridge.updateToolContext(
      BubbleAppToolContext(arguments: ["q": .string("paris")], cancelledReason: "user cancelled"))
    let methods = cancelled.compactMap { effect -> String? in
      guard case .send(let msg) = effect else { return nil }
      return msg["method"]?.stringValue
    }
    XCTAssertEqual(methods, ["ui/notifications/tool-input", "ui/notifications/tool-cancelled"])
  }

  func testSizeChangedAndDisplayModeAndLiveThemeAndWidthUpdates() {
    let bridge = BubbleAppBridge(
      hostContext: BubbleAppHostContext(theme: .light, containerWidth: 360, maxHeight: 500))
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(1),
      "method": .string("ui/initialize"),
      "params": .object(["protocolVersion": .string("2026-01-26")]),
    ])
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/initialized"),
    ])

    // Valid size-changed updates height and clamps to maxHeight.
    XCTAssertEqual(
      bridge.receive(message: [
        "jsonrpc": .string("2.0"),
        "method": .string("ui/notifications/size-changed"),
        "params": .object(["width": .int(360), "height": .int(280)]),
      ]),
      [.resizeHeight(280)])

    // Duplicate height produces no effect.
    XCTAssertTrue(
      bridge.receive(message: [
        "jsonrpc": .string("2.0"),
        "method": .string("ui/notifications/size-changed"),
        "params": .object(["height": .int(280)]),
      ]).isEmpty)

    // Oversized height clamps to maxHeight (500).
    XCTAssertEqual(
      bridge.receive(message: [
        "jsonrpc": .string("2.0"),
        "method": .string("ui/notifications/size-changed"),
        "params": .object(["height": .int(9_999)]),
      ]),
      [.resizeHeight(500)])

    // Negative / non-numeric heights are ignored.
    XCTAssertTrue(
      bridge.receive(message: [
        "jsonrpc": .string("2.0"),
        "method": .string("ui/notifications/size-changed"),
        "params": .object(["height": .int(-50)]),
      ]).isEmpty)

    // Display mode request always truthfully returns inline.
    for requested in ["inline", "fullscreen", "pip"] {
      let effects = bridge.receive(message: [
        "jsonrpc": .string("2.0"),
        "id": .string("mode-\(requested)"),
        "method": .string("ui/request-display-mode"),
        "params": .object(["mode": .string(requested)]),
      ])
      guard case .send(let reply)? = effects.first else {
        return XCTFail("Expected display mode reply")
      }
      XCTAssertEqual(reply["result"]?["mode"], .string("inline"))
    }

    // Invalid display mode returns -32602.
    let badMode = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(99),
      "method": .string("ui/request-display-mode"),
      "params": .object(["mode": .string("popup")]),
    ])
    guard case .send(let badModeReply)? = badMode.first else {
      return XCTFail("Expected invalid params error")
    }
    XCTAssertEqual(badModeReply["error"]?["code"], .int(BubbleAppProtocol.invalidParamsErrorCode))

    // Theme update sends partial host-context-changed with theme + styles.
    let themeEffects = bridge.updateTheme(.dark)
    guard case .send(let themeNotif)? = themeEffects.first else {
      return XCTFail("Expected host-context-changed")
    }
    XCTAssertEqual(themeNotif["method"], .string("ui/notifications/host-context-changed"))
    XCTAssertEqual(themeNotif["params"]?["theme"], .string("dark"))
    XCTAssertNotNil(themeNotif["params"]?["styles"]?["variables"])
    XCTAssertNil(themeNotif["params"]?["containerDimensions"])

    // Container width update sends partial host-context-changed with containerDimensions only.
    let widthEffects = bridge.updateContainerSize(width: 640, maxHeight: 500)
    guard case .send(let widthNotif)? = widthEffects.first else {
      return XCTFail("Expected containerDimensions update")
    }
    XCTAssertEqual(widthNotif["params"]?["containerDimensions"]?["width"], .int(640))
    XCTAssertNil(widthNotif["params"]?["theme"])
  }

  func testAllUnsupportedAndPrivilegedActionsAreExplicitlyDenied() {
    let bridge = BubbleAppBridge(hostContext: BubbleAppHostContext(theme: .light))
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(1),
      "method": .string("ui/initialize"),
      "params": .object(["protocolVersion": .string("2026-01-26")]),
    ])
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/initialized"),
    ])

    let deniedMethods = Array(BubbleAppProtocol.deniedMethods) + [
      "ui/notifications/sandbox-resource-ready",
      "custom/unknown-method",
    ]

    for (index, method) in deniedMethods.enumerated() {
      let effects = bridge.receive(message: [
        "jsonrpc": .string("2.0"),
        "id": .int(100 + index),
        "method": .string(method),
        "params": .object([:]),
      ])
      guard case .send(let reply)? = effects.first else {
        XCTFail("Expected denial error response for \(method)")
        continue
      }
      XCTAssertEqual(reply["id"], .int(100 + index))
      XCTAssertNil(reply["result"])
      XCTAssertEqual(
        reply["error"]?["code"],
        .int(BubbleAppProtocol.methodNotFoundErrorCode),
        "Expected -32601 for \(method)")
    }

    // Unsupported notifications (no id) must never produce an error response.
    XCTAssertTrue(
      bridge.receive(message: [
        "jsonrpc": .string("2.0"),
        "method": .string("notifications/message"),
        "params": .object(["level": .string("info"), "data": .string("hi")]),
      ]).isEmpty)

    // Oversized JSON strings are safely dropped.
    let huge = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"x\":\"\(String(repeating: "a", count: BubbleAppLimits.maxIncomingMessageBytes))\"}"
    XCTAssertTrue(bridge.receive(jsonString: huge).isEmpty)
  }

  func testGracefulTeardownHandshakeAndAppRequestedTeardown() {
    let bridge = BubbleAppBridge(hostContext: BubbleAppHostContext(theme: .light))
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(1),
      "method": .string("ui/initialize"),
      "params": .object(["protocolVersion": .string("2026-01-26")]),
    ])
    _ = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/initialized"),
    ])

    // App requests teardown -> host responds with ui/resource-teardown request.
    let teardownEffects = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/request-teardown"),
    ])
    XCTAssertEqual(bridge.lifecycleState, .tearingDown)
    guard case .send(let req)? = teardownEffects.first,
      let requestID = req["id"]?.intValue
    else {
      return XCTFail("Expected ui/resource-teardown request")
    }
    XCTAssertEqual(req["method"], .string("ui/resource-teardown"))

    // App replies to ui/resource-teardown -> host finishes teardown.
    let doneEffects = bridge.receive(message: [
      "jsonrpc": .string("2.0"),
      "id": .int(requestID),
      "result": .object([:]),
    ])
    XCTAssertEqual(bridge.lifecycleState, .tornDown)
    XCTAssertEqual(doneEffects, [.didTearDown])
  }
}
