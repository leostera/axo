import AxoProtocol
import Foundation

/// One chat message rendered in a local Mac session's native chat window.
struct BubbleChatMessage: Identifiable, Equatable, Sendable {
  enum Role: String, Equatable, Hashable, Sendable {
    case user
    case assistant
    case tool
    case system
  }

  let id: String
  let role: Role
  var text: String
  /// Inline HTML for an interactive widget or MCP app (`text/html;profile=mcp-app`), when present.
  var appHTML: String?
  var toolArguments: JSONValue?
  var appResult: JSONValue?
  /// Unix timestamp in milliseconds, when recorded by the agent.
  let timestamp: Int64?

  init(
    id: String,
    role: Role,
    text: String,
    appHTML: String? = nil,
    toolArguments: JSONValue? = nil,
    timestamp: Int64? = nil
  ) {
    self.id = id
    self.role = role
    self.text = text
    self.appHTML = appHTML
    self.toolArguments = toolArguments
    self.timestamp = timestamp
  }
}

/// Extracts bounded inline widget HTML and MCP App (`text/html;profile=mcp-app`) payloads from
/// tool calls and tool results.
enum BubbleChatHTML {
  /// Matches Pi's inline widget byte limit (`INLINE_BYTES` in `packages/pi-axo/src/widget.ts`).
  static let maxInlineHTMLBytes = 1_048_576

  static func isHTMLMimeType(_ mimeType: String?) -> Bool {
    guard let mimeType else { return false }
    let normalized = mimeType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return normalized == "text/html" || normalized.hasPrefix("text/html;")
  }

  /// Inline HTML passed directly to a `widget` or `webview` tool call.
  static func extractFromToolCall(name: String, arguments: JSONValue?) -> String? {
    guard name == "widget" || name == "webview", let arguments else { return nil }
    return validatedHTML(arguments["html"]?.stringValue ?? arguments["appHTML"]?.stringValue)
  }

  /// Inline HTML carried by a tool result (MCP embedded resources with `text/html;profile=mcp-app`,
  /// HTML content blocks, or inline HTML in `details`).
  static func extractFromToolResult(_ value: JSONValue?) -> String? {
    guard let value else { return nil }

    if let content = value["content"]?.arrayValue, let html = extractFromContentBlocks(content) {
      return html
    }
    if let nested = value["result"], let html = extractFromToolResult(nested) {
      return html
    }
    if let details = value["details"], let html = extractFromDetails(details) {
      return html
    }
    if let resource = value["resource"], let html = extractFromResource(resource) {
      return html
    }
    if let direct = validatedHTML(
      value["appHTML"]?.stringValue ?? value["appHtml"]?.stringValue ?? value["html"]?.stringValue
    ) {
      return direct
    }
    return nil
  }

  private static func extractFromContentBlocks(_ blocks: [JSONValue]) -> String? {
    for block in blocks {
      let type = block["type"]?.stringValue?.lowercased()
      if type == "resource", let resource = block["resource"],
        let html = extractFromResource(resource)
      {
        return html
      }
      if isHTMLMimeType(block["mimeType"]?.stringValue) {
        if let html = validatedHTML(block["text"]?.stringValue ?? block["html"]?.stringValue) {
          return html
        }
        if let encoded = block["blob"]?.stringValue ?? block["data"]?.stringValue,
          let html = decodeBase64HTML(encoded)
        {
          return html
        }
      }
      if type == "html",
        let html = validatedHTML(block["html"]?.stringValue ?? block["text"]?.stringValue)
      {
        return html
      }
    }
    return nil
  }

  private static func extractFromDetails(_ details: JSONValue) -> String? {
    if let html = validatedHTML(
      details["html"]?.stringValue
        ?? details["appHTML"]?.stringValue
        ?? details["appHtml"]?.stringValue
    ) {
      return html
    }
    if let resource = details["resource"], let html = extractFromResource(resource) {
      return html
    }
    if let content = details["content"]?.arrayValue, let html = extractFromContentBlocks(content) {
      return html
    }
    return nil
  }

  private static func extractFromResource(_ resource: JSONValue) -> String? {
    guard isHTMLMimeType(resource["mimeType"]?.stringValue) else { return nil }
    if let text = validatedHTML(resource["text"]?.stringValue) {
      return text
    }
    if let blob = resource["blob"]?.stringValue {
      return decodeBase64HTML(blob)
    }
    return nil
  }

  private static func decodeBase64HTML(_ encoded: String) -> String? {
    guard !encoded.isEmpty, encoded.utf8.count <= (maxInlineHTMLBytes * 4) / 3 + 4,
      let data = Data(base64Encoded: encoded),
      data.count <= maxInlineHTMLBytes,
      let text = String(data: data, encoding: .utf8)
    else { return nil }
    return validatedHTML(text)
  }

  static func validatedHTML(_ candidate: String?) -> String? {
    guard let candidate else { return nil }
    let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, candidate.utf8.count <= maxInlineHTMLBytes else { return nil }
    return candidate
  }
}
