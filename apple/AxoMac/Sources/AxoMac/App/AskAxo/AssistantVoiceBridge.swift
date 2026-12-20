import WebKit

/// A one-way call to the assistant in the dedicated top-level Ask Axo window. Neither a
/// Cloudflare sign-in page nor another chat should ever receive a transcript.
@MainActor
final class AssistantVoiceBridge {
  enum Receipt: String { case waiting, sent, draft, busy, failed }

  weak var webView: WKWebView?
  var committedURL: URL?

  func detach(_ view: WKWebView) {
    guard webView === view else { return }
    webView = nil
    committedURL = nil
  }

  func focusAssistant() {
    guard let webView, let url = webView.url, Self.isAxo(url),
          !url.path.hasPrefix("/api/auth/"), url != AskAxoView.embeddedURL else { return }
    webView.load(URLRequest(url: AskAxoView.embeddedURL))
  }

  private static func isAxo(_ url: URL) -> Bool {
    url.scheme == "https" && url.host == AskAxoView.embeddedURL.host &&
      url.port == nil && url.user == nil && url.password == nil
  }

  static func canDeliver(committed: URL?, current: URL?) -> Bool {
    guard let committed, isAxo(committed) else { return false }
    return current == AskAxoView.embeddedURL
  }

  func deliver(id: UUID, text: String, wav: String) async -> Receipt {
    guard let webView, !webView.isLoading,
          Self.canDeliver(committed: committedURL, current: webView.url) else { return .waiting }
    // Check again inside the page in case the URL changed between event loops.
    let result = try? await webView.callAsyncJavaScript("""
      if (location.href !== "https://axo.leostera.dev/app/assistant?surface=bubble" ||
          typeof window.axoAssistantVoice !== "function") return "waiting";
      return await window.axoAssistantVoice(id, text, wav);
      """, arguments: ["id": id.uuidString, "text": text, "wav": wav], in: nil, contentWorld: .page)
    // After an exception the send might already have happened. Never retry it.
    return (result as? String).flatMap(Receipt.init(rawValue:)) ?? .failed
  }
}
