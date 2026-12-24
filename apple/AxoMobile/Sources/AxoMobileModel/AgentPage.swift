import AxoProtocol
import Foundation

/// Validated upstream `mcpfs` provenance authorizing interactive `tools/call` from an MCP App.
/// Only constructed from `details.mcpApp == 1` with `source == "mcpfs"` and a valid `server` + `ui://` URI.
public struct McpAppToolCallContext: Equatable, Sendable {
  public let server: String
  public let resourceURI: String
  public let sourceTool: String?

  public init?(server: String, resourceURI: String, sourceTool: String? = nil) {
    guard let validServer = AgentPage.validMcpfsServerName(server),
      AgentPage.isValidUIURI(resourceURI),
      AgentPage.widgetHex(fromURI: resourceURI) == nil
    else { return nil }
    self.server = validServer
    self.resourceURI = resourceURI
    self.sourceTool = sourceTool.flatMap(AgentPage.validMcpfsToolName)
  }

  /// Verifies provenance after loading the widget's HTML.
  /// - Inline `details.mcpApp == 1` widgets (`fetchedRemotely == false`) are authorized directly.
  /// - Remote `.uiResource` widgets (`fetchedRemotely == true`) require the HTML to have come from
  ///   the authenticated `/api/v1/account/mcpfs/resources/read` proxy, and if the Worker reported
  ///   upstream `server` provenance, it must match `self.server`.
  public func authorized(for loadedResource: LoadedWidgetResource?, fetchedRemotely: Bool) -> McpAppToolCallContext? {
    if !fetchedRemotely { return self }
    guard let loadedResource,
      loadedResource.fromMcpfsProxy,
      !loadedResource.serverProvenanceInvalid
    else { return nil }
    if let fetchedServer = loadedResource.server, fetchedServer != server {
      return nil
    }
    return self
  }
}

/// One interactive page or MCP App (`io.modelcontextprotocol/ui`) produced by a tool result.
/// Axo widgets live in account assets (`sha256:<hex>` / `ui://axo/widget/<hex>`); generic MCP Apps
/// carry inline HTML or a `ui://` resource URI served by the Worker.
public struct AgentPage: Equatable, Sendable {
  public enum Source: Equatable, Sendable {
    /// HTML stored in the account's assets (legacy `sha256:<hex>` or `ui://axo/widget/<hex>`).
    case asset(hex: String, uri: String?)
    /// Inline HTML delivered directly inside the tool result (e.g. MCP `resource` content block).
    case inline(html: String, uri: String)
    /// Remote MCP App UI resource (`ui://...`) fetched via the account Worker endpoint.
    case uiResource(uri: String, server: String?)
  }

  public static let defaultHeight = 320
  public static let maxByteCount = 8 * 1024 * 1024

  public let source: Source
  public let title: String
  public let alt: String
  public let height: Int
  /// Exact expected byte length when reported by the tool result; nil when unspecified.
  public let byteCount: Int?
  /// Optional sanitized MCP Apps `_meta.ui.csp` policy.
  public let csp: WidgetCSP?
  /// Optional MCP Apps `_meta.ui.prefersBorder` presentation hint.
  public let prefersBorder: Bool
  /// Validated upstream `mcpfs` provenance enabling interactive `tools/call`; nil for static/non-mcpfs widgets.
  public let mcpfsToolCallContext: McpAppToolCallContext?

  public init(
    source: Source,
    title: String,
    alt: String,
    height: Int = AgentPage.defaultHeight,
    byteCount: Int? = nil,
    csp: WidgetCSP? = nil,
    prefersBorder: Bool = false,
    mcpfsToolCallContext: McpAppToolCallContext? = nil
  ) {
    self.source = source
    self.title = title
    self.alt = alt
    self.height = height
    self.byteCount = byteCount
    self.csp = csp
    self.prefersBorder = prefersBorder
    self.mcpfsToolCallContext = mcpfsToolCallContext
  }

