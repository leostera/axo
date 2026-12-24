import AxoProtocol
import Foundation

/// Sanitized MCP Apps (`io.modelcontextprotocol/ui`) Content Security Policy domains.
/// Never admits wildcards like `*`, non-HTTPS resource origins, loopback/private hosts,
/// Axo's own origin (or wildcards matching it), or CSP-injection characters.
public struct WidgetCSP: Equatable, Sendable {
  public static let maxConnectDomains = 32
  public static let maxResourceDomains = 32
  public static let maxFrameDomains = 16
  public static let maxBaseURIDomains = 8
  public static let defaultBlockedHosts: Set<String> = ["axo.leostera.dev"]

  /// Legacy Axo widget default policy (`webview.ts` / `resources-uploads.ts`).
  public static let axoDefault = WidgetCSP(
    connectDomains: ["https://cdn.jsdelivr.net"],
    resourceDomains: ["https://cdn.jsdelivr.net"],
    frameDomains: [],
    baseURIDomains: []
  )

  /// Strict zero-network default for generic MCP Apps that declare no `_meta.ui.csp`.
  public static let strict = WidgetCSP(
    connectDomains: [],
    resourceDomains: [],
    frameDomains: [],
    baseURIDomains: []
  )

  public let connectDomains: [String]
  public let resourceDomains: [String]
  public let frameDomains: [String]
  public let baseURIDomains: [String]

  public init(
    connectDomains: [String] = [],
    resourceDomains: [String] = [],
    frameDomains: [String] = [],
    baseURIDomains: [String] = [],
    blockedHosts: Set<String> = WidgetCSP.defaultBlockedHosts
  ) {
    let normalizedBlocked = Set(blockedHosts.map { $0.lowercased() }).union(Self.defaultBlockedHosts)
    self.connectDomains = Self.sanitizeList(connectDomains, allowWebSocket: true, limit: Self.maxConnectDomains, blockedHosts: normalizedBlocked)
    self.resourceDomains = Self.sanitizeList(resourceDomains, allowWebSocket: false, limit: Self.maxResourceDomains, blockedHosts: normalizedBlocked)
    self.frameDomains = Self.sanitizeList(frameDomains, allowWebSocket: false, limit: Self.maxFrameDomains, blockedHosts: normalizedBlocked)
    self.baseURIDomains = Self.sanitizeList(baseURIDomains, allowWebSocket: false, limit: Self.maxBaseURIDomains, blockedHosts: normalizedBlocked)
  }

  /// Parses an MCP Apps `_meta.ui.csp` object, dropping any unsafe or malformed entries.
  public static func parse(_ value: JSONValue?, blockedHosts: Set<String> = defaultBlockedHosts) -> WidgetCSP? {
    guard let object = value?.objectValue else { return nil }
    let recognized = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"]
    guard object.keys.contains(where: recognized.contains) || object.isEmpty else { return nil }
    func strings(_ key: String) -> [String] {
      object[key]?.arrayValue?.compactMap(\.stringValue) ?? []
    }
    return WidgetCSP(
      connectDomains: strings("connectDomains"),
      resourceDomains: strings("resourceDomains"),
      frameDomains: strings("frameDomains"),
      baseURIDomains: strings("baseUriDomains"),
      blockedHosts: blockedHosts
    )
  }

  /// Builds the `<meta http-equiv="Content-Security-Policy">` value for an opaque `srcdoc` iframe.
  public var headerValue: String {
    let resources = resourceDomains.isEmpty ? "" : " " + resourceDomains.joined(separator: " ")
    let connect = connectDomains.isEmpty ? "'none'" : connectDomains.joined(separator: " ")
    let frame = frameDomains.isEmpty ? "'none'" : frameDomains.joined(separator: " ")
    let baseURI = baseURIDomains.isEmpty ? "'none'" : baseURIDomains.joined(separator: " ")
    return [
      "default-src 'none'",
      "script-src 'unsafe-inline'\(resources)",
      "style-src 'unsafe-inline'\(resources)",
      "img-src data: blob:\(resources)",
      "font-src data:\(resources)",
      "media-src data: blob:\(resources)",
      "connect-src \(connect)",
      "frame-src \(frame)",
      "worker-src blob:",
      "form-action 'none'",
      "base-uri \(baseURI)",
    ].joined(separator: "; ")
  }

