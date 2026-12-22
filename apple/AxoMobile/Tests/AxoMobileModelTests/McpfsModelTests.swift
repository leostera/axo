import AxoClient
import AxoProtocol
import XCTest

@testable import AxoMobileModel

@MainActor
final class McpfsModelTests: XCTestCase {
  func testWireStatusDecodesAndLabelsMatchTheWebCopy() throws {
    let status = try JSONDecoder().decode(McpfsStatus.self, from: Data("""
      {"connected":true,"endpointUrl":"https://leostera.mcpfs.xyz/mcp","dashboardUrl":"https://leostera.mcpfs.xyz/mcp_servers",
       "state":"needsSignIn","servers":[{"name":"shotkit","state":"needsSignIn","toolCount":0,"lastError":"Sign in inside mcpfs"}],
       "toolCount":0,"syncedAt":null,"lastError":"Complete sign-in"}
      """.utf8))
    XCTAssertEqual(McpfsModel.connectionLabel(status.state), "Needs sign-in")
    XCTAssertEqual(McpfsModel.connectionIcon(status.state), "exclamationmark.triangle")
    XCTAssertEqual(McpfsModel.serverLabel(status.servers[0].state), "Needs sign-in in mcpfs")
    XCTAssertEqual(McpfsModel.serverIcon(.ready), "checkmark.circle")
    XCTAssertEqual(McpfsModel.connectionLabel(.ready), "Connected")
    XCTAssertEqual(McpfsModel.connectionLabel(.disconnected), "Not connected")
    XCTAssertEqual(McpfsModel.connectionLabel(.error), "Error")
  }

  func testRefreshThenConnectHandsOffOnlyAValidatedOAuthStart() async {
    let fake = FakeMcpfs()
    fake.statusResult = .disconnected
    let model = McpfsModel(service: fake)
    await model.refresh()
    XCTAssertEqual(model.phase, .loaded)
    XCTAssertEqual(model.status?.state, .disconnected)
    XCTAssertEqual(model.endpointDraft, "")

    model.endpointDraft = "  https://leostera.mcpfs.xyz/mcp  "
    fake.connectResult = McpfsConnectResult(
      status: .needsSignIn,
      signInUrl: "https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=1")
    let handoff = await model.connect()
    XCTAssertEqual(handoff, .browser(URL(string: "https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=1")!))
    XCTAssertEqual(fake.connectedURL, "https://leostera.mcpfs.xyz/mcp")
    XCTAssertEqual(model.status?.state, .needsSignIn)
    XCTAssertNil(model.busy)
  }

  func testUnexpectedSignInURLDoesNotOpenAndARefusalStaysOnScreen() async {
    let fake = FakeMcpfs()
    fake.statusResult = .ready
    let model = McpfsModel(service: fake)
    await model.refresh()
    model.endpointDraft = "https://leostera.mcpfs.xyz/mcp"
    fake.connectResult = McpfsConnectResult(status: .needsSignIn, signInUrl: "https://evil.example/steal")
    let handoff = await model.connect()
    XCTAssertNil(handoff)
    XCTAssertEqual(model.notice, McpfsModel.Notice(kind: .problem, text: "Received an unexpected sign-in redirect URL."))
    XCTAssertEqual(model.status?.state, .needsSignIn)

    fake.fail = McpfsRefusal(status: 400, message: String(repeating: "x", count: 400))
    await model.sync()
    XCTAssertEqual(model.notice?.kind, .problem)
    XCTAssertEqual(model.notice?.text.count, 300)
    XCTAssertEqual(model.status?.state, .needsSignIn, "A failed sync keeps the last status")
  }

  func testSyncReconnectDisconnectAndBrowserReturn() async {
    let fake = FakeMcpfs()
    fake.statusResult = .ready
    let model = McpfsModel(service: fake)
    await model.refresh()
    await model.sync()
    XCTAssertEqual(model.notice?.text, "Synced 1 server (12 tools).")

    fake.reconnectResult = McpfsReconnectResult(
      status: .needsSignIn,
      signInUrl: "https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=2")
    let handoff = await model.reconnect()
    XCTAssertEqual(handoff, .browser(URL(string: "https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=2")!))

    fake.statusResult = .ready
    let callback = URL(string: "https://axo.leostera.dev/app/settings/integrations?mcpfs=connected")!
    await model.applyReturn(callback)
    XCTAssertEqual(model.notice?.text, "Connected to mcpfs.")
    XCTAssertEqual(model.status?.state, .ready)
    XCTAssertEqual(fake.calls, ["status", "sync", "reconnect", "status"])

    await model.disconnect()
    XCTAssertEqual(model.notice?.text, "Disconnected from mcpfs.")
    XCTAssertEqual(model.status?.state, .disconnected)
    XCTAssertEqual(model.endpointDraft, "")
    XCTAssertNil(model.signInURL)
  }

