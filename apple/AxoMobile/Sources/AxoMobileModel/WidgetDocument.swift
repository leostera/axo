import AxoClient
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

  /// A validated interactive `tools/call` request emitted by an authorized upstream MCP App.
  public struct PendingToolCall: Equatable, Sendable {
    public let id: JSONValue
    public let name: String
    public let arguments: JSONValue

    public init(id: JSONValue, name: String, arguments: JSONValue) {
      self.id = id
      self.name = name
      self.arguments = arguments
    }
  }

  public struct Outcome: Equatable, Sendable {
    public var handled = false
    public var outboundMessages: [JSONValue] = []
    public var resizedHeight: Int?
    public var openURL: URL?
    public var requestedDisplayMode: WidgetEnvironment.DisplayMode?
    public var pendingToolCall: PendingToolCall?

    public init(
      handled: Bool = false,
      outboundMessages: [JSONValue] = [],
      resizedHeight: Int? = nil,
      openURL: URL? = nil,
      requestedDisplayMode: WidgetEnvironment.DisplayMode? = nil,
      pendingToolCall: PendingToolCall? = nil
    ) {
      self.handled = handled
      self.outboundMessages = outboundMessages
      self.resizedHeight = resizedHeight
      self.openURL = openURL
      self.requestedDisplayMode = requestedDisplayMode
      self.pendingToolCall = pendingToolCall
    }
  }

  public var environment: WidgetEnvironment
  public let reservedHeight: Int
  public let toolContext: WidgetToolContext?
  public let hostVersion: String
  public let serverToolsEnabled: Bool
  public private(set) var initialized = false
  public private(set) var hasMcpSize = false

  public init(
    environment: WidgetEnvironment,
    reservedHeight: Int,
    toolContext: WidgetToolContext? = nil,
    hostVersion: String = "1",
    serverToolsEnabled: Bool = false
  ) {
    self.environment = environment
    self.reservedHeight = reservedHeight
    self.toolContext = toolContext
    self.hostVersion = hostVersion
    self.serverToolsEnabled = serverToolsEnabled
  }

  /// Builds a JSON-RPC 2.0 success response message to post back into the widget iframe.
  public static func jsonRPCResult(id: JSONValue, result: JSONValue) -> JSONValue {
    .object([
      "jsonrpc": .string("2.0"),
      "id": id,
      "result": result,
    ])
  }

  /// Builds a JSON-RPC 2.0 error response message to post back into the widget iframe.
  public static func jsonRPCError(id: JSONValue, code: Int, message: String) -> JSONValue {
    .object([
      "jsonrpc": .string("2.0"),
      "id": id,
      "error": .object(["code": .number(Double(code)), "message": .string(message)]),
    ])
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
      case .string(let s)? where s.utf8.count <= 256: .string(s)
      case .number(let n)? where n.isFinite: .number(n)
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
        var hostCapabilities: [String: JSONValue] = [
          "openLinks": .object([:]),
        ]
        if serverToolsEnabled {
          hostCapabilities["serverTools"] = .object([:])
        }
        replyResult(.object([
          "protocolVersion": .string(Self.protocolVersion),
          "hostInfo": .object(["name": .string("Axo"), "version": .string(hostVersion)]),
          "hostCapabilities": .object(hostCapabilities),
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
        outcome.handled = true
        guard serverToolsEnabled else {
          replyError(-32_601, "Server tool calls are not enabled for this sandboxed app")
          return outcome
        }
        guard let id else { return outcome }
        guard let toolName = AgentPage.validMcpfsToolName(fields["params"]?["name"]?.stringValue) else {
          replyError(-32_602, "tools/call requires a valid non-empty tool name")
          return outcome
        }
        let rawArgs = fields["params"]?["arguments"]
        let validatedArgs: JSONValue
        if let rawArgs {
          switch McpAppToolCallClient.validateArguments(rawArgs) {
          case .success(let obj):
            validatedArgs = obj
          case .failure(let error):
            replyError(error.code, error.message)
            return outcome
          }
        } else {
          validatedArgs = .object([:])
        }
        outcome.pendingToolCall = PendingToolCall(id: id, name: toolName, arguments: validatedArgs)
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
  /// Optional upstream server provenance returned by `GET /api/v1/account/mcpfs/resources/read`.
  public let server: String?
  /// True only when fetched via the authenticated `/api/v1/account/mcpfs/resources/read` JSON proxy.
  public let fromMcpfsProxy: Bool
  /// True when the response carried a `server` field that failed validation (forces fail-closed denial).
  public let serverProvenanceInvalid: Bool

  public init(
    html: String,
    csp: WidgetCSP? = nil,
    prefersBorder: Bool? = nil,
    server: String? = nil,
    fromMcpfsProxy: Bool = false,
    serverProvenanceInvalid: Bool = false
  ) {
    self.html = html
    self.csp = csp
    self.prefersBorder = prefersBorder
    self.server = server
    self.fromMcpfsProxy = fromMcpfsProxy
    self.serverProvenanceInvalid = serverProvenanceInvalid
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
  public static func parseHTTPResourceResponse(
    _ data: Data,
    contentType: String?,
    fromMcpfsProxy: Bool = false
  ) -> LoadedWidgetResource? {
    guard !data.isEmpty, data.count <= AgentPage.maxByteCount + 65_536 else { return nil }
    let baseType = contentType?.split(separator: ";").first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    if baseType == "text/html" {
      guard data.count <= AgentPage.maxByteCount, let html = String(data: data, encoding: .utf8), !html.isEmpty else { return nil }
      // Worker's `/api/v1/account/mcpfs/resources/read` returns JSON; raw HTML never grants mcpfs proxy provenance.
      return LoadedWidgetResource(html: html, fromMcpfsProxy: false)
    }
    if let root = try? JSONDecoder().decode(JSONValue.self, from: data) {
      let outerServer = root["server"]
      let resultServer = root["result"]?["server"]
      if let contents = root["contents"]?.arrayValue ?? root["result"]?["contents"]?.arrayValue {
        return parseResourceEntry(
          contents.first,
          outerServer: outerServer,
          resultServer: resultServer,
          isWrappedEnvelope: true,
          fromMcpfsProxy: fromMcpfsProxy
        )
      }
      return parseResourceEntry(
        root,
        outerServer: outerServer,
        resultServer: resultServer,
        isWrappedEnvelope: false,
        fromMcpfsProxy: fromMcpfsProxy
      )
    }
    return nil
  }

  private static func parseResourceEntry(
    _ entry: JSONValue?,
    outerServer: JSONValue? = nil,
    resultServer: JSONValue? = nil,
    isWrappedEnvelope: Bool = false,
    fromMcpfsProxy: Bool = false
  ) -> LoadedWidgetResource? {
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
    var server: String? = nil
    var serverProvenanceInvalid = false
    if fromMcpfsProxy {
      // Trusted outer Worker `server` always takes precedence; explicit `null`, invalid values,
      // or any conflict across outer / `result` / inner `contents[0]` `server` fields fails closed.
      let envelopeServer = outerServer ?? resultServer
      let rawAuthoritative: JSONValue? = isWrappedEnvelope ? (envelopeServer ?? entry["server"]) : envelopeServer
      if let rawAuthoritative {
        if let valid = AgentPage.validMcpfsServerName(rawAuthoritative.stringValue) {
          server = valid
        } else {
          serverProvenanceInvalid = true
        }
      }
      var secondaryCandidates: [JSONValue] = []
      if outerServer != nil, let resultServer { secondaryCandidates.append(resultServer) }
      if isWrappedEnvelope, let innerServer = entry["server"] { secondaryCandidates.append(innerServer) }
      for candidate in secondaryCandidates where candidate != .null {
        if let valid = AgentPage.validMcpfsServerName(candidate.stringValue) {
          if let server, server != valid {
            serverProvenanceInvalid = true
          }
        } else {
          serverProvenanceInvalid = true
        }
      }
    }
    return LoadedWidgetResource(
      html: html,
      csp: csp,
      prefersBorder: prefersBorder,
      server: server,
      fromMcpfsProxy: fromMcpfsProxy,
      serverProvenanceInvalid: serverProvenanceInvalid
    )
  }
}

/// JSON-RPC 2.0 error returned to an MCP App when an interactive `tools/call` request fails.
public struct McpAppToolCallError: Error, Equatable, Sendable {
  public let code: Int
  public let message: String

  public init(code: Int, message: String) {
    self.code = code
    self.message = message
  }
}

/// Client for authenticated `POST /api/v1/account/mcpfs/tools/call` interactive MCP App tool calls.
/// Mirrors `MCPFS_UI_TOOL_CALL_LIMITS` and `mcpfsUiToolCallRequestSchema` / `mcpfsUiToolCallResponseSchema`.
public enum McpAppToolCallClient {
  public static let maxRequestBytes = 64 * 1024
  public static let maxArgumentsBytes = 32 * 1024
  public static let maxJSONDepth = 16
  public static let maxJSONNodes = 4_096
  public static let maxResultJSONNodes = 16_384
  public static let maxContentBlocks = 64
  public static let maxResultBytes = 256 * 1024
  public static let maxConcurrentCalls = 6
  public static let timeoutSeconds: TimeInterval = 35
  private static let forbiddenKeys: Set<String> = ["__proto__", "constructor", "prototype"]

  /// Validates that `arguments` is a plain JSON object within depth, node, and 32 KiB limits.
  public static func validateArguments(_ value: JSONValue) -> Result<JSONValue, McpAppToolCallError> {
    guard case .object = value else {
      return .failure(.init(code: -32_602, message: "arguments must be a JSON object"))
    }
    var nodes = 0
    if let reason = validateJSONNode(value, depth: 0, nodes: &nodes) {
      return .failure(.init(code: -32_602, message: reason))
    }
    guard let encoded = try? JSONEncoder().encode(value) else {
      return .failure(.init(code: -32_602, message: "arguments could not be serialized as JSON"))
    }
    guard encoded.count <= maxArgumentsBytes else {
      return .failure(.init(code: -32_602, message: "arguments exceeds \(maxArgumentsBytes) byte limit"))
    }
    return .success(value)
  }

  /// Builds and validates the strict JSON body for `POST /api/v1/account/mcpfs/tools/call`.
  public static func buildRequestBody(
    server: String,
    name: String,
    arguments: JSONValue = .object([:]),
    resourceURI: String,
    sourceTool: String? = nil
  ) -> Result<Data, McpAppToolCallError> {
    guard let validServer = AgentPage.validMcpfsServerName(server) else {
      return .failure(.init(code: -32_602, message: "Invalid mcpfs server name"))
    }
    guard let validName = AgentPage.validMcpfsToolName(name) else {
      return .failure(.init(code: -32_602, message: "Invalid mcpfs tool name"))
    }
    guard AgentPage.isValidUIURI(resourceURI), AgentPage.widgetHex(fromURI: resourceURI) == nil else {
      return .failure(.init(code: -32_602, message: "resourceUri must be a valid upstream ui:// MCP App URI"))
    }
    let validArgs: JSONValue
    switch validateArguments(arguments) {
    case .success(let obj): validArgs = obj
    case .failure(let error): return .failure(error)
    }

    var body: [String: JSONValue] = [
      "server": .string(validServer),
      "name": .string(validName),
      "arguments": validArgs,
      "resourceUri": .string(resourceURI),
    ]
    if let sourceTool, let validSourceTool = AgentPage.validMcpfsToolName(sourceTool) {
      body["sourceTool"] = .string(validSourceTool)
    }
    guard let data = try? JSONEncoder().encode(JSONValue.object(body)) else {
      return .failure(.init(code: -32_602, message: "Unable to encode tool call request"))
    }
    guard data.count <= maxRequestBytes else {
      return .failure(.init(code: -32_602, message: "Tool call request body exceeds \(maxRequestBytes) byte limit"))
    }
    return .success(data)
  }

  /// Parses a Worker `POST /api/v1/account/mcpfs/tools/call` HTTP response into a JSON-RPC result or error.
  public static func parseResponse(data: Data, statusCode: Int) -> Result<JSONValue, McpAppToolCallError> {
    if (200..<300).contains(statusCode) {
      guard data.count <= maxResultBytes else {
        return .failure(.init(code: -32_603, message: "Tool call result exceeds \(maxResultBytes) byte limit"))
      }
      guard let decoded = try? JSONDecoder().decode(JSONValue.self, from: data),
        case .object(let fields) = decoded,
        case .array(let contentBlocks)? = fields["content"],
        contentBlocks.count <= maxContentBlocks,
        contentBlocks.allSatisfy({ if case .object = $0 { return true }; return false })
      else {
        return .failure(.init(code: -32_603, message: "Invalid tool call result from server"))
      }
      var result: [String: JSONValue] = ["content": .array(contentBlocks)]
      if let structured = fields["structuredContent"] {
        guard case .object = structured else {
          return .failure(.init(code: -32_603, message: "Invalid structuredContent in tool call result"))
        }
        result["structuredContent"] = structured
      }
      if let isError = fields["isError"] {
        guard case .bool = isError else {
          return .failure(.init(code: -32_603, message: "Invalid isError in tool call result"))
        }
        result["isError"] = isError
      }
      if let meta = fields["_meta"] {
        guard case .object = meta else {
          return .failure(.init(code: -32_603, message: "Invalid _meta in tool call result"))
        }
        result["_meta"] = meta
      }
      let payload = JSONValue.object(result)
      var nodes = 0
      if validateJSONNode(payload, depth: 0, nodes: &nodes, maxNodes: maxResultJSONNodes) != nil {
        return .failure(.init(code: -32_603, message: "Invalid tool call result structure"))
      }
      return .success(payload)
    }

    let message = extractErrorMessage(from: data) ?? "Tool call failed (HTTP \(statusCode))"
    let code = jsonRPCErrorCode(forHTTPStatus: statusCode)
    return .failure(.init(code: code, message: message))
  }

  /// Maps Worker HTTP error status codes to standard JSON-RPC 2.0 error codes.
  public static func jsonRPCErrorCode(forHTTPStatus statusCode: Int) -> Int {
    switch statusCode {
    case 400: -32_602
    case 404, 501: -32_601
    default: -32_603
    }
  }

  /// Executes an authenticated `POST /api/v1/account/mcpfs/tools/call` request.
  public static func execute(
    endpoint: RelayEndpoint,
    tokens: any SessionTokenProvider,
    context: McpAppToolCallContext,
    name: String,
    arguments: JSONValue,
    loader: any HTTPDataLoading
  ) async -> Result<JSONValue, McpAppToolCallError> {
    let body: Data
    switch buildRequestBody(
      server: context.server,
      name: name,
      arguments: arguments,
      resourceURI: context.resourceURI,
      sourceTool: context.sourceTool
    ) {
    case .success(let encoded): body = encoded
    case .failure(let error): return .failure(error)
    }

    var request = URLRequest(url: endpoint.mcpfsURL("/tools/call"))
    request.httpMethod = "POST"
    request.timeoutInterval = timeoutSeconds
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.httpBody = body

    do {
      request = try await RelayCredentials.authorize(request, with: tokens)
      let (data, http) = try await loader.load(request, maximumBytes: maxResultBytes)
      return parseResponse(data: data, statusCode: http.statusCode)
    } catch is CancellationError {
      return .failure(.init(code: -32_603, message: "Tool call cancelled"))
    } catch let error as URLError where error.code == .cancelled {
      return .failure(.init(code: -32_603, message: "Tool call cancelled"))
    } catch is HTTPBodyTooLarge {
      return .failure(.init(code: -32_603, message: "Tool call result exceeds \(maxResultBytes) byte limit"))
    } catch let error as URLError where error.code == .timedOut {
      return .failure(.init(code: -32_603, message: "Tool call timed out"))
    } catch {
      return .failure(.init(code: -32_603, message: "Tool call failed due to a network error"))
    }
  }

  private static func extractErrorMessage(from data: Data) -> String? {
    guard !data.isEmpty, data.count <= 16_384,
      let decoded = try? JSONDecoder().decode(JSONValue.self, from: data)
    else { return nil }
    let raw = decoded["error"]?["message"]?.stringValue ?? decoded["error"]?.stringValue
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
    return String(trimmed.prefix(300))
  }

  private static func validateJSONNode(
    _ value: JSONValue,
    depth: Int,
    nodes: inout Int,
    maxNodes: Int = maxJSONNodes
  ) -> String? {
    nodes += 1
    guard nodes <= maxNodes else { return "arguments exceeds maximum structure size" }
    guard depth <= maxJSONDepth else { return "arguments exceeds maximum nesting depth" }
    switch value {
    case .null, .bool, .string:
      return nil
    case .number(let n):
      return n.isFinite ? nil : "arguments contains a non-finite number"
    case .array(let items):
      for item in items {
        if let err = validateJSONNode(item, depth: depth + 1, nodes: &nodes, maxNodes: maxNodes) { return err }
      }
      return nil
    case .object(let fields):
      for (key, child) in fields {
        if forbiddenKeys.contains(key) { return "arguments contains forbidden key \"\(key)\"" }
        if let err = validateJSONNode(child, depth: depth + 1, nodes: &nodes, maxNodes: maxNodes) { return err }
      }
      return nil
    }
  }
}