  /// Whether a nested subframe navigation URL is allowed by `frameDomains`.
  public func allowsFrameURL(_ url: URL) -> Bool {
    guard !frameDomains.isEmpty,
      let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
      components.scheme?.lowercased() == "https",
      components.user == nil, components.password == nil,
      let rawHost = components.host?.lowercased(), !rawHost.isEmpty
    else { return false }
    let port = components.port
    for allowed in frameDomains {
      if Self.originMatches(allowed: allowed, host: rawHost, port: port) {
        return true
      }
    }
    return false
  }

  /// Sanitizes a single CSP origin entry (`https://host[:port]`, optional leading `*.`, or `wss://` when allowed).
  public static func sanitizeOrigin(
    _ raw: String,
    allowWebSocket: Bool = false,
    blockedHosts: Set<String> = defaultBlockedHosts
  ) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 255 else { return nil }
    guard trimmed.unicodeScalars.allSatisfy({ scalar in
      scalar.value >= 0x21 && scalar.value <= 0x7E
        && !CharacterSet(charactersIn: ";,'\"<>`\\?#").contains(scalar)
    }) else { return nil }

    let lower = trimmed.lowercased()
    let scheme: String
    let rest: Substring
    if lower.hasPrefix("https://") {
      scheme = "https"
      rest = lower.dropFirst("https://".count)
    } else if allowWebSocket, lower.hasPrefix("wss://") {
      scheme = "wss"
      rest = lower.dropFirst("wss://".count)
    } else {
      return nil
    }

    var authority = rest
    if authority.hasSuffix("/") { authority = authority.dropLast() }
    guard !authority.isEmpty, !authority.contains("/"), !authority.contains("@") else { return nil }

    let hostPart: Substring
    let portPart: Int?
    if let colon = authority.lastIndex(of: ":") {
      hostPart = authority[..<colon]
      let rawPort = authority[authority.index(after: colon)...]
      guard !rawPort.isEmpty, rawPort.allSatisfy(\.isNumber),
        let parsed = Int(rawPort), (1...65_535).contains(parsed)
      else { return nil }
      portPart = parsed
    } else {
      hostPart = authority
      portPart = nil
    }

    guard isSafeHost(String(hostPart), blockedHosts: blockedHosts) else { return nil }
    if let portPart {
      return "\(scheme)://\(hostPart):\(portPart)"
    }
    return "\(scheme)://\(hostPart)"
  }

  private static func sanitizeList(
    _ values: [String],
    allowWebSocket: Bool,
    limit: Int,
    blockedHosts: Set<String>
  ) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for value in values {
      guard out.count < limit,
        let clean = sanitizeOrigin(value, allowWebSocket: allowWebSocket, blockedHosts: blockedHosts),
        seen.insert(clean).inserted
      else { continue }
      out.append(clean)
    }
    return out
  }

  private static func isSafeHost(_ host: String, blockedHosts: Set<String>) -> Bool {
    guard !host.isEmpty, host.count <= 253 else { return false }
    let wildcard = host.hasPrefix("*.")
    let bare = wildcard ? String(host.dropFirst(2)) : host
    guard !bare.contains("*"), !bare.contains("["), !bare.contains("]") else { return false }

    let labels = bare.split(separator: ".", omittingEmptySubsequences: false)
    // Require at least 2 DNS labels (rejects `localhost`, `*.com`, bare intranet names).
    guard labels.count >= 2 else { return false }
    for label in labels {
      guard !label.isEmpty, label.count <= 63,
        label.first != "-", label.last != "-",
        label.unicodeScalars.allSatisfy({ ($0.value >= 0x61 && $0.value <= 0x7A) || ($0.value >= 0x30 && $0.value <= 0x39) || $0 == "-" })
      else { return false }
    }
    // Require a real alphabetic or punycode TLD; rejects decimal, octal, and hex IPv4 literals (e.g. `127.0.0.0x1`).
    guard let tld = labels.last else { return false }
    let validTLD = (tld.count >= 2 && tld.unicodeScalars.allSatisfy { $0.value >= 0x61 && $0.value <= 0x7A })
      || (tld.hasPrefix("xn--") && tld.count > 4)
    guard validTLD else { return false }

    if bare == "localhost" || bare.hasSuffix(".localhost") || bare.hasSuffix(".local") || bare.hasSuffix(".internal") {
      return false
    }
    // Never grant the sandboxed iframe access to Axo's own origin — including wildcards like `*.leostera.dev`.
    for blocked in blockedHosts {
      if bare == blocked || bare.hasSuffix(".\(blocked)") { return false }
      if wildcard && blocked.hasSuffix(".\(bare)") { return false }
    }
    return true
  }

  private static func originMatches(allowed: String, host: String, port: Int?) -> Bool {
    guard allowed.hasPrefix("https://") else { return false }
    let authority = allowed.dropFirst("https://".count)
    let allowedHost: String
    let allowedPort: Int?
    if let colon = authority.lastIndex(of: ":") {
      allowedHost = String(authority[..<colon])
      allowedPort = Int(authority[authority.index(after: colon)...])
    } else {
      allowedHost = String(authority)
      allowedPort = nil
    }
    let normalizedPort = port == 443 ? nil : port
    let normalizedAllowedPort = allowedPort == 443 ? nil : allowedPort
    guard normalizedPort == normalizedAllowedPort else { return false }
    if allowedHost.hasPrefix("*.") {
      let suffix = String(allowedHost.dropFirst(1))
      return host.hasSuffix(suffix) && host.count > suffix.count
    }
    return host == allowedHost
  }
}

