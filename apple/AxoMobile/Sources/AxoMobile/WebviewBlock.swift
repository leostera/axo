import AxoMobileModel
import SafariServices
import SwiftUI
import WebKit

/// An agent's page, drawn by the app above a sandboxed web view. The page never becomes the app.
struct WebviewBlock: View {
  let page: AgentPage
  @Environment(\.assetLoader) private var assets
  @Environment(\.colorScheme) private var colorScheme
  @State private var height: Int
  @State private var document: String?
  @State private var failed = false
  @State private var fullScreen = false
  @State private var pendingLink: URL?

  init(page: AgentPage) {
    self.page = page
    _height = State(initialValue: page.height)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("Page by the agent · \(page.title)")
        .font(.caption)
        .foregroundStyle(.secondary)
      Group {
        if let document, !failed {
          AgentWebView(html: document, scheme: colorScheme, height: $height, open: { pendingLink = $0 })
            .frame(height: CGFloat(height))
        } else {
          Text(failed ? "This page could not be loaded. \(page.alt)" : page.alt)
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: CGFloat(page.height), alignment: .topLeading)
        }
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("agent-page")
    .contextMenu {
      Button("Open") { fullScreen = true }
      Button("Copy link") { UIPasteboard.general.url = page.openURL }
    }
    .task(id: page.hex) { await load() }
    .sheet(isPresented: $fullScreen) {
      NavigationStack {
        Group {
          if let document {
            AgentWebView(html: document, scheme: colorScheme, height: .constant(page.height), open: { pendingLink = $0 })
          } else {
            Text(page.alt)
          }
        }
        .navigationTitle("Page by the agent")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { fullScreen = false } } }
      }
    }
    .confirmationDialog("Open \(pendingLink?.host ?? "this link")?", isPresented: Binding(
      get: { pendingLink != nil },
      set: { if !$0 { pendingLink = nil } }
    )) {
      if let pendingLink {
        Button("Open") { UIApplication.shared.open(pendingLink); self.pendingLink = nil }
      }
      Button("Cancel", role: .cancel) { pendingLink = nil }
    }
  }

  private func load() async {
    guard let assets, let data = try? await assets.load(page.hex), data.count == page.byteCount,
      data.count <= 8 * 1024 * 1024, let html = String(data: data, encoding: .utf8)
    else { failed = true; return }
    document = WebviewDocument.make(html, scheme: colorScheme)
  }
}

enum WebviewDocument {
  static func make(_ html: String, scheme: ColorScheme) -> String {
    let theme = scheme == .dark ? "dark" : "light"
    let bootstrap = #"<script>addEventListener("load",function(){const root=document.documentElement;root.style.colorScheme="\#(theme)";function report(){webkit.messageHandlers.axo.postMessage({axo:"size",height:Math.ceil(root.getBoundingClientRect().height)});}new ResizeObserver(report).observe(root);report();document.addEventListener("click",function(event){const link=event.target&&event.target.closest&&event.target.closest("a");if(!link)return;event.preventDefault();try{const url=new URL(link.href);if(url.protocol==="https:")webkit.messageHandlers.axo.postMessage({axo:"open",url:url.toString()});}catch(error){}},true);});</script>"#
    let policy = #"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline' https://cdn.jsdelivr.net; img-src data: blob: https://cdn.jsdelivr.net; font-src data: https://cdn.jsdelivr.net; connect-src https://cdn.jsdelivr.net; form-action 'none'; base-uri 'none'">"#
    if html.range(of: "<head", options: .caseInsensitive) != nil {
      return html.replacingOccurrences(of: "<head>", with: "<head>\(policy)\(bootstrap)", options: .caseInsensitive)
    }
    return "<!doctype html><html><head>\(policy)\(bootstrap)</head><body>\(html)</body></html>"
  }
}

private struct AgentWebView: UIViewRepresentable {
  let html: String
  let scheme: ColorScheme
  @Binding var height: Int
  let open: (URL) -> Void

  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.defaultWebpagePreferences.allowsContentJavaScript = true
    configuration.userContentController.add(context.coordinator, name: "axo")
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = context.coordinator
    view.isOpaque = false
    view.backgroundColor = .clear
    view.scrollView.isScrollEnabled = false
    view.loadHTMLString(html, baseURL: nil)
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {
    context.coordinator.open = open
    context.coordinator.onHeight = { height = AgentPage.shownHeight($0, reserved: height) }
  }

  func makeCoordinator() -> Coordinator {
    Coordinator(open: open, onHeight: { height = AgentPage.shownHeight($0, reserved: height) })
  }

  final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    var open: (URL) -> Void
    var onHeight: (Double) -> Void
    init(open: @escaping (URL) -> Void, onHeight: @escaping (Double) -> Void) {
      self.open = open
      self.onHeight = onHeight
    }

    func webView(_ view: WKWebView, decidePolicyFor navigation: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
      decisionHandler(navigation.navigationType == .other ? .allow : .cancel)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      guard let body = message.body as? [String: Any] else { return }
      if body["axo"] as? String == "size", let reported = body["height"] as? Double { onHeight(reported) }
      if body["axo"] as? String == "open", let value = body["url"] as? String, let url = AgentPage.openLink(value) { open(url) }
    }
  }
}
