import AxoMobileModel
import SwiftUI
import WebKit

struct WidgetWebView: UIViewRepresentable {
  let html: String
  @Binding var height: Int
  let open: (URL) -> Void
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reducedMotion

  private var presentation: WidgetEnvironment { .init(dark: scheme == .dark, reducedMotion: reducedMotion) }

  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    let scripts = configuration.userContentController
    // Only our viewport sees the native handler. The widget can request a size or an https link.
    scripts.add(context.coordinator, contentWorld: .defaultClient, name: "axo")
    scripts.addUserScript(WKUserScript(source: """
      addEventListener('message', event => {
        if(event.source !== document.querySelector('iframe')?.contentWindow)return;
        const data=event.data;
        if(data?.axo==='size' && Number.isFinite(data.height))webkit.messageHandlers.axo.postMessage({height:data.height});
        if(data?.axo==='open' && typeof data.url==='string' && data.url.length<=2000)webkit.messageHandlers.axo.postMessage({url:data.url});
      });
      """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = context.coordinator
    view.isOpaque = false
    view.backgroundColor = .clear
    view.allowsLinkPreview = false
    view.scrollView.isScrollEnabled = false
    view.loadHTMLString(presentation.document(html: html), baseURL: nil)
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {
    context.coordinator.open = open
    context.coordinator.onHeight = { height = AgentPage.shownHeight($0, reserved: height) }
    if context.coordinator.presentation != presentation {
      context.coordinator.presentation = presentation
      view.evaluateJavaScript(presentation.updateScript, completionHandler: nil)
    }
  }

  func makeCoordinator() -> Coordinator {
    Coordinator(presentation: presentation, open: open, onHeight: { height = AgentPage.shownHeight($0, reserved: height) })
  }

  final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    var presentation: WidgetEnvironment
    var open: (URL) -> Void
    var onHeight: (Double) -> Void

    init(presentation: WidgetEnvironment, open: @escaping (URL) -> Void, onHeight: @escaping (Double) -> Void) {
      self.presentation = presentation
      self.open = open
      self.onHeight = onHeight
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
      view.evaluateJavaScript(presentation.updateScript, completionHandler: nil)
    }

    func webView(_ view: WKWebView, decidePolicyFor navigation: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
      let url = navigation.request.url?.absoluteString
      let allowed = navigation.navigationType == .other && (url == "about:blank" || url == "about:srcdoc")
      decisionHandler(allowed ? .allow : .cancel)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any] else { return }
      if let reported = body["height"] as? Double { onHeight(reported) }
      if let value = body["url"] as? String, let url = AgentPage.openLink(value) { open(url) }
    }
  }
}