/// The only presentation values the native app sends into an opaque widget frame.
public struct WidgetEnvironment: Equatable, Sendable {
  public enum DisplayMode: String, Equatable, Sendable {
    case inline
    case fullscreen
  }

  public let dark: Bool
  public let reducedMotion: Bool
  public let displayMode: DisplayMode
  public let availableDisplayModes: [DisplayMode]

  public init(
    dark: Bool,
    reducedMotion: Bool,
    displayMode: DisplayMode = .inline,
    availableDisplayModes: [DisplayMode]? = nil
  ) {
    self.dark = dark
    self.reducedMotion = reducedMotion
    self.displayMode = displayMode
    self.availableDisplayModes = availableDisplayModes ?? [displayMode]
  }

  private var literal: String {
    "{version:1,colorScheme:'\(dark ? "dark" : "light")',reducedMotion:\(reducedMotion)}"
  }

  /// Standard MCP Apps (`io.modelcontextprotocol/ui`) `hostContext` payload.
  public var mcpHostContext: JSONValue {
    let fg = dark ? "#ffffff" : "#000000"
    let muted = dark ? "#b0b0ba" : "#595962"
    let accent = dark ? "#77b9ff" : "#005abb"
    let border = dark ? "#555555" : "#cccccc"
    let font = "system-ui, -apple-system, sans-serif"
    let mono = "ui-monospace, SFMono-Regular, Menlo, monospace"
    return .object([
      "theme": .string(dark ? "dark" : "light"),
      "displayMode": .string(displayMode.rawValue),
      "availableDisplayModes": .array(availableDisplayModes.map { .string($0.rawValue) }),
      "platform": .string("mobile"),
      "styles": .object([
        "variables": .object([
          "--fg": .string(fg),
          "--bg": .string("transparent"),
          "--muted": .string(muted),
          "--accent": .string(accent),
          "--border": .string(border),
          "--font": .string(font),
          "--mono": .string(mono),
          "--radius": .string("12px"),
          "--color-text-primary": .string(fg),
          "--color-text-secondary": .string(muted),
          "--color-background-primary": .string("transparent"),
          "--color-border-primary": .string(border),
          "--color-accent-primary": .string(accent),
          "--font-sans": .string(font),
          "--font-mono": .string(mono),
          "--border-radius-md": .string("12px"),
        ])
      ]),
      "containerDimensions": .object([
        "maxHeight": .number(4_000),
      ]),
    ])
  }

  /// Standard MCP Apps notification for live theme / presentation changes.
  public var mcpHostContextNotification: JSONValue {
    .object([
      "jsonrpc": .string("2.0"),
      "method": .string("ui/notifications/host-context-changed"),
      "params": mcpHostContext,
    ])
  }

