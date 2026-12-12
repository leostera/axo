import Foundation
import WebKit

/// Validation failure for untrusted inline MCP App HTML payloads.
public enum BubbleAppHTMLValidationError: Error, Equatable, Sendable {
  case empty
  case exceedsByteLimit(actual: Int, limit: Int)
}

/// Builds the isolated double-frame document and host-side bridge scripts for untrusted MCP App HTML.
///
/// Security model:
/// - The outer document is a minimal static trusted shell with an offline CSP (`connect-src 'none'`, `frame-src about:`).
/// - Untrusted HTML is placed inside an opaque-origin `<iframe sandbox="allow-scripts" allow="" referrerpolicy="no-referrer" srcdoc="...">`.
/// - A strict offline CSP is prepended before any untrusted markup so it commits to `<head>` first and cannot be loosened.
/// - The native `WKScriptMessageHandler` is registered exclusively in `WKContentWorld.defaultClient` on the main frame.
public enum BubbleAppDocument {
  public static let messageHandlerName = "bubbleApp"
  public static let iframeElementID = "bubble-app-frame"
  public static let sandboxAttribute = "allow-scripts"

  /// Strict offline Content Security Policy prepended inside the untrusted `srcdoc` frame.
  /// Allows inline script/style and inline `data:`/`blob:` media/images/fonts only; denies all network,
  /// file, frame, worker, plugin, form, and base-URI capabilities.
  public static let innerCSP = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "manifest-src 'none'",
  ].joined(separator: "; ")

  /// Restrictive offline Content Security Policy for the outer trusted shell document.
  /// Note: per CSP3, `srcdoc` iframes inherit their parent document's CSP (intersected with `innerCSP`),
  /// so the outer policy permits inline scripts/styles and `data:`/`blob:` media for the `srcdoc` child
  /// while strictly denying all network/file origins, plugins, forms, and base URIs.
  public static let outerCSP = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "frame-src about:",
    "connect-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "manifest-src 'none'",
  ].joined(separator: "; ")

  public static func validateHTML(
    _ html: String,
    maxBytes: Int = BubbleAppLimits.maxHTMLBytes
  ) -> Result<String, BubbleAppHTMLValidationError> {
    let byteCount = html.utf8.count
    if byteCount > maxBytes {
      return .failure(.exceedsByteLimit(actual: byteCount, limit: maxBytes))
    }
    if html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return .failure(.empty)
    }
    return .success(html)
  }

  /// Prepends our strict CSP meta tag before any untrusted markup so HTML5 parsing commits it first.
  public static func buildInnerHTML(appHTML: String) -> String {
    let stripped = appHTML.hasPrefix("\u{FEFF}") ? String(appHTML.dropFirst()) : appHTML
    return "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"\(innerCSP)\">\(stripped)"
  }

  /// Escapes HTML for safe embedding inside a double-quoted `srcdoc="..."` attribute.
  public static func escapeSrcdocAttribute(_ html: String) -> String {
    html
      .replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "\"", with: "&quot;")
  }

  /// Wraps untrusted HTML inside a trusted, transparent shell containing a sandboxed opaque iframe.
  public static func buildShellHTML(appHTML: String, theme: BubbleAppTheme) -> String {
    let innerHTML = buildInnerHTML(appHTML: appHTML)
    let escapedSrcdoc = escapeSrcdocAttribute(innerHTML)
    let colorScheme = theme.rawValue
    return """
      <!doctype html>
      <html>
      <head>
      <meta charset="utf-8">
      <meta name="color-scheme" content="light dark">
      <meta http-equiv="Content-Security-Policy" content="\(outerCSP)">
      <style>
      :root{color-scheme:\(colorScheme)}
      html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}
      #\(iframeElementID){display:block;width:100%;height:100%;border:0;background:transparent;color-scheme:\(colorScheme)}
      </style>
      </head>
      <body>
      <iframe id="\(iframeElementID)" sandbox="\(sandboxAttribute)" referrerpolicy="no-referrer" allow="" srcdoc="\(escapedSrcdoc)"></iframe>
      </body>
      </html>
      """
  }

  /// User script injected at document start into the main frame's `.defaultClient` content world ONLY.
  /// Bridges JSON-RPC 2.0 `postMessage` frames strictly between `#bubble-app-frame` and native Swift.
  public static var bridgeUserScriptSource: String {
    """
    (() => {
      const FRAME_ID = "\(iframeElementID)";
      const MAX_BYTES = \(BubbleAppLimits.maxIncomingMessageBytes);
      const encoder = new TextEncoder();

      function appFrame() {
        return document.getElementById(FRAME_ID);
      }

      window.addEventListener("message", event => {
        const frame = appFrame();
        if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
        const data = event.data;
        if (!data || typeof data !== "object" || Array.isArray(data)) return;
        if (data.jsonrpc !== "2.0") return;
        let serialized;
        try {
          serialized = JSON.stringify(data);
        } catch {
          return;
        }
        if (typeof serialized !== "string") return;
        if (encoder.encode(serialized).length > MAX_BYTES) return;
        try {
          window.webkit?.messageHandlers?.\(messageHandlerName)?.postMessage(serialized);
        } catch {
          // Ignore post failures during teardown.
        }
      });

      Object.defineProperty(window, "__bubbleAppHost", {
        configurable: false,
        enumerable: false,
        writable: false,
        value: Object.freeze({
          deliver(message) {
            const frame = appFrame();
            if (!frame || !frame.contentWindow) return false;
            frame.contentWindow.postMessage(message, "*");
            return true;
          },
          setTheme(theme) {
            if (theme !== "light" && theme !== "dark") return;
            document.documentElement.style.colorScheme = theme;
            const frame = appFrame();
            if (frame) frame.style.colorScheme = theme;
          }
        })
      });
    })();
    """
  }

  /// JavaScript evaluated in `.defaultClient` to post one JSON-RPC message into the sandboxed iframe.
  public static func deliverMessageScript(_ message: [String: BubbleAppJSON]) -> String? {
    guard let encoded = BubbleAppJSON.object(message).toJSONString() else { return nil }
    return "window.__bubbleAppHost?.deliver(\(encoded));"
  }

  /// JavaScript evaluated in `.defaultClient` to keep outer shell `color-scheme` synchronized.
  public static func setShellThemeScript(_ theme: BubbleAppTheme) -> String {
    "window.__bubbleAppHost?.setTheme('\(theme.rawValue)');"
  }
}

/// Strict navigation policy for the embedded `WKWebView`.
/// Only allows loading the initial synthetic `about:blank` shell and its `about:srcdoc` iframe.
public enum BubbleAppNavigationPolicy {
  public static func isAllowed(
    url: URL?,
    navigationType: WKNavigationType,
    hasTargetFrame: Bool
  ) -> Bool {
    guard hasTargetFrame, navigationType == .other, let raw = url?.absoluteString else {
      return false
    }
    return raw == "about:blank" || raw == "about:srcdoc"
  }
}
