import AxoProtocol
import XCTest
@testable import AxoMobileModel

final class AgentPageTests: XCTestCase {
  func testAStoredPageKeepsItsBoundsAndRejectsANonHttpsLink() {
    let hex = String(repeating: "ab", count: 32)
    let page = AgentPage.parse(.object([
      "webview": .number(1),
      "asset": .string("sha256:\(hex)"),
      "title": .string("Traffic"),
      "alt": .string("A graph"),
      "height": .number(320),
      "size": .number(42),
    ]))
    XCTAssertEqual(page?.hex, hex)
    XCTAssertEqual(page?.openURL?.path, "/w/\(hex)")
    XCTAssertEqual(page?.uiURI, "ui://axo/widget/\(hex)")
    XCTAssertEqual(AgentPage.shownHeight(.greatestFiniteMagnitude, reserved: 320), 4_000)
    XCTAssertEqual(AgentPage.shownHeight(9_000, reserved: 320), 4_000)
    XCTAssertEqual(AgentPage.shownHeight(.nan, reserved: 320), 320)
    XCTAssertNil(AgentPage.openLink("javascript:alert(1)"))
    XCTAssertNil(AgentPage.openLink("http://example.com/a"))
    XCTAssertNil(AgentPage.openLink("file:///etc/passwd"))
    XCTAssertNil(AgentPage.openLink("https://"))
    XCTAssertNil(AgentPage.openLink("https://trusted.com@evil.com/a"))
    XCTAssertNil(AgentPage.openLink("https://user:pass@example.com/a"))
    XCTAssertEqual(AgentPage.openLink("https://example.com/a")?.host, "example.com")
    XCTAssertEqual(AgentPage.openLink("HTTPS://example.com/a")?.absoluteString, "https://example.com/a")
    XCTAssertNil(AgentPage.parse(.object(["webview": .number(1), "asset": .string("sha256:\(hex)")])))
  }

  func testResolveHandlesFilesUploadPrepareAndRejectsFilesList() {
    let hex = String(repeating: "cd", count: 32)
    let readyText = #"{"status":"ready","uri":"axo://assets/\#(hex)","uiUri":"ui://axo/widget/\#(hex)","assetRef":"sha256:\#(hex)","name":"plot.html","size":1024,"mimeType":"text/html"}"#
    let readyPage = AgentPage.resolve(
      toolResult: .object([
        "role": .string("toolResult"),
        "toolCallId": .string("c1"),
        "toolName": .string("files_upload_prepare"),
        "content": .array([.object(["type": .string("text"), "text": .string(readyText)])]),
      ]),
      toolName: "files_upload_prepare"
    )
    XCTAssertEqual(readyPage?.source, .asset(hex: hex, uri: "ui://axo/widget/\(hex)"))
    XCTAssertEqual(readyPage?.title, "plot.html")
    XCTAssertEqual(readyPage?.byteCount, 1024)
    XCTAssertEqual(readyPage?.usesAxoDefaultCSP, true)

    // `files_list` returns a `files` array and must NOT render an arbitrary listed file as a widget.
    let listText = #"{"files":[{"sha256":"\#(hex)","uiUri":"ui://axo/widget/\#(hex)","mimeType":"text/html","name":"plot.html"}]}"#
    let listPage = AgentPage.resolve(
      toolResult: .object([
        "role": .string("toolResult"),
        "toolCallId": .string("c2"),
        "toolName": .string("files_list"),
        "content": .array([.object(["type": .string("text"), "text": .string(listText)])]),
      ]),
      toolName: "files_list"
    )
    XCTAssertNil(listPage)
  }

