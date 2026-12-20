import SwiftUI
import WebKit

/// The unified Ask Axo surface: the same account assistant as the web app, paired with
/// native Apple Speech dictation (global hold-to-talk and open-mic).
struct AskAxoView: View {
  static let browserURL = URL(string: "https://axo.leostera.dev/app/assistant")!
  /// The web app registers `window.axoAssistantVoice` specifically on `?surface=bubble`.
  static let embeddedURL = browserURL.appending(queryItems: [.init(name: "surface", value: "bubble")])

  enum Phase { case loading, ready, failed }
  @State private var phase = Phase.loading
  let dictation: AssistantDictation

  var body: some View {
    VStack(spacing: 0) {
      AssistantDictationStatus(dictation: dictation)
      page.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  @ViewBuilder private var page: some View {
    if phase == .failed {
      ContentUnavailableView {
        Label("Couldn’t open Axo", systemImage: "exclamationmark.bubble")
      } description: {
        Text("Check your connection or sign in using your browser.")
      } actions: {
        Button("Try Again") { phase = .loading }
        Link("Open in Browser", destination: Self.browserURL)
      }
    } else {
      AssistantWebView(phase: $phase, bridge: dictation.bridge)
        .overlay {
          if phase == .loading { ProgressView("Opening Axo…") }
        }
    }
  }
}

/// Dedicated WebKit container for Ask Axo with its own persistent sign-in store
/// and no native JS message handlers.
struct AssistantWebView: NSViewRepresentable {
  @Binding var phase: AskAxoView.Phase
  let bridge: AssistantVoiceBridge

  static func configuration() -> WKWebViewConfiguration {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = WKWebsiteDataStore(
      forIdentifier: UUID(uuidString: "C93E051B-99E6-4305-B67A-160780AE8218")!
    )
    return configuration
  }

  func makeCoordinator() -> Coordinator { Coordinator(phase: $phase, bridge: bridge) }

  func makeNSView(context: Context) -> WKWebView {
    let webView = WKWebView(frame: .zero, configuration: Self.configuration())
    bridge.webView = webView
    webView.navigationDelegate = context.coordinator
    webView.load(URLRequest(url: AskAxoView.embeddedURL))
    return webView
  }

  func updateNSView(_ webView: WKWebView, context: Context) {}

  static func dismantleNSView(_ webView: WKWebView, coordinator: Coordinator) {
    coordinator.bridge.detach(webView)
    webView.navigationDelegate = nil
    webView.stopLoading()
  }

  @MainActor final class Coordinator: NSObject, WKNavigationDelegate {
    private var phase: Binding<AskAxoView.Phase>
    let bridge: AssistantVoiceBridge

    init(phase: Binding<AskAxoView.Phase>, bridge: AssistantVoiceBridge) {
      self.phase = phase
      self.bridge = bridge
    }

    func webView(
      _ webView: WKWebView,
      decidePolicyFor action: WKNavigationAction,
      decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
      let url = action.request.url
      if let frame = action.targetFrame, Self.allowed(url, mainFrame: frame.isMainFrame) {
        decisionHandler(.allow)
        return
      }
      decisionHandler(.cancel)
      if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame,
         let url, url.scheme == "https", url.user == nil, url.password == nil {
        NSWorkspace.shared.open(url)
      } else if action.targetFrame?.isMainFrame == true {
        phase.wrappedValue = .failed
      }
    }

    // Recheck the final destination after server-side redirects.
    func webView(
      _ webView: WKWebView,
      decidePolicyFor response: WKNavigationResponse,
      decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
    ) {
      let status = (response.response as? HTTPURLResponse)?.statusCode ?? 200
      let allowed = Self.allowed(response.response.url, mainFrame: response.isForMainFrame)
        && (!response.isForMainFrame || (status < 400 && response.canShowMIMEType))
      decisionHandler(allowed ? .allow : .cancel)
      if !allowed && response.isForMainFrame { phase.wrappedValue = .failed }
    }

    static func allowed(_ url: URL?, mainFrame: Bool) -> Bool {
      guard let url else { return false }
      // Web sign-in challenges and sandboxed results can use child frames.
      if !mainFrame && ["about:blank", "about:srcdoc"].contains(url.absoluteString) { return true }
      guard url.scheme == "https", url.port == nil || url.port == 443,
            url.user == nil, url.password == nil else { return false }
      return url.host == AskAxoView.browserURL.host || url.host == "dash.cloudflare.com"
        || (!mainFrame && url.host == "challenges.cloudflare.com")
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
      bridge.committedURL = webView.url
      phase.wrappedValue = .ready
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
      if (error as? URLError)?.code != .cancelled { phase.wrappedValue = .failed }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      if (error as? URLError)?.code != .cancelled { phase.wrappedValue = .failed }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { phase.wrappedValue = .failed }
  }
}
