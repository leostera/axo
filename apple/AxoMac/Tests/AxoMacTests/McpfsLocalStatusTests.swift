import XCTest

@testable import AxoMac

final class McpfsLocalStatusTests: XCTestCase {
  func testStatusTextParsesTheMountedAccountWithoutKeepingTheRawLine() {
    let fields = McpfsLocalProbe.parse("""
      status:     mounted
      account:    leostera (https://leostera.mcpfs.xyz)
      dashboard:  https://leostera.mcpfs.xyz/mcp_servers
      mode:       managed
      mount:      /Users/Shared/mcpfs
      servers:    4
      """)
    XCTAssertEqual(fields.status, "mounted")
    XCTAssertEqual(fields.account, "leostera")
    XCTAssertEqual(fields.dashboardURL, URL(string: "https://leostera.mcpfs.xyz/mcp_servers"))
    XCTAssertEqual(fields.mode, "managed")
    XCTAssertEqual(fields.mount, "/Users/Shared/mcpfs")
    XCTAssertEqual(fields.serverCount, 4)
    XCTAssertNil(McpfsLocalProbe.parse("dashboard: javascript:alert(1)").dashboardURL)
    XCTAssertNil(McpfsLocalProbe.parse("dashboard: http://leostera.mcpfs.xyz/mcp_servers").dashboardURL)
  }

  func testHealthRequiresMountSocketAndAMountedStatus() {
    let mounted = McpfsLocalFacts(mountDirectoryExists: true, clientScriptExists: true, socketExists: true)
    let command = McpfsStatusCommand(output: "status: mounted\n", failed: false)
    XCTAssertEqual(McpfsLocalProbe.classify(mounted, command: command, fields: McpfsLocalProbe.parse(command.output!)), .healthy)
    XCTAssertEqual(
      McpfsLocalProbe.classify(
        McpfsLocalFacts(mountDirectoryExists: false, clientScriptExists: false, socketExists: false),
        command: command, fields: nil),
      .unmounted)
    XCTAssertEqual(
      McpfsLocalProbe.classify(
        McpfsLocalFacts(mountDirectoryExists: true, clientScriptExists: true, socketExists: false),
        command: command, fields: nil),
      .socketMissing)
    XCTAssertEqual(
      McpfsLocalProbe.classify(mounted, command: McpfsStatusCommand(output: nil, failed: true), fields: nil),
      .statusUnavailable)
    XCTAssertEqual(
      McpfsLocalProbe.classify(mounted, command: McpfsStatusCommand(output: "status: stopped\n", failed: false),
        fields: McpfsStatusFields(status: "stopped", account: nil, dashboardURL: nil, mode: nil, mount: nil, serverCount: nil)),
      .statusUnhealthy)
  }

  func testProbeRunsTheBlockingStatusReadOffTheMainActor() async {
    let probe = McpfsLocalProbe(
      facts: { McpfsLocalFacts(mountDirectoryExists: true, clientScriptExists: true, socketExists: true) },
      status: {
        Thread.sleep(forTimeInterval: 0.25)
        return McpfsStatusCommand(output: "status: mounted\naccount: leostera (https://leostera.mcpfs.xyz)\n", failed: false)
      })
    let task = Task { await probe.snapshot() }
    let started = ContinuousClock.now
    var progressed = false
    while started.duration(to: .now) < .milliseconds(80) {
      progressed = true
      await Task.yield()
    }
    XCTAssertTrue(progressed, "The main actor must keep running while mcpfs status blocks a background thread")
    let snapshot = await task.value
    XCTAssertEqual(snapshot.health, .healthy)
    XCTAssertEqual(snapshot.fields?.account, "leostera")
    XCTAssertFalse(snapshot.offersSetup)
    XCTAssertEqual(McpfsLocalSnapshot.setupCommand, "mcpfs setup")
  }

  func testUnmountedSnapshotOffersTheSetupCommand() async {
    let probe = McpfsLocalProbe(
      facts: { McpfsLocalFacts(mountDirectoryExists: false, clientScriptExists: false, socketExists: false) },
      status: { McpfsStatusCommand(output: nil, failed: true) })
    let snapshot = await probe.snapshot()
    XCTAssertEqual(snapshot.health, .unmounted)
    XCTAssertTrue(snapshot.offersSetup)
    XCTAssertEqual(snapshot.icon, "exclamationmark.triangle")
    XCTAssertEqual(snapshot.title, "Not mounted")
  }
}
