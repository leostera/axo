import AxoMobileModel
import AxoProtocol
import SwiftUI
import WebKit

struct WidgetWebView: UIViewRepresentable {
  let html: String
  var csp: WidgetCSP?
  var defaultAxoCSP = true
  var displayMode: WidgetEnvironment.DisplayMode = .inline
  var reservedHeight = AgentPage.defaultHeight
  var toolContext: WidgetToolContext?
  var toolCallContext: McpAppToolCallContext?
  var onToolCall: (@Sendable (_ name: String, _ arguments: JSONValue) async -> Result<JSONValue, McpAppToolCallError>)?
  var onDisplayModeChange: ((WidgetEnvironment.DisplayMode) -> Void)?
  @Binding var height: Int
  let open: (URL) -> Void
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reducedMotion

  private var serverToolsEnabled: Bool { toolCallContext != nil && onToolCall != nil }

  private var presentation: WidgetEnvironment {
    .init(
      dark: scheme == .dark,
      reducedMotion: reducedMotion,
      displayMode: displayMode,
      availableDisplayModes: onDisplayModeChange != nil ? [.inline, .fullscreen] : [displayMode]
    )
  }

  private static var hostVersion: String {
    Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1"
  }

  fileprivate struct DocumentKey: Equatable {
    let html: String
    let csp: WidgetCSP?
    let defaultAxoCSP: Bool
    let toolContext: WidgetToolContext?
    let toolCallContext: McpAppToolCallContext?
    let serverToolsEnabled: Bool
  }

  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    let scripts = configuration.userContentController
    // Only our outer viewport sees the native handler; the widget runs in an opaque sandboxed iframe.
    scripts.add(context.coordinator, contentWorld: .defaultClient, name: "axo")
    scripts.addUserScript(WKUserScript(
      source: WidgetEnvironment.bridgeUserScript,
      injectionTime: .atDocumentStart,
      forMainFrameOnly: true,
      in: .defaultClient
    ))
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = context.coordinator
    view.uiDelegate = context.coordinator
    view.isOpaque = false
    view.backgroundColor = .clear
    view.allowsLinkPreview = false
    view.scrollView.isScrollEnabled = displayMode == .fullscreen
    context.coordinator.webView = view
    context.coordinator.loadedDocument = DocumentKey(
      html: html, csp: csp, defaultAxoCSP: defaultAxoCSP, toolContext: toolContext,
      toolCallContext: toolCallContext, serverToolsEnabled: serverToolsEnabled
    )
    view.loadHTMLString(
      presentation.document(html: html, csp: csp, defaultAxoCSP: defaultAxoCSP),
      baseURL: nil
    )
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {
    let coordinator = context.coordinator
    coordinator.open = open
    coordinator.onToolCall = onToolCall
    coordinator.onDisplayModeChange = onDisplayModeChange
    coordinator.onHeight = { next in
      guard displayMode == .inline else { return }
      height = next
    }
    coordinator.csp = csp
    coordinator.defaultAxoCSP = defaultAxoCSP
    view.scrollView.isScrollEnabled = displayMode == .fullscreen

    let nextDocument = DocumentKey(
      html: html, csp: csp, defaultAxoCSP: defaultAxoCSP, toolContext: toolContext,
      toolCallContext: toolCallContext, serverToolsEnabled: serverToolsEnabled
    )
    if coordinator.loadedDocument != nextDocument {
      coordinator.cancelInFlightToolCalls()
      coordinator.loadedDocument = nextDocument
      coordinator.bridge = WidgetBridge(
        environment: presentation,
        reservedHeight: reservedHeight,
        toolContext: toolContext,
        hostVersion: Self.hostVersion,
        serverToolsEnabled: serverToolsEnabled
      )
      view.loadHTMLString(
        presentation.document(html: html, csp: csp, defaultAxoCSP: defaultAxoCSP),
        baseURL: nil
      )
      return
    }

    if coordinator.bridge.environment != presentation {
      coordinator.bridge.environment = presentation
      let script = coordinator.bridge.initialized ? presentation.updateScript : presentation.legacyThemeScript
      view.evaluateJavaScript(script, completionHandler: nil)
    }
  }