  func testABusyActionDoesNotStartAnother() async {
    let fake = FakeMcpfs()
    fake.statusResult = .ready
    fake.blockSync = true
    let model = McpfsModel(service: fake)
    await model.refresh()
    let sync = Task { await model.sync() }
    await fake.syncStarted.wait()
    model.endpointDraft = "https://leostera.mcpfs.xyz/mcp"
    let handoff = await model.connect()
    XCTAssertNil(handoff)
    XCTAssertNil(fake.connectedURL)
    fake.releaseSync()
    await sync.value
    XCTAssertNil(model.busy)
  }
}

private final class FakeMcpfs: McpfsService, @unchecked Sendable {
  var statusResult: McpfsStatus = .disconnected
  var connectResult = McpfsConnectResult(status: .disconnected, signInUrl: nil)
  var reconnectResult = McpfsReconnectResult(
    status: .needsSignIn, signInUrl: "https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=x")
  var fail: Error?
  var blockSync = false
  private(set) var calls: [String] = []
  private(set) var connectedURL: String?
  let syncStarted = Waiter()
  private var release: CheckedContinuation<Void, Never>?

  func status() async throws -> McpfsStatus {
    calls.append("status")
    if let fail, calls.count > 1 { throw fail }
    return statusResult
  }
  func connect(url: String) async throws -> McpfsConnectResult {
    calls.append("connect")
    connectedURL = url
    if let fail { throw fail }
    return connectResult
  }
  func reconnect() async throws -> McpfsReconnectResult {
    calls.append("reconnect")
    if let fail { throw fail }
    return reconnectResult
  }
  func sync() async throws -> McpfsStatus {
    calls.append("sync")
    if blockSync {
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        release = continuation
        syncStarted.signal()
      }
    }
    if let fail { throw fail }
    return statusResult
  }
  func disconnect() async throws -> McpfsStatus {
    calls.append("disconnect")
    statusResult = .disconnected
    return .disconnected
  }
  func oauthStart(link: String) -> URL? {
    McpfsOAuth.startURL(link, endpointOrigin: URL(string: "https://axo.leostera.dev")!)
  }
  func webSettingsURL() -> URL { URL(string: "https://axo.leostera.dev/app/settings/integrations")! }
  func releaseSync() { release?.resume(); release = nil }
}

private final class Waiter: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Void, Never>?
  private var signaled = false
  func signal() {
    let continuation = lock.withLock { () -> CheckedContinuation<Void, Never>? in
      signaled = true
      let current = self.continuation
      self.continuation = nil
      return current
    }
    continuation?.resume()
  }
  func wait() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      let already = lock.withLock { () -> Bool in
        if signaled { return true }
        self.continuation = continuation
        return false
      }
      if already { continuation.resume() }
    }
  }
}

private extension McpfsStatus {
  static var disconnected: McpfsStatus {
    McpfsStatus(connected: false, endpointUrl: nil, dashboardUrl: nil, state: .disconnected,
      servers: [], toolCount: 0, syncedAt: nil, lastError: nil)
  }
  static var needsSignIn: McpfsStatus {
    McpfsStatus(connected: true, endpointUrl: "https://leostera.mcpfs.xyz/mcp", dashboardUrl: nil,
      state: .needsSignIn, servers: [], toolCount: 0, syncedAt: nil, lastError: nil)
  }
  static var ready: McpfsStatus {
    McpfsStatus(connected: true, endpointUrl: "https://leostera.mcpfs.xyz/mcp",
      dashboardUrl: "https://leostera.mcpfs.xyz/mcp_servers", state: .ready,
      servers: [McpfsServerSummary(name: "linear", state: .ready, toolCount: 12)],
      toolCount: 12, syncedAt: "2026-04-08T12:00:00.000Z", lastError: nil)
  }
}
