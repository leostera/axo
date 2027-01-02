import AxoProtocol
import Foundation

/// A tool refused or failed by the account MCP endpoint, with the server's own code and words.
public struct AccountMcpToolError: Error, Equatable, LocalizedError, Sendable {
  public let code: String
  public let message: String

  public init(code: String, message: String) {
    self.code = code
    self.message = message
  }

  public var errorDescription: String? { message }
}

/// One JSON-RPC `tools/call` over the account's Streamable HTTP MCP endpoint.
///
/// The phone authenticates with its normal account session token (never a cookie) and never
/// persists anything this returns. Focused profiles keep each surface's catalog small:
/// `managed-agents` for agents/supervisions and `timers` for timers.
public struct AccountMcpClient: Sendable {
  private let endpoint: RelayEndpoint
  private let tokens: any SessionTokenProvider
  private let loader: any HTTPDataLoading
  private let profile: String
  private let maximumBytes: Int

  public init(
    endpoint: RelayEndpoint = .production,
    tokens: any SessionTokenProvider,
    loader: any HTTPDataLoading = RelayCredentials.makeURLSession(),
    profile: String = "all",
    maximumBytes: Int = 4 * 1_048_576
  ) {
    self.endpoint = endpoint
    self.tokens = tokens
    self.loader = loader
    self.profile = profile
    self.maximumBytes = maximumBytes
  }

  /// Calls one tool and returns its `structuredContent`, or the parsed text content when a tool
  /// has no structured content. Server-reported tool failures throw `AccountMcpToolError`.
  public func callTool(_ name: String, arguments: JSONValue = .object([:])) async throws -> JSONValue {
    var request = URLRequest(url: endpoint.mcpURL(profile))
    request.httpMethod = "POST"
    request.timeoutInterval = 35
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    request.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    let body: JSONValue = .object([
      "jsonrpc": .string("2.0"),
      "id": .string(UUID().uuidString.lowercased()),
      "method": .string("tools/call"),
      "params": .object([
        "name": .string(name),
        "arguments": arguments,
      ]),
    ])
    request.httpBody = try JSONEncoder().encode(body)
    request = try await RelayCredentials.authorize(request, with: tokens)
    try Task.checkCancellation()
    let data: Data
    let response: HTTPURLResponse
    do {
      (data, response) = try await loader.load(request, maximumBytes: maximumBytes)
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as URLError where error.code == .cancelled {
      throw CancellationError()
    } catch let error as HTTPBodyTooLarge {
      throw AxoClientError.invalidResponse("the MCP response exceeded \(error.maximumBytes) bytes")
    } catch let error as AxoClientError {
      throw error
    } catch {
      throw RelayError.unreachable(error.localizedDescription)
    }
    try Task.checkCancellation()
    guard response.statusCode != 401 else { throw RelayError.signInRequired }
    guard (200..<300).contains(response.statusCode) else {
      if let refusal = try? JSONDecoder().decode(HTTPRefusal.self, from: data), !refusal.error.isEmpty {
        throw AccountMcpToolError(code: "http_\(response.statusCode)", message: String(refusal.error.prefix(300)))
      }
      throw AccountMcpToolError(
        code: "http_\(response.statusCode)",
        message: "Axo answered HTTP \(response.statusCode).")
    }
    let envelope = try Self.envelope(from: data, contentType: response.value(forHTTPHeaderField: "Content-Type"))
    if let error = envelope["error"] {
      let code = Self.errorCode(error["code"]) ?? "rpc_error"
      let message = Self.bounded(error["message"]?.stringValue) ?? "Axo refused the tool call."
      throw AccountMcpToolError(code: code, message: message)
    }
    guard let result = envelope["result"], result != .null else {
      throw AxoClientError.invalidResponse("the MCP answer had no result")
    }
    if result["isError"]?.boolValue == true {
      let structured = result["structuredContent"]
      if let failure = structured?["error"], failure != .null {
        let code = Self.errorCode(failure["code"]) ?? "tool_error"
        let message = Self.bounded(failure["message"]?.stringValue) ?? "The tool failed."
        throw AccountMcpToolError(code: code, message: message)
      }
      if let text = Self.firstText(result["content"]), let message = Self.bounded(text) {
        throw AccountMcpToolError(code: "tool_error", message: message)
      }
      throw AccountMcpToolError(code: "tool_error", message: "The tool failed.")
    }
    if let structured = result["structuredContent"], structured != .null {
      return structured
    }
    if let text = Self.firstText(result["content"]), let parsed = Self.parseTextJSON(text) {
      return parsed
    }
    if let content = result["content"] {
      return .object(["content": content])
    }
    return .object([:])
  }

  private struct HTTPRefusal: Decodable { let error: String }

  private static func envelope(from data: Data, contentType: String?) throws -> JSONValue {
    if contentType?.lowercased().contains("text/event-stream") == true,
      let text = String(data: data, encoding: .utf8),
      let event = parseSSE(text)
    {
      return event
    }
    do {
      return try JSONDecoder().decode(JSONValue.self, from: data)
    } catch {
      throw AxoClientError.invalidResponse("could not read Axo's MCP answer")
    }
  }

  /// Reads the last complete SSE event whose JSON is an envelope (a stream may carry pings first).
  private static func parseSSE(_ text: String) -> JSONValue? {
    var events: [String] = []
    var lines: [String] = []
    for rawLine in text.components(separatedBy: .newlines) {
      let raw = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
      if raw.isEmpty {
        if !lines.isEmpty { events.append(lines.joined(separator: "\n")); lines = [] }
        continue
      }
      if raw.hasPrefix("data:") {
        var value = String(raw.dropFirst(5))
        if value.hasPrefix(" ") { value.removeFirst() }
        lines.append(value)
      }
    }
    if !lines.isEmpty { events.append(lines.joined(separator: "\n")) }
    for event in events.reversed() {
      if let data = event.data(using: .utf8),
        let value = try? JSONDecoder().decode(JSONValue.self, from: data),
        value["result"] != nil || value["error"] != nil
      {
        return value
      }
    }
    return nil
  }

  private static func firstText(_ content: JSONValue?) -> String? {
    content?.arrayValue?.compactMap { block -> String? in
      guard block["type"]?.stringValue == "text" else { return nil }
      return block["text"]?.stringValue
    }.first
  }

  private static func parseTextJSON(_ text: String) -> JSONValue? {
    guard let data = text.data(using: .utf8),
      let value = try? JSONDecoder().decode(JSONValue.self, from: data),
      value.objectValue != nil || value.arrayValue != nil
    else { return nil }
    return value
  }

  private static func errorCode(_ value: JSONValue?) -> String? {
    if let text = value?.stringValue, !text.isEmpty { return String(text.prefix(80)) }
    if let number = value?.numberValue { return String(Int(number)) }
    return nil
  }

  private static func bounded(_ text: String?) -> String? {
    guard let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
    return String(trimmed.prefix(400))
  }
}
