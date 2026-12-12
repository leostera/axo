import AppKit
import SwiftUI
import WebKit

/// Minimal, isolated MCP Apps (SEP-1865 / 2026-01-26) embedded HTML renderer for inline tool results.
///
/// Untrusted HTML is rendered inside a non-persistent `WKWebView` using a trusted outer shell and an
/// opaque-origin `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" allow="" srcdoc="...">`
/// with a strict offline CSP, zero network/file/system access, no popups/navigations, no exposed tools,
/// and truthful MCP Apps `ui/initialize` + lifecycle/resize/theme/tool notifications.
public struct BubbleAppView: View {
  private let html: String
  private let title: String?
  private let initialHeight: CGFloat
  private let maxHeight: CGFloat
  private let toolContext: BubbleAppToolContext?
  private let prefersBorder: Bool

  @Environment(\.colorScheme) private var colorScheme
  @State private var contentHeight: CGFloat
  @State private var webProcessTerminated = false
  @State private var reloadToken = 0

  public init(
    html: String,
    title: String? = nil,
    initialHeight: CGFloat = BubbleAppLimits.defaultHeight,
    maxHeight: CGFloat = BubbleAppLimits.maxHeight,
    toolContext: BubbleAppToolContext? = nil,
    prefersBorder: Bool = true
  ) {
    let clampedMax = max(BubbleAppLimits.minHeight, min(BubbleAppLimits.maxHeight, maxHeight))
    let clampedInitial = BubbleAppLimits.clampHeight(
      Double(initialHeight),
      fallback: BubbleAppLimits.defaultHeight,
      maxHeight: clampedMax)
    self.html = html
    self.title = title?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.initialHeight = clampedInitial
    self.maxHeight = clampedMax
    self.toolContext = toolContext
    self.prefersBorder = prefersBorder
    _contentHeight = State(initialValue: clampedInitial)
  }

  private var theme: BubbleAppTheme {
    colorScheme == .dark ? .dark : .light
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let title, !title.isEmpty {
        BubbleAppHeaderView(title: title)
      }
      surface
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("bubble-app-view")
    .accessibilityLabel(accessibilityTitle)
    .onChange(of: html) { _, _ in
      contentHeight = initialHeight
      webProcessTerminated = false
    }
  }

  private var accessibilityTitle: String {
    if let title, !title.isEmpty {
      return title
    }
    return "Embedded MCP App"
  }

  @ViewBuilder
  private var surface: some View {
    switch BubbleAppDocument.validateHTML(html) {
    case .failure(let error):
      BubbleAppFallbackView(
        message: fallbackMessage(for: error),
        onReload: nil)
    case .success(let validHTML):
      if webProcessTerminated {
        BubbleAppFallbackView(
          message: "The embedded app stopped unexpectedly.",
          onReload: {
            webProcessTerminated = false
            contentHeight = initialHeight
            reloadToken += 1
          })
      } else {
        webSurface(html: validHTML)
      }
    }
  }

  @ViewBuilder
  private func webSurface(html validHTML: String) -> some View {
    let representable = BubbleAppWebViewRepresentable(
      html: validHTML,
      theme: theme,
      maxHeight: Int(maxHeight.rounded()),
      toolContext: toolContext,
      reloadToken: reloadToken,
      onHeightChange: { nextHeight in
        if contentHeight != nextHeight {
          contentHeight = nextHeight
        }
      },
      onProcessTerminated: {
        webProcessTerminated = true
      }
    )
    .frame(maxWidth: .infinity)
    .frame(height: contentHeight)

    if prefersBorder {
      representable
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .strokeBorder(Color(nsColor: .separatorColor), lineWidth: 1)
        )
    } else {
      representable
    }
  }

  private func fallbackMessage(for error: BubbleAppHTMLValidationError) -> String {
    switch error {
    case .empty:
      return "This embedded app has no HTML content."
    case .exceedsByteLimit:
      return "This embedded app exceeds the maximum safe HTML size."
    }
  }
}

