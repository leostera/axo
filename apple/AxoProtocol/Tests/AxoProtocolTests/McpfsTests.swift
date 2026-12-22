import XCTest

@testable import AxoProtocol

final class McpfsTests: XCTestCase {
  func testStatusDecodesThePhase1WireIncludingNullsAndAnUnknownState() throws {
    let status = try JSONDecoder().decode(McpfsStatus.self, from: Data(statusJSON.utf8))
    XCTAssertTrue(status.connected)
    XCTAssertEqual(status.endpointUrl, "https://leostera.mcpfs.xyz/mcp")
    XCTAssertEqual(status.dashboardUrl, "https://leostera.mcpfs.xyz/mcp_servers")
    XCTAssertEqual(status.state, .ready)
    XCTAssertEqual(status.toolCount, 14)
    XCTAssertEqual(status.syncedAt, "2026-04-08T12:00:00.000Z")
    XCTAssertNil(status.lastError)
    XCTAssertEqual(status.servers.map(\.name), ["linear", "axo", "future"])
    XCTAssertEqual(status.servers[0].state, .ready)
    XCTAssertEqual(status.servers[0].toolCount, 12)
    XCTAssertFalse(status.servers[0].nativeInAxoCloud)
    XCTAssertTrue(status.servers[1].nativeInAxoCloud)
    XCTAssertEqual(status.servers[2].state, .unknown)
    XCTAssertEqual(status.externalServerCount, 2)
  }

  func testConnectAndReconnectRoundTripTheNestedStatus() throws {
    let connected = try JSONDecoder().decode(McpfsConnectResult.self, from: Data("""
      {"status":\(disconnectedJSON),"signInUrl":"https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=abc"}
      """.utf8))
    XCTAssertEqual(connected.status.state, .needsSignIn)
    XCTAssertEqual(connected.signInUrl?.hasSuffix("flow=abc"), true)
    let again = try JSONDecoder().decode(McpfsReconnectResult.self, from: Data("""
      {"status":\(disconnectedJSON),"signInUrl":"https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=def"}
      """.utf8))
    XCTAssertFalse(again.signInUrl.isEmpty)
  }

  func testOAuthStartAcceptsOnlyAxosDedicatedPath() {
    let origin = URL(string: "https://axo.leostera.dev")!
    let loopback = URL(string: "http://127.0.0.1:8787")!
    XCTAssertEqual(
      McpfsOAuth.startURL("https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=1", endpointOrigin: origin)?.path,
      McpfsOAuth.startPath)
    XCTAssertEqual(
      McpfsOAuth.startURL("/api/v1/account/mcpfs/oauth/start?flow=1", endpointOrigin: loopback)?.host,
      "127.0.0.1")
    XCTAssertNotNil(McpfsOAuth.startURL("https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=1", endpointOrigin: loopback))
    XCTAssertNil(McpfsOAuth.startURL("https://evil.example/api/v1/account/mcpfs/oauth/start", endpointOrigin: origin))
    XCTAssertNil(McpfsOAuth.startURL("javascript:alert(1)", endpointOrigin: origin))
    XCTAssertNil(McpfsOAuth.startURL("https://axo.leostera.dev/api/v1/connections/oauth/start", endpointOrigin: origin))
    XCTAssertNil(McpfsOAuth.startURL("https://user:secret@axo.leostera.dev/api/v1/account/mcpfs/oauth/start", endpointOrigin: origin))
  }

  func testReturnNoticeMatchesTheWebBanner() throws {
    let connected = try XCTUnwrap(URL(string: "https://axo.leostera.dev/app/settings/integrations?mcpfs=connected"))
    XCTAssertEqual(McpfsOAuth.notice(from: connected), .connected)
    let refused = try XCTUnwrap(URL(string: "https://axo.leostera.dev/app/settings/integrations?error=mcpfs%20sign-in%20was%20cancelled%20or%20refused."))
    XCTAssertEqual(McpfsOAuth.notice(from: refused), .error("mcpfs sign-in was cancelled or refused."))
    XCTAssertNil(McpfsOAuth.notice(from: URL(string: "https://axo.leostera.dev/app/settings/integrations")!))
  }

  private let statusJSON = """
    {"connected":true,"endpointUrl":"https://leostera.mcpfs.xyz/mcp",
     "dashboardUrl":"https://leostera.mcpfs.xyz/mcp_servers","state":"ready",
     "servers":[
       {"name":"linear","url":"https://mcp.linear.app","state":"ready","toolCount":12,"description":"Issues","authUrl":null,"lastError":null},
       {"name":"axo","state":"ready","toolCount":2,"nativeInAxoCloud":true},
       {"name":"future","state":"degraded","toolCount":0}
     ],
     "toolCount":14,"syncedAt":"2026-04-08T12:00:00.000Z","lastError":null}
    """

  private var disconnectedJSON: String {
    """
    {"connected":true,"endpointUrl":"https://leostera.mcpfs.xyz/mcp","dashboardUrl":null,"state":"needsSignIn","servers":[],"toolCount":0,"syncedAt":null,"lastError":null}
    """
  }
}