  /// Legacy asset-backed convenience initializer.
  public init(hex: String, title: String, alt: String, height: Int, byteCount: Int) {
    self.init(
      source: .asset(hex: hex, uri: nil),
      title: title,
      alt: alt,
      height: height,
      byteCount: byteCount
    )
  }

  /// Stable identifier for SwiftUI view identity and async loading keys.
  public var id: String {
    switch source {
    case .asset(let hex, _): "asset:\(hex)"
    case .inline(_, let uri): "inline:\(uri)"
    case .uiResource(let uri, let server): "ui:\(server ?? ""):\(uri)"
    }
  }

  /// SHA-256 hex digest when backed by an account asset, or nil for non-asset MCP Apps.
  public var hex: String? {
    if case .asset(let hex, _) = source { return hex }
    return nil
  }

  /// Legacy `sha256:<hex>` asset reference when backed by an account asset.
  public var asset: String? { hex.map { "sha256:\($0)" } }

  /// Canonical `ui://` URI for this widget or MCP App.
  public var uiURI: String {
    switch source {
    case .asset(let hex, let uri): uri ?? "ui://axo/widget/\(hex)"
    case .inline(_, let uri): uri
    case .uiResource(let uri, _): uri
    }
  }

  /// Whether this page is an Axo-hosted asset widget (which defaults to Axo's jsdelivr CSP).
  public var usesAxoDefaultCSP: Bool {
    switch source {
    case .asset: true
    case .inline(_, let uri), .uiResource(let uri, _): Self.widgetHex(fromURI: uri) != nil
    }
  }

  /// Public/standalone `/w/<hex>` link for Axo-hosted widgets; nil for upstream `ui://` apps.
  public var openURL: URL? {
    hex.flatMap { URL(string: "https://axo.leostera.dev/w/\($0)") }
  }

  /// Parses the legacy `details.webview == 1` payload strictly.
  public static func parse(_ value: JSONValue?) -> AgentPage? {
    guard value?["webview"]?.numberValue == 1,
      let asset = value?["asset"]?.stringValue, asset.hasPrefix("sha256:"),
      let hex = hex(asset.dropFirst(7)),
      let title = bounded(value?["title"]?.stringValue, max: 120),
      let alt = bounded(value?["alt"]?.stringValue, max: 2_000),
      let height = whole(value?["height"]?.numberValue, min: 80, max: 2_000),
      let byteCount = whole(value?["size"]?.numberValue, min: 1, max: maxByteCount)
    else { return nil }
    let uiMeta = value?["_meta"]?["ui"]
    let csp = WidgetCSP.parse(uiMeta?["csp"] ?? value?["csp"])
    let prefersBorder = uiMeta?["prefersBorder"]?.boolValue ?? value?["prefersBorder"]?.boolValue ?? false
    return AgentPage(
      source: .asset(hex: hex, uri: nil),
      title: title,
      alt: alt,
      height: height,
      byteCount: byteCount,
      csp: csp,
      prefersBorder: prefersBorder
    )
  }