private struct BubbleAppHeaderView: View {
  let title: String

  var body: some View {
    HStack(spacing: 6) {
      Text(title)
        .font(.caption)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .truncationMode(.tail)
      Spacer(minLength: 4)
      Text("Sandboxed App")
        .font(.caption2)
        .foregroundStyle(.tertiary)
    }
  }
}

private struct BubbleAppFallbackView: View {
  let message: String
  let onReload: (() -> Void)?

  var body: some View {
    HStack(spacing: 10) {
      Text(message)
        .font(.callout)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
      if let onReload {
        Button("Reload", action: onReload)
          .buttonStyle(.bordered)
          .controlSize(.small)
      }
    }
    .padding(12)
    .background(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .fill(Color(nsColor: .controlBackgroundColor))
    )
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(Color(nsColor: .separatorColor), lineWidth: 1)
    )
  }
}

// MARK: - AppKit / WebKit Host

private struct BubbleAppWebViewRepresentable: NSViewRepresentable {
  let html: String
  let theme: BubbleAppTheme
  let maxHeight: Int
  let toolContext: BubbleAppToolContext?
  let reloadToken: Int
  let onHeightChange: (CGFloat) -> Void
  let onProcessTerminated: () -> Void

  func makeCoordinator() -> BubbleAppHostController {
    BubbleAppHostController(
      theme: theme,
      maxHeight: maxHeight,
      toolContext: toolContext,
      onHeightChange: onHeightChange,
      onProcessTerminated: onProcessTerminated)
  }

  func makeNSView(context: Context) -> BubbleAppContainerView {
    let controller = context.coordinator
    let webView = controller.attachNewWebView()
    let container = BubbleAppContainerView(webView: webView) { width in
      controller.updateContainerSize(width: width, maxHeight: maxHeight)
    }
    controller.load(html: html, reloadToken: reloadToken)
    return container
  }

  func updateNSView(_ container: BubbleAppContainerView, context: Context) {
    let controller = context.coordinator
    controller.onHeightChange = onHeightChange
    controller.onProcessTerminated = onProcessTerminated
    container.onWidthChange = { width in
      controller.updateContainerSize(width: width, maxHeight: maxHeight)
    }
    controller.updateTheme(theme)
    controller.updateContainerSize(width: container.lastMeasuredWidth, maxHeight: maxHeight)
    controller.updateToolContext(toolContext)
    controller.loadIfChanged(html: html, reloadToken: reloadToken)
  }

  static func dismantleNSView(_ container: BubbleAppContainerView, coordinator: BubbleAppHostController) {
    coordinator.teardown(reason: "view dismantled")
  }
}

/// Hosts the `WKWebView` and reports laid-out width changes without requiring a greedy `GeometryReader`.
@MainActor
final class BubbleAppContainerView: NSView {
  let webView: WKWebView
  var onWidthChange: (Int) -> Void
  private(set) var lastMeasuredWidth: Int?

  init(webView: WKWebView, onWidthChange: @escaping (Int) -> Void) {
    self.webView = webView
    self.onWidthChange = onWidthChange
    super.init(frame: .zero)
    webView.frame = bounds
    webView.autoresizingMask = [.width, .height]
    addSubview(webView)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  override func layout() {
    super.layout()
    let width = Int(bounds.width.rounded())
    guard width > 0, width != lastMeasuredWidth else { return }
    lastMeasuredWidth = width
    onWidthChange(width)
  }
}

/// Breaks the strong reference cycle imposed by `WKUserContentController.add(_:contentWorld:name:)`.
private final class WeakBubbleAppScriptMessageHandler: NSObject, WKScriptMessageHandler {
  private weak var target: WKScriptMessageHandler?

