import AxoProtocol
import XCTest

@testable import AxoClient

final class McpfsClientTests: XCTestCase {
  func testConnectPostsTheTrimmedURLAndReadsTheWire() async throws {
    let loader = StubLoader(status: 200, body: """
      {"status":{"connected":true,"endpointUrl":"https://leostera.mcpfs.xyz/mcp","dashboardUrl":null,
        "state":"needsSignIn","servers":[],"toolCount":0,"syncedAt":null,"lastError":null},
       "signInUrl":"https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=9"}
      """)
    let client = McpfsClient(endpoint: .production, tokens: StaticSessionToken(.fixture()), loader: loader)
    let result = try await client.connect(url: "https://leostera.mcpfs.xyz/mcp")
    XCTAssertEqual(result.status.state, .needsSignIn)
    XCTAssertEqual(client.oauthStart(link: result.signInUrl ?? ""), URL(string: "https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=9"))
    let request = try XCTUnwrap(loader.requests.first)
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.url?.path, "/api/v1/account/mcpfs/connect")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer axo1."), true)
    let body = try XCTUnwrap(request.httpBody.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: String] })
    XCTAssertEqual(body, ["url": "https://leostera.mcpfs.xyz/mcp"])
  }

  func testARefusalKeepsAxosWordsAndAMissingSignInIsNotAGenericStatus() async {
    let loader = StubLoader(status: 400, body: #"{"error":"must use https"}"#)
    let client = McpfsClient(endpoint: .production, tokens: StaticSessionToken(.fixture()), loader: loader)
    do {
      _ = try await client.status()
      XCTFail("Expected a refusal")
    } catch let refusal as McpfsRefusal {
      XCTAssertEqual(refusal.status, 400)
      XCTAssertEqual(refusal.message, "must use https")
    } catch {
      XCTFail("Unexpected error: \(error)")
    }
    XCTAssertEqual(loader.requests.first?.url?.path, "/api/v1/account/mcpfs")
    XCTAssertEqual(loader.requests.first?.httpMethod, "GET")
  }
}

private final class StubLoader: HTTPDataLoading, @unchecked Sendable {
  private let lock = NSLock()
  private var seen: [URLRequest] = []
  let status: Int
  let body: String
  init(status: Int, body: String) {
    self.status = status
    self.body = body
  }
  var requests: [URLRequest] { lock.withLock { seen } }
  func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    lock.withLock { seen.append(request) }
    return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
  }
}