  /// Resolves a tool result into an interactive `AgentPage` from legacy `details.webview == 1`,
  /// MCP `resource`/`resource_link` content blocks, `_meta.ui.resourceUri`, `structuredContent`,
  /// or Cloud JSON tool output carrying `ui://axo/widget/<sha256>` or a generic `ui://` URI.
  public static func resolve(
    toolResult message: JSONValue,
    toolName: String? = nil,
    toolArguments: JSONValue? = nil
  ) -> AgentPage? {
    guard message["isError"]?.boolValue != true else { return nil }
    let resolvedToolName = toolName ?? message["toolName"]?.stringValue
    let server = inferredServer(toolName: resolvedToolName, arguments: toolArguments, container: message)

    // 1. Legacy details.webview == 1
    if let legacy = parse(message["details"]) { return legacy }

    // 1b. Upstream mcpfs MCP App details (`details.mcpApp == 1` per `mcpAppUpstreamDetailsSchema`)
    if let upstream = parseMcpAppUpstreamDetails(
      message["details"], toolName: resolvedToolName, toolArguments: toolArguments
    ) {
      return upstream
    }

    // 2. Inline MCP `resource` content blocks (avoid remote fetch when HTML is already present)
    let outerMeta = message["_meta"]
    let contentBlocks = message["content"]?.arrayValue ?? []
    if let inlinePage = parseContentBlocks(
      contentBlocks, inlineOnly: true, outerMeta: outerMeta, toolName: resolvedToolName, toolArguments: toolArguments, server: server
    ) {
      return inlinePage
    }

    // 3. Top-level structuredContent / details / _meta (carries height/size/title/alt when available)
    if let fromStructured = parse(message["structuredContent"]) { return fromStructured }
    for candidate in [message["structuredContent"], message["details"], message["_meta"]] {
      if let page = parseUIObject(candidate, outerMeta: outerMeta, toolName: resolvedToolName, toolArguments: toolArguments, server: server) {
        return page
      }
    }

    // 4. Remote MCP `resource` / `resource_link` content blocks
    if let blockPage = parseContentBlocks(
      contentBlocks, inlineOnly: false, outerMeta: outerMeta, toolName: resolvedToolName, toolArguments: toolArguments, server: server
    ) {
      return blockPage
    }

    // 5. Cloud JSON tool output serialized inside text content (only for generic/MCP/widget tools, never plain shell/file/search tools)
    let allowsTextJSON = resolvedToolName.map { ToolActivity.kind(of: $0) == .generic } ?? false
    if allowsTextJSON, let jsonObject = parseTopLevelJSONObject(fromContent: message["content"]) {
      guard jsonObject["isError"]?.boolValue != true else { return nil }
      if let legacy = parse(jsonObject) { return legacy }
      let innerServer = inferredServer(toolName: resolvedToolName, arguments: toolArguments, container: jsonObject) ?? server
      let innerMeta = jsonObject["_meta"] ?? outerMeta
      let nestedBlocks = jsonObject["content"]?.arrayValue ?? []
      if let inlinePage = parseContentBlocks(
        nestedBlocks, inlineOnly: true, outerMeta: innerMeta, toolName: resolvedToolName, toolArguments: toolArguments, server: innerServer
      ) {
        return inlinePage
      }
      if let sc = jsonObject["structuredContent"] {
        if let legacy = parse(sc) { return legacy }
        if let page = parseUIObject(sc, outerMeta: innerMeta, toolName: resolvedToolName, toolArguments: toolArguments, server: innerServer) {
          return page
        }
      }
      if let page = parseUIObject(jsonObject, outerMeta: innerMeta, toolName: resolvedToolName, toolArguments: toolArguments, server: innerServer) {
        return page
      }
      if let blockPage = parseContentBlocks(
        nestedBlocks, inlineOnly: false, outerMeta: innerMeta, toolName: resolvedToolName, toolArguments: toolArguments, server: innerServer
      ) {
        return blockPage
      }
    }

    return nil
  }

  /// Backfills server / fallback title when a `toolResult` arrived before its `toolCall` (e.g. pagination).
  public func withFallbackContext(toolName: String, arguments: JSONValue?) -> AgentPage {
    let server = Self.inferredServer(toolName: toolName, arguments: arguments, container: nil)
    let nextSource: Source
    if case .uiResource(let uri, let existingServer) = source, existingServer == nil, let server {
      nextSource = .uiResource(uri: uri, server: server)
    } else {
      nextSource = source
    }
    let betterTitle = Self.resolvedTitle(preferred: nil, uri: uiURI, toolName: toolName, toolArguments: arguments)
    let genericHostTitle = URLComponents(string: uiURI)?.host.map { $0.prefix(1).uppercased() + $0.dropFirst() }
    let nextTitle = (title == "Widget" || title == genericHostTitle) ? betterTitle : title
    guard nextSource != source || nextTitle != title else { return self }
    return AgentPage(
      source: nextSource,
      title: nextTitle,
      alt: alt,
      height: height,
      byteCount: byteCount,
      csp: csp,
      prefersBorder: prefersBorder,
      mcpfsToolCallContext: mcpfsToolCallContext
    )
  }