  init(target: WKScriptMessageHandler) {
    self.target = target
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    target?.userContentController(userContentController, didReceive: message)
  }
}

/// Coordinates a hardened `WKWebView` with `BubbleAppBridge` for MCP Apps lifecycle and security.
@MainActor
final class BubbleAppHostController: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  let bridge: BubbleAppBridge
  private(set) weak var webView: WKWebView?
  private var loadedHTML: String?
  private var loadedReloadToken: Int?
  private var isDetached = false

  var onHeightChange: (CGFloat) -> Void
  var onProcessTerminated: () -> Void
  var onDidInitialize: (() -> Void)?
  var onDidTearDown: (() -> Void)?

  init(
    theme: BubbleAppTheme,
    maxHeight: Int = Int(BubbleAppLimits.maxHeight),
    toolContext: BubbleAppToolContext? = nil,
    onHeightChange: @escaping (CGFloat) -> Void = { _ in },
    onProcessTerminated: @escaping () -> Void = {}
  ) {
    self.bridge = BubbleAppBridge(
      hostContext: BubbleAppHostContext(
        theme: theme,
        maxHeight: maxHeight,
        toolInfo: toolContext?.toolInfo),
      toolContext: toolContext)
    self.onHeightChange = onHeightChange
    self.onProcessTerminated = onProcessTerminated
    super.init()
  }

  /// Creates and attaches a hardened, non-persistent `WKWebView` configured for isolated MCP App rendering.
  func attachNewWebView(frame: CGRect = .zero) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.defaultWebpagePreferences.allowsContentJavaScript = true
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
    configuration.preferences.isElementFullscreenEnabled = false
    configuration.preferences.isFraudulentWebsiteWarningEnabled = false
    configuration.mediaTypesRequiringUserActionForPlayback = .all
    configuration.allowsAirPlayForMediaPlayback = false

    let contentController = configuration.userContentController
    contentController.add(
      WeakBubbleAppScriptMessageHandler(target: self),
      contentWorld: .defaultClient,
      name: BubbleAppDocument.messageHandlerName)
    contentController.addUserScript(
      WKUserScript(
        source: BubbleAppDocument.bridgeUserScriptSource,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true,
        in: .defaultClient))