  /// Posts legacy `{ axo: 'theme' }` only (safe before an MCP App completes `ui/initialize`).
  public var legacyThemeScript: String {
    "document.querySelector('iframe')?.contentWindow?.postMessage({axo:'theme',environment:\(literal)},'*')"
  }

  /// Posts both legacy `{ axo: 'theme' }` and standard `ui/notifications/host-context-changed` into the iframe.
  public var updateScript: String {
    let note = Self.jsonLiteral(mcpHostContextNotification)
    return """
    (()=>{const w=document.querySelector('iframe')?.contentWindow;if(!w)return;\
    w.postMessage({axo:'theme',environment:\(literal)},'*');\
    w.postMessage(\(note),'*');})()
    """
  }

  /// Outer-frame `.defaultClient` user script forwarding strictly validated iframe messages to native Swift.
  public static let bridgeUserScript: String = #"""
  (() => {
    const MAX_JSON_BYTES = 256 * 1024;
    addEventListener('message', event => {
      const frame = document.querySelector('iframe');
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.jsonrpc === '2.0' && typeof data.method === 'string' && data.method.length <= 128) {
        try {
          const serialized = JSON.stringify(data);
          if (serialized && serialized.length <= MAX_JSON_BYTES) {
            webkit.messageHandlers.axo.postMessage({ mcpApp: serialized });
          }
        } catch {}
        return;
      }
      if (data.axo === 'size' && Number.isFinite(data.height)) {
        webkit.messageHandlers.axo.postMessage({ axo: 'size', height: data.height });
      } else if (data.axo === 'open' && typeof data.url === 'string' && data.url.length <= 2000) {
        webkit.messageHandlers.axo.postMessage({ axo: 'open', url: data.url });
      }
    });
  })();
  """#

  /// Serializes one JSONValue safely as a JavaScript expression literal.
  public static func jsonLiteral(_ value: JSONValue) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    guard let data = try? encoder.encode(value),
      var text = String(data: data, encoding: .utf8)
    else { return "null" }
    text = text
      .replacingOccurrences(of: "<", with: "\\u003c")
      .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
      .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    return text
  }

  /// Builds a single JS statement that posts one or more JSON-RPC payloads into the opaque iframe in order.
  public static func postMessagesScript(_ payloads: [JSONValue]) -> String {
    guard !payloads.isEmpty else { return "" }
    let calls = payloads.map { "w.postMessage(\(jsonLiteral($0)),'*');" }.joined()
    return "(()=>{const w=document.querySelector('iframe')?.contentWindow;if(!w)return;\(calls)})()"
  }

  /// A trusted, empty viewport around an opaque iframe. The caller never loads agent HTML as the main document.
  /// The outer viewport enforces `frame-src 'none'` so the direct child `srcdoc` iframe cannot navigate to a
  /// remote origin and escape its injected `<meta>` CSP or hijack `bridgeUserScript`.
  public func document(html: String, csp: WidgetCSP? = nil, defaultAxoCSP: Bool = true) -> String {
    let policy = (csp ?? (defaultAxoCSP ? .axoDefault : .strict)).headerValue
    let widget = #"""
    <!doctype html><meta http-equiv="Content-Security-Policy" content="\#(policy)">
    <style>
    :root{--bg:transparent;--font:system-ui,-apple-system,sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,monospace;--radius:12px;--fg:#000;--muted:#595962;--accent:#005abb;--border:#ccc;--color-text-primary:var(--fg);--color-text-secondary:var(--muted);--color-background-primary:var(--bg);--color-border-primary:var(--border);--color-accent-primary:var(--accent);--font-sans:var(--font);--font-mono:var(--mono);--border-radius-md:var(--radius)}
    :root[data-appearance=dark]{--fg:#fff;--muted:#b0b0ba;--accent:#77b9ff;--border:#555}
    html,body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 var(--font)}a{color:var(--accent)}img,svg,canvas{max-width:100%}
    </style><script>(()=>{
      const root=document.documentElement, widget=window.axoWidget={};
      function apply(next){
        const previous=widget.environment;
        if(previous?.colorScheme===next.colorScheme && previous.reducedMotion===next.reducedMotion)return;
        root.style.colorScheme=root.dataset.appearance=next.colorScheme;
        widget.environment=Object.freeze(next);
        dispatchEvent(new CustomEvent('axo:environment',{detail:next}));
      }
      apply(\#(literal));
      addEventListener('message',event=>{if(event.source===parent && event.data?.axo==='theme')apply(event.data.environment)});
      new ResizeObserver(()=>parent.postMessage({axo:'size',height:Math.ceil(root.getBoundingClientRect().height)},'*')).observe(root);
      document.addEventListener('click',event=>{
        const link=event.target.closest?.('a');if(!link)return;
        event.preventDefault();if(link.protocol==='https:')parent.postMessage({axo:'open',url:link.href},'*');
      },true);
    })();</script>
    """# + html
    let attribute = widget.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "\"", with: "&quot;")
    return """
    <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style>
    <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="\(attribute)"></iframe>
    """
  }
}

/// Tool call input & result delivered to an MCP App after `ui/notifications/initialized`.
public struct WidgetToolContext: Equatable, Sendable {
  public let toolName: String
  public let arguments: JSONValue?
  public let result: JSONValue?

  public init(toolName: String, arguments: JSONValue? = nil, result: JSONValue? = nil) {
    self.toolName = toolName
    self.arguments = arguments
    self.result = result
  }

  /// The tool arguments object to send in `ui/notifications/tool-input`.
  /// For `mcpfs_call` wrappers, unwraps the inner upstream tool's `arguments` object and never leaks wrapper keys.
  public var effectiveArguments: JSONValue? {
    if toolName == "mcpfs_call" {
      if let inner = arguments?["arguments"], case .object = inner {
        return inner
      }
      return .object([:])
    }
    guard let arguments, case .object = arguments else { return nil }
    return arguments
  }
}

/// Pure, testable host-side bridge for MCP Apps (`io.modelcontextprotocol/ui`, 2026-01-26)
/// and legacy Axo widget `{ axo: "size" | "open" }` messages.
public struct WidgetBridge: Equatable, Sendable {
  public static let protocolVersion = "2026-01-26"
  public static let extensionID = "io.modelcontextprotocol/ui"
  public static let mimeType = "text/html;profile=mcp-app"

  public struct Outcome: Equatable, Sendable {
    public var handled = false
    public var outboundMessages: [JSONValue] = []
    public var resizedHeight: Int?
    public var openURL: URL?
    public var requestedDisplayMode: WidgetEnvironment.DisplayMode?

    public init(
      handled: Bool = false,
      outboundMessages: [JSONValue] = [],
      resizedHeight: Int? = nil,
      openURL: URL? = nil,
      requestedDisplayMode: WidgetEnvironment.DisplayMode? = nil
    ) {
      self.handled = handled
      self.outboundMessages = outboundMessages
      self.resizedHeight = resizedHeight
      self.openURL = openURL
      self.requestedDisplayMode = requestedDisplayMode
    }
  }

  public var environment: WidgetEnvironment
  public let reservedHeight: Int
  public let toolContext: WidgetToolContext?
  public let hostVersion: String
  public private(set) var initialized = false
  public private(set) var hasMcpSize = false

  public init(
    environment: WidgetEnvironment,
    reservedHeight: Int,
    toolContext: WidgetToolContext? = nil,
    hostVersion: String = "1"
  ) {
    self.environment = environment
    self.reservedHeight = reservedHeight
    self.toolContext = toolContext
    self.hostVersion = hostVersion
  }

  /// Handles a `WKScriptMessage.body` dictionary sent by `WidgetEnvironment.bridgeUserScript`.
  public mutating func handleScriptMessageBody(_ body: [String: Any]) -> Outcome {
    if let serialized = body["mcpApp"] as? String,
      let json = try? JSONDecoder().decode(JSONValue.self, from: Data(serialized.utf8)) {
      return handle(json)
    }
    var outcome = Outcome()
    if let reported = body["height"] as? Double {
      outcome.handled = true
      if !hasMcpSize {
        outcome.resizedHeight = AgentPage.shownHeight(reported, reserved: reservedHeight)
      }
      return outcome
    }
    if let value = body["url"] as? String {
      outcome.handled = true
      outcome.openURL = AgentPage.openLink(value)
      return outcome
    }
    return outcome
  }

  /// Handles one decoded JSON message from the widget iframe (MCP Apps JSON-RPC 2.0 or legacy `{ axo: ... }`).
  public mutating func handle(_ message: JSONValue) -> Outcome {
    guard case .object(let fields) = message else { return Outcome() }
    var outcome = Outcome()

    // Standard MCP Apps JSON-RPC 2.0
    if fields["jsonrpc"]?.stringValue == "2.0", let method = fields["method"]?.stringValue {
      let id: JSONValue? = switch fields["id"] {
      case .string?, .number?: fields["id"]
      default: nil
      }
      func replyResult(_ result: JSONValue) {
        guard let id else { return }
        outcome.outboundMessages.append(.object([
          "jsonrpc": .string("2.0"),
          "id": id,
          "result": result,
        ]))
      }
      func replyError(_ code: Int, _ text: String) {
        guard let id else { return }
        outcome.outboundMessages.append(.object([
          "jsonrpc": .string("2.0"),
          "id": id,
          "error": .object(["code": .number(Double(code)), "message": .string(text)]),
        ]))
      }

      switch method {
      case "ui/initialize":
        replyResult(.object([
          "protocolVersion": .string(Self.protocolVersion),
          "hostInfo": .object(["name": .string("Axo"), "version": .string(hostVersion)]),
          "hostCapabilities": .object([
            "openLinks": .object([:]),
          ]),
          "hostContext": environment.mcpHostContext,
        ]))
        outcome.handled = true
        return outcome

      case "ui/notifications/initialized":
        outcome.handled = true
        // One-shot delivery prevents any late or replayed notification from re-extracting tool payloads.
        guard !initialized else { return outcome }
        initialized = true
        if let args = toolContext?.effectiveArguments {
          outcome.outboundMessages.append(.object([
            "jsonrpc": .string("2.0"),
            "method": .string("ui/notifications/tool-input"),
            "params": .object(["arguments": args]),
          ]))
        }
        if let result = toolContext?.result {
          outcome.outboundMessages.append(.object([
            "jsonrpc": .string("2.0"),
            "method": .string("ui/notifications/tool-result"),
            "params": result,
          ]))
        }
        return outcome

      case "ui/notifications/size-changed":
        if let height = fields["params"]?["height"]?.numberValue {
          hasMcpSize = true
          outcome.resizedHeight = AgentPage.shownHeight(height, reserved: reservedHeight)
        }
        outcome.handled = true
        return outcome

      case "ui/request-display-mode":
        if let raw = fields["params"]?["mode"]?.stringValue,
          let mode = WidgetEnvironment.DisplayMode(rawValue: raw),
          environment.availableDisplayModes.contains(mode) {
          outcome.requestedDisplayMode = mode
          replyResult(.object(["mode": .string(mode.rawValue)]))
        } else {
          replyResult(.object(["mode": .string(environment.displayMode.rawValue)]))
        }
        outcome.handled = true
        return outcome

      case "ui/open-link":
        if let rawURL = fields["params"]?["url"]?.stringValue, let url = AgentPage.openLink(rawURL) {
          outcome.openURL = url
          replyResult(.object([:]))
        } else {
          replyResult(.object(["isError": .bool(true)]))
        }
        outcome.handled = true
        return outcome

      case "ping":
        replyResult(.object([:]))
        outcome.handled = true
        return outcome

      case "tools/call":
        replyError(-32_601, "Server tool calls are not enabled for this sandboxed app")
        outcome.handled = true
        return outcome

      default:
        if method.hasPrefix("ui/") {
          replyError(-32_601, "Unsupported MCP Apps method: \(method)")
          outcome.handled = true
          return outcome
        }
        return outcome
      }
    }

    // Legacy Axo widget messages
    if fields["axo"]?.stringValue == "size", let reported = fields["height"]?.numberValue {
      outcome.handled = true
      if !hasMcpSize {
        outcome.resizedHeight = AgentPage.shownHeight(reported, reserved: reservedHeight)
      }
      return outcome
    }
    if fields["axo"]?.stringValue == "open", let rawURL = fields["url"]?.stringValue {
      outcome.handled = true
      outcome.openURL = AgentPage.openLink(rawURL)
      return outcome
    }
    return outcome
  }
}

/// An HTML document and optional MCP Apps metadata returned when fetching a remote `ui://` resource.
public struct LoadedWidgetResource: Equatable, Sendable {
  public let html: String
  public let csp: WidgetCSP?
  public let prefersBorder: Bool?

  public init(html: String, csp: WidgetCSP? = nil, prefersBorder: Bool? = nil) {
    self.html = html
    self.csp = csp
    self.prefersBorder = prefersBorder
  }

  /// Parses an MCP JSON-RPC `resources/read` response (`application/json` or `text/event-stream` SSE).
  public static func parseMcpReadResponse(_ data: Data) -> LoadedWidgetResource? {
    guard !data.isEmpty, data.count <= AgentPage.maxByteCount + 65_536 else { return nil }
    if let root = try? JSONDecoder().decode(JSONValue.self, from: data),
      let contents = root["result"]?["contents"]?.arrayValue ?? root["contents"]?.arrayValue {
      return parseResourceEntry(contents.first)
    }
    // Streamable HTTP `/mcp` servers may frame JSON-RPC responses as `text/event-stream` SSE events.
    if let text = String(data: data, encoding: .utf8), text.contains("data:") {
      for payload in extractSSEDataPayloads(text) {
        if let payloadData = payload.data(using: .utf8),
          let root = try? JSONDecoder().decode(JSONValue.self, from: payloadData),
          let contents = root["result"]?["contents"]?.arrayValue ?? root["contents"]?.arrayValue,
          let parsed = parseResourceEntry(contents.first) {
          return parsed
        }
      }
    }
    return nil
  }

  private static func extractSSEDataPayloads(_ text: String) -> [String] {
    var payloads: [String] = []
    var current: [String] = []
    for rawLine in text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
      let line = rawLine.hasSuffix("\r") ? rawLine.dropLast() : rawLine
      if line.isEmpty {
        if !current.isEmpty {
          payloads.append(current.joined(separator: "\n"))
          current.removeAll(keepingCapacity: true)
        }
        continue
      }
      if line.hasPrefix("data:") {
        var value = line.dropFirst(5)
        if value.first == " " { value = value.dropFirst() }
        current.append(String(value))
      }
    }
    if !current.isEmpty {
      payloads.append(current.joined(separator: "\n"))
    }
    return payloads
  }

  /// Parses an HTTP resource response (either JSON `{ contents / text / blob / html, _meta }` or raw `text/html`).
  public static func parseHTTPResourceResponse(_ data: Data, contentType: String?) -> LoadedWidgetResource? {
    guard !data.isEmpty, data.count <= AgentPage.maxByteCount + 65_536 else { return nil }
    let baseType = contentType?.split(separator: ";").first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    if baseType == "text/html" {
      guard data.count <= AgentPage.maxByteCount, let html = String(data: data, encoding: .utf8), !html.isEmpty else { return nil }
      return LoadedWidgetResource(html: html)
    }
    if let root = try? JSONDecoder().decode(JSONValue.self, from: data) {
      if let contents = root["contents"]?.arrayValue ?? root["result"]?["contents"]?.arrayValue {
        return parseResourceEntry(contents.first)
      }
      return parseResourceEntry(root)
    }
    return nil
  }

  private static func parseResourceEntry(_ entry: JSONValue?) -> LoadedWidgetResource? {
    guard let entry, case .object = entry else { return nil }
    if let mimeType = entry["mimeType"]?.stringValue {
      let base = mimeType.split(separator: ";").first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
      guard base == "text/html" else { return nil }
    }
    let html: String?
    if let text = entry["text"]?.stringValue ?? entry["html"]?.stringValue {
      html = text
    } else if let blob = entry["blob"]?.stringValue,
      let decoded = Data(base64Encoded: blob),
      decoded.count <= AgentPage.maxByteCount,
      let utf8 = String(data: decoded, encoding: .utf8) {
      html = utf8
    } else {
      html = nil
    }
    guard let html, !html.isEmpty, html.utf8.count <= AgentPage.maxByteCount else { return nil }
    let uiMeta = entry["_meta"]?["ui"] ?? entry["ui"]
    let csp = WidgetCSP.parse(uiMeta?["csp"] ?? entry["csp"])
    let prefersBorder = uiMeta?["prefersBorder"]?.boolValue ?? entry["prefersBorder"]?.boolValue
    return LoadedWidgetResource(html: html, csp: csp, prefersBorder: prefersBorder)
  }
}