  /// Builds the standard MCP `CallToolResult` payload sent in `ui/notifications/tool-result`.
  public static func toolResultPayload(from message: JSONValue) -> JSONValue {
    let isError = message["isError"]?.boolValue == true
    let rawContent = message["content"]
    let parsedTextObject = parseTopLevelJSONObject(fromContent: rawContent)
    let hasOuterStructuredContent = message["structuredContent"].map { $0 != .null } ?? false

    // Unwrap a JSON-serialized MCP CallToolResult (e.g. from `mcpfs_call` on Axo Cloud).
    if !hasOuterStructuredContent, let parsedTextObject,
      parsedTextObject["content"]?.arrayValue != nil || parsedTextObject["structuredContent"] != nil {
      var out: [String: JSONValue] = [
        "content": parsedTextObject["content"] ?? normalizedContent(rawContent),
        "isError": .bool(parsedTextObject["isError"]?.boolValue ?? isError),
      ]
      if let sc = parsedTextObject["structuredContent"], sc != .null {
        out["structuredContent"] = sc
      }
      return .object(out)
    }

    var out: [String: JSONValue] = [
      "content": normalizedContent(rawContent),
      "isError": .bool(isError),
    ]
    if let sc = message["structuredContent"], sc != .null {
      out["structuredContent"] = sc
    } else if let parsedTextObject {
      out["structuredContent"] = parsedTextObject
    }
    return .object(out)
  }

  /// Validates an MCP App `ui://` URI (mirrors `mcpAppUiUriSchema` in `@axo/protocol`).
  public static func isValidUIURI(_ uri: String) -> Bool {
    guard uri.count >= 6, uri.count <= 512, uri.hasPrefix("ui://") else { return false }
    return uri.unicodeScalars.allSatisfy { scalar in
      scalar.value >= 0x21 && scalar.value != 0x7F && !scalar.properties.isWhitespace
    }
  }

  /// Extracts the 64 lowercase hex SHA-256 digest from `ui://axo/widget/<sha256>`.
  public static func widgetHex(fromURI uri: String) -> String? {
    let prefix = "ui://axo/widget/"
    guard uri.hasPrefix(prefix) else { return nil }
    return hex(uri.dropFirst(prefix.count))
  }

  public static func shownHeight(_ reported: Double, reserved: Int) -> Int {
    guard reported.isFinite else { return min(4_000, max(40, reserved)) }
    return Int(min(4_000, max(40, reported.rounded())))
  }

  /// Validates an external link requested by a widget or MCP App (`https://` with a non-empty host and no userinfo).
  public static func openLink(_ value: String) -> URL? {
    guard value.count <= 2_000,
      var components = URLComponents(string: value),
      components.scheme?.lowercased() == "https",
      components.user == nil, components.password == nil,
      let host = components.host, !host.isEmpty
    else { return nil }
    components.scheme = "https"
    return components.url
  }

  /// Validates a safe `mcpfs` server identifier (1..128 trimmed chars, no ASCII control characters).
  public static func validMcpfsServerName(_ raw: String?) -> String? {
    validMcpfsIdentifier(raw, maxLength: 128)
  }

  /// Validates a safe `mcpfs` tool identifier (1..256 trimmed chars, no ASCII control characters).
  public static func validMcpfsToolName(_ raw: String?) -> String? {
    validMcpfsIdentifier(raw, maxLength: 256)
  }