    let view = WKWebView(frame: frame, configuration: configuration)
    view.navigationDelegate = self
    view.uiDelegate = self
    view.allowsBackForwardNavigationGestures = false
    view.allowsLinkPreview = false
    view.allowsMagnification = false
    view.underPageBackgroundColor = .clear
    if #available(macOS 13.3, *) {
      view.isInspectable = false
    }
    applyAppearance(bridge.hostContext.theme, to: view)

    self.webView = view
    self.isDetached = false
    return view
  }

  func load(html: String, reloadToken: Int = 0) {
    guard let webView, !isDetached else { return }
    loadedHTML = html
    loadedReloadToken = reloadToken
    let shell = BubbleAppDocument.buildShellHTML(appHTML: html, theme: bridge.hostContext.theme)
    webView.loadHTMLString(shell, baseURL: nil)
  }

  func loadIfChanged(html: String, reloadToken: Int) {
    guard html != loadedHTML || reloadToken != loadedReloadToken else { return }
    let teardownEffects = bridge.beginTeardown(reason: "content reloaded")
    execute(teardownEffects)
    bridge.reset(hostContext: bridge.hostContext, toolContext: currentToolContext)
    load(html: html, reloadToken: reloadToken)
  }

  private var currentToolContext: BubbleAppToolContext?

  func updateTheme(_ theme: BubbleAppTheme) {
    if let webView {
      applyAppearance(theme, to: webView)
    }
    let effects = bridge.updateTheme(theme)
    if let webView, !isDetached {
      let script = BubbleAppDocument.setShellThemeScript(theme)
      webView.evaluateJavaScript(script, in: nil, in: .defaultClient, completionHandler: nil)
    }
    execute(effects)
  }

  func updateContainerSize(width: Int?, maxHeight: Int) {
    let effects = bridge.updateContainerSize(width: width, maxHeight: maxHeight)
    execute(effects)
  }

  func updateToolContext(_ toolContext: BubbleAppToolContext?) {
    currentToolContext = toolContext
    let effects = bridge.updateToolContext(toolContext)
    execute(effects)
  }

  /// Requests graceful teardown from the app and detaches message handlers.
  func teardown(reason: String = "host unmount") {
    guard !isDetached else { return }
    let effects = bridge.beginTeardown(reason: reason)
    execute(effects)
    isDetached = true
    if let webView {
      webView.configuration.userContentController.removeScriptMessageHandler(
        forName: BubbleAppDocument.messageHandlerName,
        contentWorld: .defaultClient)
      webView.navigationDelegate = nil
      webView.uiDelegate = nil
    }
  }

  /// Sends `ui/resource-teardown` without detaching the WebView immediately (useful for awaiting
  /// the app's teardown response in lifecycle tests or controlled unmount flows).
  func requestTeardown(reason: String = "host unmount") {
    guard !isDetached else { return }
    let effects = bridge.beginTeardown(reason: reason)
    execute(effects)
  }

  // MARK: - Effect execution

  private func execute(_ effects: [BubbleAppBridgeEffect]) {
    for effect in effects {
      switch effect {
      case .send(let message):
        guard let webView, !isDetached,
          let script = BubbleAppDocument.deliverMessageScript(message)
        else { continue }
        webView.evaluateJavaScript(script, in: nil, in: .defaultClient, completionHandler: nil)
      case .resizeHeight(let height):
        onHeightChange(height)
      case .didInitialize:
        onDidInitialize?()
      case .didTearDown:
        onDidTearDown?()
      }
    }
  }

  private func applyAppearance(_ theme: BubbleAppTheme, to webView: WKWebView) {
    let targetName: NSAppearance.Name = theme == .dark ? .darkAqua : .aqua
    if webView.appearance?.name != targetName {
      webView.appearance = NSAppearance(named: targetName)
    }
  }

  // MARK: - WKScriptMessageHandler

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    guard !isDetached,
      message.name == BubbleAppDocument.messageHandlerName,
      message.frameInfo.isMainFrame,
      let jsonString = message.body as? String
    else { return }
    let effects = bridge.receive(jsonString: jsonString)
    execute(effects)
  }

  // MARK: - WKNavigationDelegate

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
  ) {
    let allowed = BubbleAppNavigationPolicy.isAllowed(
      url: navigationAction.request.url,
      navigationType: navigationAction.navigationType,
      hasTargetFrame: navigationAction.targetFrame != nil)
    decisionHandler(allowed ? .allow : .cancel)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationResponse: WKNavigationResponse,
    decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
  ) {
    let raw = navigationResponse.response.url?.absoluteString
    let allowed = raw == "about:blank" || raw == "about:srcdoc"
    decisionHandler(allowed ? .allow : .cancel)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard !isDetached else { return }
    let script = BubbleAppDocument.setShellThemeScript(bridge.hostContext.theme)
    webView.evaluateJavaScript(script, in: nil, in: .defaultClient, completionHandler: nil)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    guard !isDetached else { return }
    onProcessTerminated()
  }

  // MARK: - WKUIDelegate (Deny popups, file panels, JS modals, media capture)

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    nil
  }

  func webView(
    _ webView: WKWebView,
    runOpenPanelWith parameters: WKOpenPanelParameters,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor ([URL]?) -> Void
  ) {
    completionHandler(nil)
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor () -> Void
  ) {
    completionHandler()
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor (Bool) -> Void
  ) {
    completionHandler(false)
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor (String?) -> Void
  ) {
    completionHandler(nil)
  }

  func webView(
    _ webView: WKWebView,
    requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType,
    decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
  ) {
    decisionHandler(.deny)
  }
}
