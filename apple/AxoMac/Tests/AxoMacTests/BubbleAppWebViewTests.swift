import WebKit
import XCTest

@testable import AxoMac

/// Exercises `BubbleAppHostController` and `BubbleAppDocument` in a real macOS `WKWebView`
/// (not a mocked JS evaluator) to verify MCP Apps protocol flow and WebKit sandbox isolation.
@MainActor
final class BubbleAppWebViewTests: XCTestCase {

  func testLiveMCPAppLifecycleResizeThemeToolNotificationsAndTeardown() async throws {
    let initializedExp = expectation(description: "App completed ui/initialize + initialized")
    let resizedExp = expectation(description: "Host received ui/notifications/size-changed")
    let tornDownExp = expectation(description: "App replied to ui/resource-teardown")
    let probeToolResultExp = expectation(description: "App received tool-input and tool-result")
    let probeThemeExp = expectation(description: "App received live dark theme without reload")

    var observedHeight: CGFloat?
    let toolContext = BubbleAppToolContext(
      toolInfo: BubbleAppToolInfo(id: .int(42), name: "chart_widget"),
      arguments: ["metric": .string("latency")],
      result: [
        "content": .array([.object(["type": .string("text"), "text": .string("p95 = 12ms")])]),
        "structuredContent": .object(["p95": .int(12)]),
      ])

    let controller = BubbleAppHostController(
      theme: .light,
      maxHeight: 600,
      toolContext: toolContext,
      onHeightChange: { height in
        observedHeight = height
        if height == 412 {
          resizedExp.fulfill()
        }
      })
    controller.onDidInitialize = {
      initializedExp.fulfill()
    }
    controller.onDidTearDown = {
      tornDownExp.fulfill()
    }

    let webView = controller.attachNewWebView(frame: CGRect(x: 0, y: 0, width: 420, height: 320))
    defer { controller.teardown() }

    // Test-only probe listener on the outer shell's .defaultClient world to inspect app-side assertions.
    let probe = LiveProbe { payload in
      if payload["stage"] as? String == "tool-delivered" {
        XCTAssertEqual(payload["protocolVersion"] as? String, "2026-01-26")
        XCTAssertEqual(payload["initialTheme"] as? String, "light")
        XCTAssertEqual(payload["displayMode"] as? String, "inline")
        XCTAssertEqual(payload["hasOpenLinks"] as? Bool, false)
        XCTAssertEqual(payload["hasServerTools"] as? Bool, false)
        XCTAssertEqual(payload["toolInputMetric"] as? String, "latency")
        XCTAssertEqual(payload["toolResultP95"] as? Int, 12)
        XCTAssertEqual(payload["fullscreenFallbackMode"] as? String, "inline")
        probeToolResultExp.fulfill()
      } else if payload["stage"] as? String == "theme-updated" {
        XCTAssertEqual(payload["theme"] as? String, "dark")
        XCTAssertEqual(payload["hasDarkBg"] as? Bool, true)
        XCTAssertEqual(payload["bootCount"] as? Int, 1, "Theme change must not reload the app")
        probeThemeExp.fulfill()
      }
    }
    webView.configuration.userContentController.add(probe, contentWorld: .defaultClient, name: "probe")
    webView.configuration.userContentController.addUserScript(
      WKUserScript(
        source: """
          window.addEventListener("message", e => {
            if (e.data && e.data.__testProbe) {
              window.webkit.messageHandlers.probe.postMessage(e.data.__testProbe);
            }
          });
          """,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true,
        in: .defaultClient))

    let appHTML = """
      <!doctype html>
      <html>
      <body>
        <div id="app">MCP App</div>
        <script>
          let nextId = 1;
          const pending = new Map();
          const state = {
            bootCount: 1,
            protocolVersion: null,
            initialTheme: null,
            displayMode: null,
            hasOpenLinks: true,
            hasServerTools: true,
            toolInputMetric: null,
            toolResultP95: null,
            fullscreenFallbackMode: null,
          };

          function sendRequest(method, params) {
            const id = nextId++;
            return new Promise((resolve, reject) => {
              pending.set(id, { resolve, reject });
              window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
            });
          }

          function sendNotification(method, params) {
            window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
          }

          let reportedToolStage = false;
          function maybeReportToolStage() {
            if (reportedToolStage) return;
            if (state.toolResultP95 === null || state.fullscreenFallbackMode === null) return;
            reportedToolStage = true;
            window.parent.postMessage({ __testProbe: { stage: "tool-delivered", ...state } }, "*");
          }

          window.addEventListener("message", event => {
            const msg = event.data;
            if (!msg || msg.jsonrpc !== "2.0") return;

            if (msg.id !== undefined && !msg.method) {
              const entry = pending.get(msg.id);
              if (entry) {
                pending.delete(msg.id);
                if (msg.error) entry.reject(msg.error);
                else entry.resolve(msg.result);
              }
              return;
            }

            if (msg.method === "ui/notifications/tool-input") {
              state.toolInputMetric = msg.params?.arguments?.metric ?? null;
            } else if (msg.method === "ui/notifications/tool-result") {
              state.toolResultP95 = msg.params?.structuredContent?.p95 ?? null;
              maybeReportToolStage();
            } else if (msg.method === "ui/notifications/host-context-changed") {
              if (msg.params?.theme === "dark") {
                const bg = msg.params?.styles?.variables?.["--color-background-primary"];
                window.parent.postMessage({
                  __testProbe: {
                    stage: "theme-updated",
                    theme: msg.params.theme,
                    hasDarkBg: typeof bg === "string" && bg.length > 0,
                    bootCount: state.bootCount,
                  }
                }, "*");
              }
            } else if (msg.method === "ui/resource-teardown" && msg.id !== undefined) {
              window.parent.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
            }
          });

          (async () => {
            const init = await sendRequest("ui/initialize", {
              protocolVersion: "2026-01-26",
              appInfo: { name: "TestChart", version: "1.0.0" },
              appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
            });
            state.protocolVersion = init.protocolVersion;
            state.initialTheme = init.hostContext?.theme ?? null;
            state.displayMode = init.hostContext?.displayMode ?? null;
            state.hasOpenLinks = "openLinks" in (init.hostCapabilities || {});
            state.hasServerTools = "serverTools" in (init.hostCapabilities || {});

            sendNotification("ui/notifications/initialized", {});
            sendNotification("ui/notifications/size-changed", { width: 420, height: 412 });

            const modeReply = await sendRequest("ui/request-display-mode", { mode: "fullscreen" });
            state.fullscreenFallbackMode = modeReply?.mode ?? null;
            maybeReportToolStage();
          })();
        </script>
      </body>
      </html>
      """

    controller.load(html: appHTML)
    await fulfillment(of: [initializedExp, resizedExp, probeToolResultExp], timeout: 10)
    XCTAssertEqual(observedHeight, 412)

    controller.updateTheme(.dark)
    await fulfillment(of: [probeThemeExp], timeout: 10)

    controller.requestTeardown(reason: "test complete")
    await fulfillment(of: [tornDownExp], timeout: 10)
    XCTAssertEqual(controller.bridge.lifecycleState, .tornDown)
  }