  private static func validMcpfsIdentifier(_ raw: String?, maxLength: Int) -> String? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.utf16.count <= maxLength else { return nil }
    guard trimmed.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7F }) else { return nil }
    return trimmed
  }

  // MARK: - Private parsing helpers

  private static func parseMcpAppUpstreamDetails(
    _ value: JSONValue?,
    toolName: String?,
    toolArguments: JSONValue?
  ) -> AgentPage? {
    guard let value, case .object = value,
      value["mcpApp"]?.numberValue == 1,
      let uri = value["resourceUri"]?.stringValue, isValidUIURI(uri)
    else { return nil }

    let server = validMcpfsServerName(value["server"]?.stringValue)
    let upstreamTool = validMcpfsToolName(value["tool"]?.stringValue)
    let effectiveToolName = upstreamTool ?? toolName
    let isMcpfsSource = value["source"]?.stringValue == "mcpfs"
    let toolCallContext: McpAppToolCallContext? = if isMcpfsSource, let server {
      McpAppToolCallContext(server: server, resourceURI: uri, sourceTool: upstreamTool)
    } else {
      nil
    }
    let resources = value["resources"]?.arrayValue ?? []
    let matched = resources.first(where: { $0["uri"]?.stringValue == uri })
    if let matched, !isAllowedHTMLMimeType(matched["mimeType"]?.stringValue) {
      return nil
    }
    let uiMeta = matched?["ui"] ?? value["ui"]
    let csp = WidgetCSP.parse(uiMeta?["csp"])
    let prefersBorder = uiMeta?["prefersBorder"]?.boolValue ?? false
    let height = whole(uiMeta?["height"]?.numberValue, min: 80, max: 2_000) ?? defaultHeight
    let title = resolvedTitle(
      preferred: value["title"]?.stringValue,
      uri: uri,
      toolName: effectiveToolName,
      toolArguments: toolArguments
    )
    let alt = "Interactive widget · \(title)"

    if let matched,
      matched["htmlOmitted"]?.boolValue != true,
      let html = matched["html"]?.stringValue,
      !html.isEmpty,
      html.utf8.count <= maxByteCount {
      return AgentPage(
        source: .inline(html: html, uri: uri),
        title: title,
        alt: alt,
        height: height,
        byteCount: html.utf8.count,
        csp: csp,
        prefersBorder: prefersBorder,
        mcpfsToolCallContext: toolCallContext
      )
    }

    return makeRemotePage(
      uri: uri,
      server: server,
      title: title,
      alt: alt,
      height: height,
      byteCount: nil,
      csp: csp,
      prefersBorder: prefersBorder,
      mcpfsToolCallContext: toolCallContext
    )
  }

  private static func parseContentBlocks(
    _ blocks: [JSONValue],
    inlineOnly: Bool,
    outerMeta: JSONValue?,
    toolName: String?,
    toolArguments: JSONValue?,
    server: String?
  ) -> AgentPage? {
    for block in blocks {
      let type = block["type"]?.stringValue
      if type == "resource", let resource = block["resource"] {
        guard let uri = resource["uri"]?.stringValue, isValidUIURI(uri) else { continue }
        guard isAllowedHTMLMimeType(resource["mimeType"]?.stringValue) else { continue }
        let uiMeta = resource["_meta"]?["ui"] ?? block["_meta"]?["ui"] ?? outerMeta?["ui"]
        let csp = WidgetCSP.parse(uiMeta?["csp"])
        let prefersBorder = uiMeta?["prefersBorder"]?.boolValue ?? false
        let title = resolvedTitle(
          preferred: resource["title"]?.stringValue ?? resource["name"]?.stringValue ?? block["title"]?.stringValue ?? block["name"]?.stringValue,
          uri: uri,
          toolName: toolName,
          toolArguments: toolArguments
        )
        let alt = bounded(resource["description"]?.stringValue ?? block["description"]?.stringValue, max: 2_000)
          ?? "Interactive widget · \(title)"
        let height = whole(uiMeta?["height"]?.numberValue, min: 80, max: 2_000) ?? defaultHeight
        if let inlineHTML = inlineHTMLFromResource(resource) {
          return AgentPage(
            source: .inline(html: inlineHTML, uri: uri),
            title: title,
            alt: alt,
            height: height,
            byteCount: inlineHTML.utf8.count,
            csp: csp,
            prefersBorder: prefersBorder
          )
        }
        guard !inlineOnly else { continue }
        return makeRemotePage(
          uri: uri,
          server: server,
          title: title,
          alt: alt,
          height: height,
          byteCount: whole(resource["size"]?.numberValue, min: 1, max: maxByteCount),
          csp: csp,
          prefersBorder: prefersBorder
        )
      }
      if !inlineOnly, type == "resource_link" {
        guard let uri = block["uri"]?.stringValue, isValidUIURI(uri) else { continue }
        guard isAllowedHTMLMimeType(block["mimeType"]?.stringValue) else { continue }
        let uiMeta = block["_meta"]?["ui"] ?? outerMeta?["ui"]
        let csp = WidgetCSP.parse(uiMeta?["csp"])
        let prefersBorder = uiMeta?["prefersBorder"]?.boolValue ?? false
        let title = resolvedTitle(
          preferred: block["title"]?.stringValue ?? block["name"]?.stringValue,
          uri: uri,
          toolName: toolName,
          toolArguments: toolArguments
        )
        let alt = bounded(block["description"]?.stringValue, max: 2_000) ?? "Interactive widget · \(title)"
        let height = whole(uiMeta?["height"]?.numberValue, min: 80, max: 2_000) ?? defaultHeight
        return makeRemotePage(
          uri: uri,
          server: server,
          title: title,
          alt: alt,
          height: height,
          byteCount: whole(block["size"]?.numberValue, min: 1, max: maxByteCount),
          csp: csp,
          prefersBorder: prefersBorder
        )
      }
    }
    return nil
  }

  private static func parseUIObject(
    _ value: JSONValue?,
    outerMeta: JSONValue?,
    toolName: String?,
    toolArguments: JSONValue?,
    server: String?
  ) -> AgentPage? {
    guard let value, case .object = value else { return nil }

    // Nested resource object (`uiResource` / `mcpApp` / `ui`)
    let uiResourceObj = value["uiResource"] ?? value["mcpApp"]
    let uiMeta = value["_meta"]?["ui"]
      ?? value["ui"]
      ?? uiResourceObj?["_meta"]?["ui"]
      ?? outerMeta?["ui"]

    // Extract a valid `ui://` URI from standard or Axo fields, tracking whether it came from upload metadata.
    let fromUploadMetadata = value["uiUri"]?.stringValue.map(isValidUIURI) == true
    let synthesizedWidgetURI = widgetHex(fromAxoWidgetObject: value).map { "ui://axo/widget/\($0)" }
    let candidateURIs: [String?] = [
      uiResourceObj?["uri"]?.stringValue,
      uiResourceObj?["resourceUri"]?.stringValue,
      value["uiUri"]?.stringValue,
      value["resourceUri"]?.stringValue,
      uiMeta?["resourceUri"]?.stringValue,
      uiMeta?["uri"]?.stringValue,
      value["_meta"]?["ui/resourceUri"]?.stringValue,
      value["ui/resourceUri"]?.stringValue,
      synthesizedWidgetURI,
    ]
    guard let uri = candidateURIs.lazy.compactMap({ $0 }).first(where: isValidUIURI) else { return nil }

    let mimeType = uiResourceObj?["mimeType"]?.stringValue
      ?? (fromUploadMetadata ? (value["asset"]?["mimeType"]?.stringValue ?? value["mimeType"]?.stringValue) : nil)
    guard isAllowedHTMLMimeType(mimeType) else { return nil }

    let csp = WidgetCSP.parse(uiMeta?["csp"] ?? uiResourceObj?["csp"] ?? value["csp"])
    let prefersBorder = uiMeta?["prefersBorder"]?.boolValue
      ?? uiResourceObj?["prefersBorder"]?.boolValue
      ?? value["prefersBorder"]?.boolValue
      ?? false

    let preferredTitle = uiResourceObj?["title"]?.stringValue
      ?? uiResourceObj?["name"]?.stringValue
      ?? value["title"]?.stringValue
      ?? value["asset"]?["name"]?.stringValue
      ?? value["name"]?.stringValue
    let title = resolvedTitle(preferred: preferredTitle, uri: uri, toolName: toolName, toolArguments: toolArguments)
    let alt = bounded(
      uiResourceObj?["alt"]?.stringValue
        ?? uiResourceObj?["description"]?.stringValue
        ?? value["alt"]?.stringValue
        ?? value["description"]?.stringValue,
      max: 2_000
    ) ?? "Interactive widget · \(title)"
    let height = whole(
      uiResourceObj?["height"]?.numberValue ?? value["height"]?.numberValue ?? uiMeta?["height"]?.numberValue,
      min: 80,
      max: 2_000
    ) ?? defaultHeight

    let inlineHTML = uiResourceObj?["text"]?.stringValue
      ?? uiResourceObj?["html"]?.stringValue
      ?? value["ui"]?["html"]?.stringValue
      ?? value["ui"]?["text"]?.stringValue
    if let inlineHTML, !inlineHTML.isEmpty, inlineHTML.utf8.count <= maxByteCount {
      return AgentPage(
        source: .inline(html: inlineHTML, uri: uri),
        title: title,
        alt: alt,
        height: height,
        byteCount: inlineHTML.utf8.count,
        csp: csp,
        prefersBorder: prefersBorder
      )
    }

    let size = whole(
      value["asset"]?["size"]?.numberValue ?? value["size"]?.numberValue ?? uiResourceObj?["size"]?.numberValue,
      min: 1,
      max: maxByteCount
    )
    let resolvedServer = bounded(uiResourceObj?["server"]?.stringValue ?? value["server"]?.stringValue, max: 128) ?? server
    return makeRemotePage(
      uri: uri,
      server: resolvedServer,
      title: title,
      alt: alt,
      height: height,
      byteCount: size,
      csp: csp,
      prefersBorder: prefersBorder
    )
  }

  private static func inlineHTMLFromResource(_ resource: JSONValue) -> String? {
    if let text = resource["text"]?.stringValue, !text.isEmpty, text.utf8.count <= maxByteCount {
      return text
    }
    if let blob = resource["blob"]?.stringValue,
      let decoded = Data(base64Encoded: blob),
      !decoded.isEmpty,
      decoded.count <= maxByteCount,
      let utf8 = String(data: decoded, encoding: .utf8),
      !utf8.isEmpty {
      return utf8
    }
    return nil
  }

  private static func makeRemotePage(
    uri: String,
    server: String?,
    title: String,
    alt: String,
    height: Int,
    byteCount: Int?,
    csp: WidgetCSP?,
    prefersBorder: Bool,
    mcpfsToolCallContext: McpAppToolCallContext? = nil
  ) -> AgentPage {
    if let hex = widgetHex(fromURI: uri) {
      return AgentPage(
        source: .asset(hex: hex, uri: uri),
        title: title,
        alt: alt,
        height: height,
        byteCount: byteCount,
        csp: csp,
        prefersBorder: prefersBorder,
        mcpfsToolCallContext: nil
      )
    }
    return AgentPage(
      source: .uiResource(uri: uri, server: server),
      title: title,
      alt: alt,
      height: height,
      byteCount: byteCount,
      csp: csp,
      prefersBorder: prefersBorder,
      mcpfsToolCallContext: mcpfsToolCallContext
    )
  }

  private static func parseTopLevelJSONObject(fromContent content: JSONValue?) -> JSONValue? {
    func decodeObject(_ raw: String) -> JSONValue? {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard trimmed.first == "{", trimmed.last == "}", trimmed.utf8.count <= maxByteCount,
        let decoded = try? JSONDecoder().decode(JSONValue.self, from: Data(trimmed.utf8)),
        case .object = decoded
      else { return nil }
      return decoded
    }
    if let raw = content?.stringValue {
      return decodeObject(raw)
    }
    guard let blocks = content?.arrayValue else { return nil }
    let textBlocks = blocks.compactMap { block -> String? in
      block["type"]?.stringValue == "text" ? block["text"]?.stringValue : nil
    }
    if let whole = decodeObject(textBlocks.joined(separator: "\n")) { return whole }
    if textBlocks.count > 1 {
      for piece in textBlocks {
        if let decoded = decodeObject(piece) { return decoded }
      }
    }
    return nil
  }

  private static func normalizedContent(_ content: JSONValue?) -> JSONValue {
    if let array = content?.arrayValue { return .array(array) }
    if let text = content?.stringValue {
      return .array([.object(["type": .string("text"), "text": .string(text)])])
    }
    return .array([])
  }

  private static func isAllowedHTMLMimeType(_ mimeType: String?) -> Bool {
    guard let mimeType, !mimeType.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return true }
    let base = mimeType.split(separator: ";").first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    return base == "text/html"
  }

  private static func inferredServer(toolName: String?, arguments: JSONValue?, container: JSONValue?) -> String? {
    if let explicit = bounded(container?["server"]?.stringValue ?? container?["_meta"]?["server"]?.stringValue, max: 128) {
      return explicit
    }
    if toolName == "mcpfs_call", let argServer = bounded(arguments?["server"]?.stringValue, max: 128) {
      return argServer
    }
    if let toolName, toolName.hasPrefix("mcp__"),
      let separator = toolName.dropFirst(5).range(of: "__") {
      let server = String(toolName[toolName.index(toolName.startIndex, offsetBy: 5)..<separator.lowerBound])
      if !server.isEmpty, server.lowercased() != "axo" { return server }
    }
    return nil
  }

  private static func resolvedTitle(
    preferred: String?,
    uri: String,
    toolName: String?,
    toolArguments: JSONValue?
  ) -> String {
    if let explicit = bounded(preferred, max: 120) { return explicit }
    if toolName == "mcpfs_call",
      let server = bounded(toolArguments?["server"]?.stringValue, max: 60),
      let tool = bounded(toolArguments?["tool"]?.stringValue, max: 60) {
      return bounded(ToolWording("mcp__\(server)__\(tool)").label, max: 120) ?? "Widget"
    }
    if let toolName, !["files_upload_prepare", "mcpfs_call", "webview", "widget", "widget_create"].contains(toolName),
      let label = bounded(ToolWording(toolName).label, max: 120) {
      return label
    }
    if widgetHex(fromURI: uri) != nil { return "Widget" }
    if let host = URLComponents(string: uri)?.host, let clean = bounded(host, max: 60) {
      return clean.prefix(1).uppercased() + clean.dropFirst()
    }
    return "Widget"
  }

  /// Extracts a 64-hex widget digest from `widget_create`-style `fetchUrl` / `url` fields when the object
  /// explicitly identifies itself as an Axo HTML widget (`webview == 1` or `mimeType == "text/html"`).
  private static func widgetHex(fromAxoWidgetObject value: JSONValue) -> String? {
    let isAxoWidget = value["webview"]?.numberValue == 1
      || value["mimeType"]?.stringValue?.lowercased() == "text/html"
    guard isAxoWidget else { return nil }
    for key in ["fetchUrl", "publicFetchUrl", "url"] {
      guard let raw = value[key]?.stringValue,
        let components = URLComponents(string: raw),
        let path = components.path.isEmpty ? nil : components.path
      else { continue }
      for prefix in ["/api/v1/account/assets/", "/api/public-widgets/", "/w/"] {
        if path.hasPrefix(prefix), let digest = hex(path.dropFirst(prefix.count)) {
          return digest
        }
      }
    }
    return nil
  }

  private static func hex(_ value: Substring) -> String? {
    let text = String(value)
    guard text.count == 64, text.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) else { return nil }
    return text
  }

  private static func bounded(_ value: String?, max: Int) -> String? {
    guard let value else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed.count <= max ? trimmed : nil
  }

  private static func whole(_ value: Double?, min: Int, max: Int) -> Int? {
    guard let value, value.isFinite, value.rounded() == value else { return nil }
    return (Double(min)...Double(max)).contains(value) ? Int(value) : nil
  }
}
