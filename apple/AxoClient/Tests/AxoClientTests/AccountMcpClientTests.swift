import AxoProtocol
import XCTest

@testable import AxoClient

final class AccountMcpClientTests: XCTestCase {
  func testToolCallPostsJsonRpcToTheFocusedProfileAndReturnsStructuredContent() async throws {
    let loader = McpStubLoader([.init(status: 200, body: """
      {"jsonrpc":"2.0","id":"1","result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}],
       "structuredContent":{"ok":true,"value":42}}}
      """)])
    let client = AccountMcpClient(tokens: StaticSessionToken(.fixture()), loader: loader, profile: "timers")
    let value = try await client.callTool("timers_list", arguments: .object(["limit": .number(200)]))
    XCTAssertEqual(value["ok"]?.boolValue, true)
    XCTAssertEqual(value["value"]?.numberValue, 42)
    let request = try XCTUnwrap(loader.requests.first)
    XCTAssertEqual(request.url?.path, "/mcp/timers")
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer axo1."), true)
    XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json, text/event-stream")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
    XCTAssertFalse(request.httpShouldHandleCookies)
    let body = try XCTUnwrap(request.httpBody.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] })
    XCTAssertEqual(body["jsonrpc"] as? String, "2.0")
    XCTAssertEqual(body["method"] as? String, "tools/call")
    let params = try XCTUnwrap(body["params"] as? [String: Any])
    XCTAssertEqual(params["name"] as? String, "timers_list")
    XCTAssertEqual((params["arguments"] as? [String: Any])?["limit"] as? Int, 200)
  }

  func testSSEAndToolErrorsUseServersWords() async throws {
    let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"structuredContent\":{\"removed\":true}}}\n\n"
    let sseLoader = McpStubLoader([.init(status: 200, body: sse, contentType: "text/event-stream")])
    let sseClient = AccountMcpClient(tokens: StaticSessionToken(.fixture()), loader: sseLoader, profile: "managed-agents")
    let value = try await sseClient.callTool("agents_unsupervise")
    XCTAssertEqual(value["removed"]?.boolValue, true)

    let errorLoader = McpStubLoader([.init(status: 200, body: """
      {"jsonrpc":"2.0","id":"1","result":{"isError":true,
       "content":[{"type":"text","text":"No such agent."}],
       "structuredContent":{"error":{"code":"unknownAgent","message":"No such agent.","retry":"never"}}}}
      """)])
    let errorClient = AccountMcpClient(tokens: StaticSessionToken(.fixture()), loader: errorLoader)
    do {
      _ = try await errorClient.callTool("agents_cancel")
      XCTFail("Expected tool refusal")
    } catch let refusal as AccountMcpToolError {
      XCTAssertEqual(refusal.code, "unknownAgent")
      XCTAssertEqual(refusal.message, "No such agent.")
    }
  }

  func testHTTPFailuresAndMalformedAnswersNeverEchoCredentials() async {
    do {
      _ = try await AccountMcpClient(tokens: StaticSessionToken(.fixture()),
        loader: McpStubLoader([.init(status: 401, body: "{}")])).callTool("agents_list")
      XCTFail("Expected sign-in required")
    } catch {
      XCTAssertEqual(error as? RelayError, .signInRequired)
    }
    do {
      _ = try await AccountMcpClient(tokens: StaticSessionToken(.fixture()),
        loader: McpStubLoader([.init(status: 503, body: #"{"error":"Sign-in is unavailable"}"#)])).callTool("agents_list")
      XCTFail("Expected refusal")
    } catch let refusal as AccountMcpToolError {
      XCTAssertEqual(refusal.code, "http_503")
      XCTAssertEqual(refusal.message, "Sign-in is unavailable")
    } catch {
      XCTFail("Unexpected error: \(error)")
    }
    do {
      _ = try await AccountMcpClient(tokens: StaticSessionToken(.fixture()),
        loader: McpStubLoader([.init(status: 200, body: "not json")])).callTool("agents_list")
      XCTFail("Expected malformed response")
    } catch {
      XCTAssertTrue(error is AxoClientError)
    }
  }
}

private final class McpStubLoader: HTTPDataLoading, @unchecked Sendable {
  struct Reply {
    let status: Int
    let body: String
    let contentType: String
    init(status: Int, body: String, contentType: String = "application/json") {
      self.status = status; self.body = body; self.contentType = contentType
    }
  }
  private let lock = NSLock()
  private var replies: [Reply]
  private var seen: [URLRequest] = []
  init(_ replies: [Reply]) { self.replies = replies }
  var requests: [URLRequest] { lock.withLock { seen } }
  func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    lock.withLock { seen.append(request) }
    let reply = lock.withLock { replies.isEmpty ? nil : replies.removeFirst() }
    guard let reply else { throw AxoClientError.invalidResponse("no stub reply") }
    let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: nil,
      headerFields: ["Content-Type": reply.contentType])!
    return (Data(reply.body.utf8), response)
  }
}

private extension SessionToken {
  static func fixture() -> SessionToken {
    SessionToken("axo1.00000000-0000-0000-0000-000000000001." + String(repeating: "A", count: 43))!
  }
}