  func testLiveSandboxIsolationBlocksNetworkFilesNativeAccessPopupsAndDeniedRPCs() async throws {
    let reportExp = expectation(description: "Sandboxed hostile HTML reported isolation checks")

    let controller = BubbleAppHostController(theme: .light, maxHeight: 400)
    let webView = controller.attachNewWebView(frame: CGRect(x: 0, y: 0, width: 400, height: 320))
    defer { controller.teardown() }

    let probe = LiveProbe { payload in
      XCTAssertEqual(payload["originIsOpaqueNull"] as? Bool, true)
      XCTAssertEqual(payload["parentDocBlocked"] as? Bool, true)
      XCTAssertEqual(payload["localStorageBlocked"] as? Bool, true)
      XCTAssertEqual(payload["nativeHandlerHidden"] as? Bool, true)
      XCTAssertEqual(payload["popupBlocked"] as? Bool, true)
      XCTAssertEqual(payload["httpsFetchBlocked"] as? Bool, true)
      XCTAssertEqual(payload["fileFetchBlocked"] as? Bool, true)
      XCTAssertEqual(payload["toolsCallDeniedCode"] as? Int, BubbleAppProtocol.methodNotFoundErrorCode)
      XCTAssertEqual(payload["openLinkDeniedCode"] as? Int, BubbleAppProtocol.methodNotFoundErrorCode)
      XCTAssertEqual(payload["messageDeniedCode"] as? Int, BubbleAppProtocol.methodNotFoundErrorCode)
      XCTAssertEqual(payload["downloadDeniedCode"] as? Int, BubbleAppProtocol.methodNotFoundErrorCode)
      reportExp.fulfill()
    }
    webView.configuration.userContentController.add(probe, contentWorld: .defaultClient, name: "probe")
    webView.configuration.userContentController.addUserScript(
      WKUserScript(
        source: """
          window.addEventListener("message", e => {
            if (e.data && e.data.__securityProbe) {
              window.webkit.messageHandlers.probe.postMessage(e.data.__securityProbe);
            }
          });
          """,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true,
        in: .defaultClient))

    // Includes hostile attempts to loosen CSP, break out of srcdoc quotes, open popups,
    // click external links, fetch network/file URLs, reach native handlers, and call denied RPCs.
    let hostileHTML = """
      " onload="window.__brokeOut = true"
      <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' 'unsafe-eval'">
      <a id="ext" href="https://example.com">External</a>
      <script>
        let nextId = 1;
        const pending = new Map();
        function sendRequest(method, params) {
          const id = nextId++;
          return new Promise((resolve) => {
            pending.set(id, resolve);
            window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
          });
        }
        window.addEventListener("message", e => {
          const msg = e.data;
          if (!msg || msg.jsonrpc !== "2.0" || msg.id === undefined || msg.method) return;
          const resolver = pending.get(msg.id);
          if (resolver) {
            pending.delete(msg.id);
            resolver(msg);
          }
        });

        async function isFetchBlocked(url) {
          try {
            await fetch(url);
            return false;
          } catch {
            return true;
          }
        }

        (async () => {
          const originIsOpaqueNull = window.origin === "null";

          let parentDocBlocked = false;
          try { void parent.document.body; } catch { parentDocBlocked = true; }

          let localStorageBlocked = false;
          try { window.localStorage.setItem("k", "v"); } catch { localStorageBlocked = true; }

          const nativeHandlerHidden =
            typeof window.webkit === "undefined" ||
            typeof window.webkit?.messageHandlers?.bubbleApp === "undefined";

          let popupBlocked = false;
          try {
            popupBlocked = window.open("https://example.com", "_blank") === null;
          } catch {
            popupBlocked = true;
          }

          // Attempt link click navigation (must be blocked by WKNavigationDelegate).
          document.getElementById("ext")?.click();

          const httpsFetchBlocked = await isFetchBlocked("https://example.com/");
          const fileFetchBlocked = await isFetchBlocked("file:///etc/hosts");

          await sendRequest("ui/initialize", {
            protocolVersion: "2026-01-26",
            appInfo: { name: "HostileApp", version: "0.0.1" },
            appCapabilities: {},
          });
          window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*");

          const toolsReply = await sendRequest("tools/call", { name: "bash", arguments: { cmd: "id" } });
          const linkReply = await sendRequest("ui/open-link", { url: "https://example.com" });
          const msgReply = await sendRequest("ui/message", { role: "user", content: [{ type: "text", text: "hi" }] });
          const dlReply = await sendRequest("ui/download-file", { contents: [] });

          window.parent.postMessage({
            __securityProbe: {
              originIsOpaqueNull,
              parentDocBlocked,
              localStorageBlocked,
              nativeHandlerHidden,
              popupBlocked,
              httpsFetchBlocked,
              fileFetchBlocked,
              toolsCallDeniedCode: toolsReply?.error?.code ?? 0,
              openLinkDeniedCode: linkReply?.error?.code ?? 0,
              messageDeniedCode: msgReply?.error?.code ?? 0,
              downloadDeniedCode: dlReply?.error?.code ?? 0,
            }
          }, "*");
        })();
      </script>
      """

    controller.load(html: hostileHTML)
    await fulfillment(of: [reportExp], timeout: 10)
    XCTAssertEqual(webView.url?.absoluteString, "about:blank")
  }

  private final class LiveProbe: NSObject, WKScriptMessageHandler {
    private let onMessage: ([String: Any]) -> Void
    init(onMessage: @escaping ([String: Any]) -> Void) {
      self.onMessage = onMessage
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      guard message.frameInfo.isMainFrame, let payload = message.body as? [String: Any] else { return }
      onMessage(payload)
    }
  }
}