  func testResolveHandlesInlineResourceBlockMetaAndRejectsUnsafeURIs() {
    let html = "<!doctype html><p>Hello MCP App</p>"
    let resourcePage = AgentPage.resolve(
      toolResult: .object([
        "role": .string("toolResult"),
        "toolCallId": .string("r1"),
        "content": .array([
          .object([
            "type": .string("resource"),
            "resource": .object([
              "uri": .string("ui://charts/revenue"),
              "mimeType": .string("text/html;profile=mcp-app"),
              "text": .string(html),
              "_meta": .object([
                "ui": .object([
                  "csp": .object([
                    "connectDomains": .array([.string("https://api.charts.example"), .string("http://evil.example")]),
                    "resourceDomains": .array([.string("https://cdn.charts.example")]),
                  ]),
                  "prefersBorder": .bool(true),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
      toolName: "mcp__charts__revenue"
    )
    XCTAssertEqual(resourcePage?.source, .inline(html: html, uri: "ui://charts/revenue"))
    XCTAssertEqual(resourcePage?.csp?.connectDomains, ["https://api.charts.example"])
    XCTAssertEqual(resourcePage?.csp?.resourceDomains, ["https://cdn.charts.example"])
    XCTAssertEqual(resourcePage?.prefersBorder, true)
    XCTAssertEqual(resourcePage?.usesAxoDefaultCSP, false)
    XCTAssertNil(resourcePage?.openURL)

    // Reject non-ui:// URI, non-HTML mimeType, and failed tool results.
    XCTAssertNil(AgentPage.resolve(toolResult: .object([
      "_meta": .object(["ui": .object(["resourceUri": .string("https://evil.example/app")])]),
    ])))
    XCTAssertNil(AgentPage.resolve(toolResult: .object([
      "content": .array([
        .object([
          "type": .string("resource"),
          "resource": .object([
            "uri": .string("ui://charts/raw"),
            "mimeType": .string("application/json"),
            "text": .string("{}"),
          ]),
        ]),
      ]),
    ])))
    XCTAssertNil(AgentPage.resolve(toolResult: .object([
      "isError": .bool(true),
      "_meta": .object(["ui": .object(["resourceUri": .string("ui://charts/revenue")])]),
    ])))

    // Domain payload containing `mimeType: "application/json"` must NOT block `_meta.ui.resourceUri`.
    let jsonDomainPage = AgentPage.resolve(
      toolResult: .object([
        "content": .array([.object(["type": .string("text"), "text": .string(#"{"name":"config.json","mimeType":"application/json","_meta":{"ui":{"resourceUri":"ui://viewer/json"}}}"#)])]),
      ]),
      toolName: "mcp__viewer__inspect"
    )
    XCTAssertEqual(jsonDomainPage?.source, .uiResource(uri: "ui://viewer/json", server: "viewer"))

    // Shell / file tools printing JSON with `uiUri` / `resourceUri` must NOT be hijacked into widgets.
    for plainTool in ["bash", "read", "grep", "edit", "write"] {
      XCTAssertNil(AgentPage.resolve(
        toolResult: .object([
          "content": .array([.object(["type": .string("text"), "text": .string(#"{"uiUri":"ui://axo/widget/\#(String(repeating: "ab", count: 32))","mimeType":"text/html"}"#)])]),
        ]),
        toolName: plainTool
      ))
    }

    // Wrapped mcpfs_call error result (`"isError": true` inside text JSON) must NOT render as a widget.
    XCTAssertNil(AgentPage.resolve(
      toolResult: .object([
        "content": .array([.object(["type": .string("text"), "text": .string(#"{"isError":true,"content":[{"type":"text","text":"boom"}],"_meta":{"ui":{"resourceUri":"ui://charts/fail"}}}"#)])]),
      ]),
      toolName: "mcpfs_call"
    ))
  }

  func testWidgetCSPSanitizerBlocksInjectionPrivateHostsAndAxoOrigin() {
    let csp = WidgetCSP(
      connectDomains: [
        "https://api.example.com",
        "wss://stream.example.com:8443",
        "https://*.sub.example.com",
        "https://evil.com; script-src 'unsafe-eval'",
        "http://insecure.example.com",
        "https://localhost:3000",
        "https://127.0.0.1",
        "https://10.0.0.1",
        "https://printer.local",
        "https://axo.leostera.dev",
        "https://api.axo.leostera.dev",
        "https://*.leostera.dev",
        "https://127.0.0.0x1",
        "https://0x7f.0x0.0x0.0x1",
        "https://*.com",
        "*",
      ],
      resourceDomains: [
        "https://cdn.example.com/",
        "wss://not-allowed-for-resources.example.com",
        "javascript:alert(1)",
        "https://user:pass@cdn.example.com",
        "https://cdn.example.com/path",
      ],
      frameDomains: [
        "https://embed.example.com",
        "https://*.embeds.example.com",
      ],
      baseURIDomains: [
        "https://base.example.com",
      ]
    )

    XCTAssertEqual(csp.connectDomains, [
      "https://api.example.com",
      "wss://stream.example.com:8443",
      "https://*.sub.example.com",
    ])
    XCTAssertEqual(csp.resourceDomains, ["https://cdn.example.com"])
    XCTAssertEqual(csp.frameDomains, ["https://embed.example.com", "https://*.embeds.example.com"])
    XCTAssertEqual(csp.baseURIDomains, ["https://base.example.com"])

    let header = csp.headerValue
    XCTAssertTrue(header.contains("connect-src https://api.example.com wss://stream.example.com:8443 https://*.sub.example.com"))
    XCTAssertTrue(header.contains("script-src 'unsafe-inline' https://cdn.example.com"))
    XCTAssertTrue(header.contains("frame-src https://embed.example.com https://*.embeds.example.com"))
    XCTAssertTrue(header.contains("base-uri https://base.example.com"))
    XCTAssertFalse(header.contains("unsafe-eval"))
    XCTAssertFalse(header.contains("axo.leostera.dev"))
    XCTAssertFalse(header.contains("localhost"))

    XCTAssertTrue(csp.allowsFrameURL(URL(string: "https://embed.example.com/widget")!))
    XCTAssertTrue(csp.allowsFrameURL(URL(string: "https://a.embeds.example.com/x")!))
    XCTAssertFalse(csp.allowsFrameURL(URL(string: "https://embeds.example.com/x")!))
    XCTAssertFalse(csp.allowsFrameURL(URL(string: "http://embed.example.com/widget")!))
    XCTAssertFalse(csp.allowsFrameURL(URL(string: "https://axo.leostera.dev/")!))
  }

  func testLoadedWidgetResourceParsesMcpReadAndHTTPResponses() throws {
    let mcpJSON = #"""
    {
      "jsonrpc": "2.0",
      "id": 1,
      "result": {
        "contents": [{
          "uri": "ui://linear/issue",
          "mimeType": "text/html;profile=mcp-app",
          "text": "<div>Issue ENG-1</div>",
          "_meta": {
            "ui": {
              "csp": { "connectDomains": ["https://api.linear.app"] },
              "prefersBorder": true
            }
          }
        }]
      }
    }
    """#
    let fromMcp = try XCTUnwrap(LoadedWidgetResource.parseMcpReadResponse(Data(mcpJSON.utf8)))
    XCTAssertEqual(fromMcp.html, "<div>Issue ENG-1</div>")
    XCTAssertEqual(fromMcp.csp?.connectDomains, ["https://api.linear.app"])
    XCTAssertEqual(fromMcp.prefersBorder, true)

    let fromHTML = try XCTUnwrap(LoadedWidgetResource.parseHTTPResourceResponse(
      Data("<p>Raw</p>".utf8),
      contentType: "text/html; charset=utf-8"
    ))
    XCTAssertEqual(fromHTML.html, "<p>Raw</p>")
    XCTAssertNil(fromHTML.csp)

    // Base64 `blob` MCP resource response also decodes cleanly.
    let blobHTML = Data("<p>Blob MCP App</p>".utf8).base64EncodedString()
    let blobJSON = #"{"jsonrpc":"2.0","id":1,"result":{"contents":[{"uri":"ui://linear/blob","mimeType":"text/html;profile=mcp-app","blob":"\#(blobHTML)"}]}}"#
    let fromBlob = try XCTUnwrap(LoadedWidgetResource.parseMcpReadResponse(Data(blobJSON.utf8)))
    XCTAssertEqual(fromBlob.html, "<p>Blob MCP App</p>")

    // Streamable HTTP SSE `text/event-stream` response from `/mcp` also parses cleanly.
    let sseBody = "event: message\ndata: \(blobJSON)\n\n"
    let fromSSE = try XCTUnwrap(LoadedWidgetResource.parseMcpReadResponse(Data(sseBody.utf8)))
    XCTAssertEqual(fromSSE.html, "<p>Blob MCP App</p>")

    // Worker `GET /api/v1/account/mcpfs/resources/read` (`mcpfsUiResourceResponseSchema`) response.
    let mcpfsJSON = #"""
    {
      "uri": "ui://linear/issues",
      "server": "linear",
      "mimeType": "text/html;profile=mcp-app",
      "html": "<!doctype html><div>Linear Board</div>",
      "ui": {
        "csp": { "connectDomains": ["https://api.linear.app"] },
        "prefersBorder": true
      }
    }
    """#
    let fromMcpfs = try XCTUnwrap(LoadedWidgetResource.parseHTTPResourceResponse(
      Data(mcpfsJSON.utf8),
      contentType: "application/json"
    ))
    XCTAssertEqual(fromMcpfs.html, "<!doctype html><div>Linear Board</div>")
    XCTAssertEqual(fromMcpfs.csp?.connectDomains, ["https://api.linear.app"])
    XCTAssertEqual(fromMcpfs.prefersBorder, true)
  }

  func testResolveHandlesUpstreamMcpAppDetailsInlineAndRemoteAndBlobResource() throws {
    // 1. `details.mcpApp == 1` with inline `resources[].html` renders directly without a remote fetch.
    let inlineDetailsPage = try XCTUnwrap(AgentPage.resolve(
      toolResult: .object([
        "role": .string("toolResult"),
        "toolCallId": .string("m1"),
        "toolName": .string("mcpfs_call"),
        "details": .object([
          "mcpApp": .number(1),
          "source": .string("mcpfs"),
          "server": .string("linear"),
          "tool": .string("list_issues"),
          "resourceUri": .string("ui://linear/issues"),
          "title": .string("Linear Issues"),
          "readPath": .string("/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissues"),
          "resources": .array([
            .object([
              "uri": .string("ui://linear/issues"),
              "mimeType": .string("text/html;profile=mcp-app"),
              "html": .string("<!doctype html><h1>Issues</h1>"),
              "ui": .object([
                "csp": .object(["connectDomains": .array([.string("https://api.linear.app")])]),
                "prefersBorder": .bool(true),
              ]),
            ]),
          ]),
        ]),
      ]),
      toolName: "mcpfs_call"
    ))
    XCTAssertEqual(inlineDetailsPage.source, .inline(html: "<!doctype html><h1>Issues</h1>", uri: "ui://linear/issues"))
    XCTAssertEqual(inlineDetailsPage.title, "Linear Issues")
    XCTAssertEqual(inlineDetailsPage.csp?.connectDomains, ["https://api.linear.app"])
    XCTAssertEqual(inlineDetailsPage.prefersBorder, true)

    // 2. `details.mcpApp == 1` with `htmlOmitted: true` resolves to `.uiResource` for remote fetch.
    let remoteDetailsPage = try XCTUnwrap(AgentPage.resolve(
      toolResult: .object([
        "role": .string("toolResult"),
        "toolCallId": .string("m2"),
        "toolName": .string("mcpfs_call"),
        "details": .object([
          "mcpApp": .number(1),
          "source": .string("mcpfs"),
          "server": .string("linear"),
          "tool": .string("list_issues"),
          "resourceUri": .string("ui://linear/issues"),
          "readPath": .string("/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissues"),
          "resources": .array([
            .object([
              "uri": .string("ui://linear/issues"),
              "mimeType": .string("text/html;profile=mcp-app"),
              "htmlOmitted": .bool(true),
            ]),
          ]),
        ]),
      ]),
      toolName: "mcpfs_call"
    ))
    XCTAssertEqual(remoteDetailsPage.source, .uiResource(uri: "ui://linear/issues", server: "linear"))
    XCTAssertEqual(remoteDetailsPage.title, "List issues")

    // 3. `details.mcpApp == 1` with a mismatched auxiliary resource URI must NOT render the auxiliary HTML or borrow its CSP.
    let mismatchedDetailsPage = try XCTUnwrap(AgentPage.resolve(
      toolResult: .object([
        "role": .string("toolResult"),
        "toolCallId": .string("m3"),
        "toolName": .string("mcpfs_call"),
        "details": .object([
          "mcpApp": .number(1),
          "source": .string("mcpfs"),
          "server": .string("linear"),
          "tool": .string("list_issues"),
          "resourceUri": .string("ui://linear/issues"),
          "readPath": .string("/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissues"),
          "resources": .array([
            .object([
              "uri": .string("ui://linear/auxiliary"),
              "mimeType": .string("text/html;profile=mcp-app"),
              "html": .string("<!doctype html><h1>Wrong</h1>"),
              "ui": .object([
                "csp": .object(["connectDomains": .array([.string("https://aux.example.com")])]),
              ]),
            ]),
          ]),
        ]),
      ]),
      toolName: "mcpfs_call"
    ))
    XCTAssertEqual(mismatchedDetailsPage.source, .uiResource(uri: "ui://linear/issues", server: "linear"))
    XCTAssertNil(mismatchedDetailsPage.csp)

    // 4. Plain text JSON with unknown `toolName == nil` fails closed and does NOT hijack into a widget.
    XCTAssertNil(AgentPage.resolve(
      toolResult: .object([
        "content": .array([.object(["type": .string("text"), "text": .string(#"{"uiUri":"ui://axo/widget/\#(String(repeating: "ab", count: 32))","mimeType":"text/html"}"#)])]),
      ]),
      toolName: nil
    ))

    // 5. Inline `resource` block carrying base64 `blob` decodes as inline HTML.
    let blobHTML = Data("<!doctype html><p>Inline Blob</p>".utf8).base64EncodedString()
    let blobPage = try XCTUnwrap(AgentPage.resolve(
      toolResult: .object([
        "content": .array([
          .object([
            "type": .string("resource"),
            "resource": .object([
              "uri": .string("ui://charts/blob"),
              "mimeType": .string("text/html;profile=mcp-app"),
              "blob": .string(blobHTML),
            ]),
          ]),
        ]),
      ]),
      toolName: "mcp__charts__blob"
    ))
    XCTAssertEqual(blobPage.source, .inline(html: "<!doctype html><p>Inline Blob</p>", uri: "ui://charts/blob"))
  }
}