  static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
    coordinator.cancelInFlightToolCalls()
    view.configuration.userContentController.removeScriptMessageHandler(forName: "axo", contentWorld: .defaultClient)
    view.navigationDelegate = nil
    view.uiDelegate = nil
    coordinator.webView = nil
  }

  func makeCoordinator() -> Coordinator {
    Coordinator(
      bridge: WidgetBridge(
        environment: presentation,
        reservedHeight: reservedHeight,
        toolContext: toolContext,
        hostVersion: Self.hostVersion,
        serverToolsEnabled: serverToolsEnabled
      ),
      csp: csp,
      defaultAxoCSP: defaultAxoCSP,
      open: open,
      onHeight: { next in
        guard displayMode == .inline else { return }
        height = next
      },
      onToolCall: onToolCall,
      onDisplayModeChange: onDisplayModeChange
    )
  }

  @MainActor
  final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    weak var webView: WKWebView?
    var bridge: WidgetBridge
    var csp: WidgetCSP?
    var defaultAxoCSP: Bool
    var open: (URL) -> Void
    var onHeight: (Int) -> Void
    var onToolCall: (@Sendable (_ name: String, _ arguments: JSONValue) async -> Result<JSONValue, McpAppToolCallError>)?
    var onDisplayModeChange: ((WidgetEnvironment.DisplayMode) -> Void)?
    fileprivate var loadedDocument: DocumentKey?
    private var generation = 0
    private var inFlightToolCalls: [UUID: Task<Void, Never>] = [:]

    init(
      bridge: WidgetBridge,
      csp: WidgetCSP?,
      defaultAxoCSP: Bool,
      open: @escaping (URL) -> Void,
      onHeight: @escaping (Int) -> Void,
      onToolCall: (@Sendable (_ name: String, _ arguments: JSONValue) async -> Result<JSONValue, McpAppToolCallError>)?,
      onDisplayModeChange: ((WidgetEnvironment.DisplayMode) -> Void)?
    ) {
      self.bridge = bridge
      self.csp = csp
      self.defaultAxoCSP = defaultAxoCSP
      self.open = open
      self.onHeight = onHeight
      self.onToolCall = onToolCall
      self.onDisplayModeChange = onDisplayModeChange
    }

    func cancelInFlightToolCalls() {
      generation &+= 1
      for task in inFlightToolCalls.values { task.cancel() }
      inFlightToolCalls.removeAll()
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
      // Only send legacy theme on initial load; MCP Apps receive hostContext via ui/initialize.
      view.evaluateJavaScript(bridge.environment.legacyThemeScript, completionHandler: nil)
    }

    func webView(
      _ view: WKWebView,
      decidePolicyFor navigation: WKNavigationAction,
      decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
      let url = navigation.request.url
      let raw = url?.absoluteString
      guard let targetFrame = navigation.targetFrame else {
        if navigation.navigationType == .linkActivated, let raw, let safeURL = AgentPage.openLink(raw) {
          open(safeURL)
        }
        decisionHandler(.cancel)
        return
      }
      if targetFrame.isMainFrame {
        let allowed = navigation.navigationType == .other && (raw == "about:blank" || raw == "about:srcdoc")
        decisionHandler(allowed ? .allow : .cancel)
        return
      }
      if raw == "about:srcdoc" || raw?.hasPrefix("about:srcdoc#") == true {
        decisionHandler(.allow)
        return
      }
      // Never allow an `about:srcdoc` widget frame (with or without fragment) to navigate itself off `srcdoc`
      // (would drop its injected CSP or blank out the widget).
      if targetFrame.request.url?.absoluteString.hasPrefix("about:srcdoc") == true {
        decisionHandler(.cancel)
        return
      }
      if raw == "about:blank" {
        decisionHandler(.allow)
        return
      }
      let effectiveCSP = csp ?? (defaultAxoCSP ? .axoDefault : .strict)
      if let url, effectiveCSP.allowsFrameURL(url) {
        decisionHandler(.allow)
      } else {
        decisionHandler(.cancel)
      }
    }

    func webView(
      _ webView: WKWebView,
      createWebViewWith configuration: WKWebViewConfiguration,
      for navigationAction: WKNavigationAction,
      windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
      if navigationAction.navigationType == .linkActivated,
        let raw = navigationAction.request.url?.absoluteString,
        let safeURL = AgentPage.openLink(raw) {
        open(safeURL)
      }
      return nil
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any] else { return }
      let outcome = bridge.handleScriptMessageBody(body)
      if let resized = outcome.resizedHeight { onHeight(resized) }
      if let url = outcome.openURL { open(url) }
      if let mode = outcome.requestedDisplayMode { onDisplayModeChange?(mode) }
      if !outcome.outboundMessages.isEmpty {
        let script = WidgetEnvironment.postMessagesScript(outcome.outboundMessages)
        webView?.evaluateJavaScript(script, completionHandler: nil)
      }
      if let call = outcome.pendingToolCall {
        dispatchToolCall(call)
      }
    }

    private func dispatchToolCall(_ call: WidgetBridge.PendingToolCall) {
      guard let onToolCall else {
        let reply = WidgetBridge.jsonRPCError(
          id: call.id, code: -32_601, message: "Server tool calls are not enabled for this sandboxed app"
        )
        webView?.evaluateJavaScript(WidgetEnvironment.postMessagesScript([reply]), completionHandler: nil)
        return
      }
      guard inFlightToolCalls.count < McpAppToolCallClient.maxConcurrentCalls else {
        let reply = WidgetBridge.jsonRPCError(
          id: call.id, code: -32_603, message: "Too many concurrent MCP App tool calls; try again shortly"
        )
        webView?.evaluateJavaScript(WidgetEnvironment.postMessagesScript([reply]), completionHandler: nil)
        return
      }
      let token = UUID()
      let expectedGeneration = generation
      inFlightToolCalls[token] = Task { [weak self] in
        let result = await onToolCall(call.name, call.arguments)
        guard let self else { return }
        self.inFlightToolCalls.removeValue(forKey: token)
        guard !Task.isCancelled, self.generation == expectedGeneration, let webView = self.webView else { return }
        let reply: JSONValue = switch result {
        case .success(let payload):
          WidgetBridge.jsonRPCResult(id: call.id, result: payload)
        case .failure(let error):
          WidgetBridge.jsonRPCError(id: call.id, code: error.code, message: error.message)
        }
        webView.evaluateJavaScript(WidgetEnvironment.postMessagesScript([reply]), completionHandler: nil)
      }
    }
  }
}
