import AxoProtocol
import XCTest

@testable import AxoMobileModel

/// A tool shows what it was given, and the tools used one after another are a block headed by what
/// they did. As on the web.
@MainActor
final class ToolGroupsTests: XCTestCase {
  private func call(_ id: String, _ name: String, _ arguments: String) -> String {
    #"{"type":"toolCall","id":"\#(id)","name":"\#(name)","arguments":\#(arguments)}"#
  }

  private func tools(_ calls: String...) -> [ToolActivity] {
    let record = piRecord(1, message: #"{"role":"assistant","content":[\#(calls.joined(separator: ","))]}"#)
    return ChatTranscript(records: [record]).messages.compactMap(\.tool)
  }


  func testAllWebActionWordingMatchesForRowsAndEveryStatus() {
    let samples: [(String, String, String, String)] = [
      ("hosts_list", "List hosts", "Listed hosts", "Listing hosts…"),
      ("projects_list", "List projects", "Listed projects", "Listing projects…"),
      ("projects_get", "Get project", "Checked project", "Checking project…"),
      ("projects_create", "Create project", "Created project", "Creating project…"),
      ("projects_update", "Update project", "Updated project", "Updating project…"),
      ("projects_move", "Move session", "Moved session", "Moving session…"),
      ("projects_coordinate", "Update project coordinator", "Updated project coordinator", "Updating project coordinator…"),
      ("projects_usage", "Check project usage", "Checked project usage", "Checking project usage…"),
      ("agents_list", "List agents", "Listed agents", "Listing agents…"),
      ("agents_get", "Check agent", "Checked agent", "Checking agent…"),
      ("agents_create", "Start agent", "Started agent", "Starting agent…"),
      ("agents_prompt", "Message agent", "Messaged agent", "Messaging agent…"),
      ("agents_history", "Read agent history", "Read agent history", "Reading agent history…"),
      ("agents_update", "Update agent", "Updated agent", "Updating agent…"),
      ("agents_supervise", "Supervise agent", "Supervised agent", "Supervising agent…"),
      ("agents_sessions", "List agent sessions", "Listed agent sessions", "Listing agent sessions…"),
      ("agents_cancel", "Stop agent", "Stopped agent", "Stopping agent…"),
      ("agents_delete", "Delete agent", "Deleted agent", "Deleting agent…"),
      ("agents_configure", "Update agent configuration", "Updated agent configuration", "Updating agent configuration…"),
      ("agents_models", "List agent models", "Listed agent models", "Listing agent models…"),
      ("agents_submission", "Check message delivery", "Checked message delivery", "Checking message delivery…"),
      ("agents_supervisions", "List agent supervisions", "Listed agent supervisions", "Listing agent supervisions…"),
      ("agents_unsupervise", "Stop agent supervision", "Stopped agent supervision", "Stopping agent supervision…"),
      ("agents_wake", "Start agent", "Started agent", "Starting agent…"),
      ("sessions_list", "List sessions", "Listed sessions", "Listing sessions…"),
      ("sessions_get", "Check session", "Checked session", "Checking session…"),
      ("sessions_read", "Read session", "Read session", "Reading session…"),
      ("sessions_search", "Search sessions", "Searched sessions", "Searching sessions…"),
      ("sessions_create", "Create session", "Created session", "Creating session…"),
      ("sessions_delete", "Delete session", "Deleted session", "Deleting session…"),
      ("sessions_append", "Write session message", "Wrote session message", "Writing session message…"),
      ("sessions_fork", "Create session branch", "Created session branch", "Creating session branch…"),
      ("sessions_merge", "Merge session", "Updated session branch", "Updating session branch…"),
      ("sessions_rebase", "Rebase session", "Updated session branch", "Updating session branch…"),
      ("sessions_redact", "Redact session", "Updated session redaction", "Updating session redaction…"),
      ("sessions_share", "Share session", "Shared session", "Sharing session…"),
      ("sessions_unshare", "Stop session sharing", "Stopped session sharing", "Stopping session sharing…"),
      ("sessions_translate", "Translate session", "Created session translation", "Creating session translation…"),
      ("elicitation_create", "Ask user", "Asked user", "Asking user…"),
      ("apps_tools_search", "Search app tools", "Searched app tools", "Searching app tools…"),
      ("apps_tools_call", "Run app tool", "Ran app tool", "Running app tool…"),
      ("terminals_list", "List terminals", "Listed terminals", "Listing terminals…"),
      ("terminals_create", "Open terminal", "Opened terminal", "Opening terminal…"),
      ("terminals_read", "Read terminal", "Read terminal", "Reading terminal…"),
      ("terminals_write", "Write terminal input", "Wrote terminal input", "Writing terminal input…"),
      ("terminals_close", "Close terminal", "Closed terminal", "Closing terminal…"),
      ("terminals_resize", "Update terminal size", "Updated terminal size", "Updating terminal size…"),
      ("terminals_signal", "Signal terminal", "Messaged terminal", "Messaging terminal…"),
      ("timers_list", "List timers", "Listed timers", "Listing timers…"),
      ("timers_create", "Create timer", "Created timer", "Creating timer…"),
      ("timers_cancel", "Stop timer", "Stopped timer", "Stopping timer…"),
      ("files_list", "List files", "Listed files", "Listing files…"),
      ("files_delete", "Delete file", "Deleted file", "Deleting file…"),
      ("files_upload_prepare", "Create file upload", "Created file upload", "Creating file upload…"),
      ("app_assets_list", "List files", "Listed files", "Listing files…"),
      ("app_assets_get", "Get file", "Checked file", "Checking file…"),
      ("app_assets_read", "Read file", "Read file", "Reading file…"),
      ("app_assets_save", "Save file", "Saved file", "Saving file…"),
      ("computer_list_apps", "List apps", "Listed apps", "Listing apps…"),
      ("computer_list_windows", "List windows", "Listed windows", "Listing windows…"),
      ("computer_get_window_state", "Check window", "Checked window", "Checking window…"),
      ("computer_capabilities", "Check computer capabilities", "Checked computer capabilities", "Checking computer capabilities…"),
      ("computer_screenshot", "Take screenshot", "Created screenshot", "Creating screenshot…"),
      ("computer_act", "Run computer action", "Ran computer action", "Running computer action…"),
      ("computer_run_steps", "Run computer steps", "Ran computer steps", "Running computer steps…"),
      ("computer_request_input", "Ask for computer input", "Asked for computer input", "Asking for computer input…"),
      ("bash", "Run command", "Ran command", "Running command…"),
      ("exec_command", "Run command", "Ran command", "Running command…"),
      ("shell_command", "Run command", "Ran command", "Running command…"),
      ("read", "Read file", "Read file", "Reading file…"),
      ("edit", "Edit file", "Updated file", "Updating file…"),
      ("write", "Write file", "Wrote file", "Writing file…"),
      ("codemode", "Run code", "Ran code", "Running code…"),
      ("mcpScript", "Run script", "Ran script", "Running script…"),
      ("exec", "Run code", "Ran code", "Running code…"),
      ("web_search", "Search web", "Searched web", "Searching web…"),
      ("source_check", "Check sources", "Checked sources", "Checking sources…"),
      ("fetch_content", "Read web content", "Read web content", "Reading web content…"),
      ("get_search_content", "Read search results", "Read search results", "Reading search results…"),
      ("model_fallback_config", "Update model fallback settings", "Updated model fallback settings", "Updating model fallback settings…"),
    ]
    for (name, label, past, running) in samples {
      XCTAssertEqual(finished([name])[0].displayName, label, name)
      XCTAssertEqual(finished([name])[0].summary, past, name)
      XCTAssertEqual(tools(call("x", name, "{}"))[0].summary, running, name)
      XCTAssertEqual(finished([name], failed: true)[0].summary, "Failed · " + label, name)
    }
  }

  func testAToolShowsWhatItWasGiven() {
    let all = tools(
      call("a", "bash", #"{"command":"ls -la"}"#),
      call("b", "codemode", #"{"code":"return 1;"}"#),
      call("c", "edit", #"{"path":"a.ts","edits":[{"oldText":"a\nb","newText":"c"}]}"#),
      call("d", "write", #"{"path":"a.ts","content":"x"}"#),
      call("e", "read", #"{"path":"a.ts","offset":5,"limit":10}"#),
      call("f", "mcp", #"{"server":"linear","search":""}"#))
    XCTAssertEqual(all.count, 6)
    let (shell, script, edit, write, read, other) = (all[0], all[1], all[2], all[3], all[4], all[5])
    XCTAssertEqual(shell.input, ToolInput(kind: .command, text: "ls -la"))
    XCTAssertEqual(script.input, ToolInput(kind: .code, text: "return 1;"))
    XCTAssertEqual(edit.input, ToolInput(kind: .diff, text: "-a\n-b\n+c"))
    XCTAssertEqual(write.input, ToolInput(kind: .text, text: "x"))
    XCTAssertNil(read.input, "a read says it all in its subtitle")
    XCTAssertEqual(read.subtitle, "a.ts · lines 5–14")
    XCTAssertEqual(other.input, ToolInput(kind: .arguments, text: "{\n  \"server\": \"linear\"\n}"))
    XCTAssertEqual(script.preview, "return 1;")
    XCTAssertEqual(shell.preview, "ls -la")
  }

  func testABlockIsHeadedByWhatItDid() {
    let reads = tools(
      call("a", "read", #"{"path":"a.ts"}"#), call("b", "read", #"{"path":"b.ts"}"#), call("c", "bash", #"{"command":"ls"}"#))
    XCTAssertEqual(ToolGroupPlace.title(of: reads), "Read 2 files, ran a command")
    let edits = tools(
      call("a", "edit", #"{"path":"a.ts","edits":[]}"#), call("b", "edit", #"{"path":"a.ts","edits":[]}"#),
      call("c", "codemode", #"{"code":"1"}"#), call("d", "codemode", #"{"code":"2"}"#))
    XCTAssertEqual(ToolGroupPlace.title(of: edits), "Edited a file, ran 2 scripts")
    let other = tools(call("a", "mcp", "{}"), call("b", "mcp", "{}"), call("c", "mcp", "{}"))
    XCTAssertEqual(ToolGroupPlace.title(of: other), "Running MCP 3 times")
  }

  func testCompletedMultiToolBlocksCollapseExpandAndRetainToolIdentityAndOutputState() throws {
    let records = [
      piRecord(1, message: #"{"role":"assistant","content":[\#(call("a", "read", #"{"path":"a.swift"}"#)),\#(call("b", "bash", #"{"command":"pwd"}"#))]}"#),
      piRecord(2, message: #"{"role":"toolResult","toolCallId":"a","content":[{"type":"text","text":"file contents"},{"type":"image","data":"aA==","mimeType":"image/png"}]}"#),
      piRecord(3, message: #"{"role":"toolResult","toolCallId":"b","content":[{"type":"text","text":"/tmp"}]}"#),
    ]
    let feed = ConversationFeed(ticks: false)
    feed.update(transcript: ChatTranscript(records: records), pending: [])
    let leader = try XCTUnwrap(feed.items.first)
    let second = feed.items[1]
    XCTAssertEqual(feed.items.count, 2)
    XCTAssertEqual(feed.visibleItems.map(\.id), [leader.id])
    XCTAssertEqual(leader.disclosure?.status, .completed)
    XCTAssertEqual(leader.disclosure?.expanded, false)
    XCTAssertEqual(leader.groupImageIDs, [leader.id], "Returned pictures remain visible under a collapsed header")
    var held: String?
    feed.changed = { [weak feed] _ in held = feed?.held }
    feed.toggleGroup(leader.id)
    XCTAssertEqual(held, leader.id)
    XCTAssertEqual(leader.disclosure?.expanded, true)
    XCTAssertEqual(feed.visibleItems.map(\.id), feed.items.map(\.id))
    feed.toggleOpen(second.id)
    feed.toggleGroup(leader.id)
    XCTAssertEqual(feed.visibleItems.count, 1)
    feed.update(transcript: ChatTranscript(records: records), pending: [])
    XCTAssertEqual(leader.disclosure?.expanded, false)
    feed.toggleGroup(leader.id)
    XCTAssertTrue(feed.visibleItems[1] === second)
    XCTAssertTrue(second.open, "Folding a group does not discard tool output state")
    XCTAssertNil(feed.held)
  }

  func testRunningAndFailedGroupsStayOpenAndCompletionFoldsByDefault() throws {
    let callRecord = piRecord(1, message: #"{"role":"assistant","content":[\#(call("a", "read", "{}")),\#(call("b", "bash", "{}"))]}"#)
    let firstResult = piRecord(2, message: #"{"role":"toolResult","toolCallId":"a","content":[]}"#)
    let success = piRecord(3, message: #"{"role":"toolResult","toolCallId":"b","content":[]}"#)
    let failed = piRecord(3, message: #"{"role":"toolResult","toolCallId":"b","isError":true,"content":[]}"#)
    let feed = ConversationFeed(ticks: false)
    feed.update(transcript: ChatTranscript(records: [callRecord, firstResult]), pending: [])
    let header = try XCTUnwrap(feed.items.first)
    XCTAssertEqual(header.disclosure?.status, .running)
    feed.toggleGroup(header.id)
    XCTAssertEqual(feed.visibleItems.count, 2)
    XCTAssertEqual(header.disclosure?.expanded, true)
    feed.update(transcript: ChatTranscript(records: [callRecord, firstResult, success]), pending: [])
    XCTAssertEqual(header.disclosure?.status, .completed)
    XCTAssertEqual(feed.visibleItems.count, 1)
    feed.update(transcript: ChatTranscript(records: [callRecord, firstResult, failed]), pending: [])
    XCTAssertEqual(header.disclosure?.status, .failed)
    XCTAssertEqual(header.disclosure?.expanded, true)
    feed.toggleGroup(header.id)
    XCTAssertEqual(feed.visibleItems.count, 2)
    // A lone completed tool stays a normal tool row, without a disclosure header.
    feed.update(transcript: ChatTranscript(records: [piRecord(4, message: #"{"role":"assistant","content":[\#(call("c", "read", "{}"))]}"#)]), pending: [])
    XCTAssertNil(feed.items.first?.disclosure)
    XCTAssertEqual(feed.visibleItems.count, 1)
  }

  private func finished(_ names: [String], failed: Bool = false) -> [ToolActivity] {
    let calls = names.enumerated().map { call("tool-\($0.offset)", $0.element, "{}") }
    let assistant = piRecord(1, message: #"{"role":"assistant","content":[\#(calls.joined(separator: ","))]}"#)
    let results = names.indices.map { index in
      piRecord(Int64(index + 2), message:
        #"{"role":"toolResult","toolCallId":"tool-\#(index)","isError":\#(failed),"content":[{"type":"text","text":"done"}]}"#)
    }
    return ChatTranscript(records: [assistant] + results).messages.compactMap(\.tool)
  }

  func testFleetSummariesShareNaturalVerbsWithoutRepeatingThem() {
    let names = ["hosts_list", "projects_list", "agents_list"]
    XCTAssertEqual(ToolGroupPlace.title(of: finished(names)), "Listed hosts, projects, and agents")
    let running = tools(call("a", names[0], "{}"), call("b", names[1], "{}"), call("c", names[2], "{}"))
    XCTAssertEqual(ToolGroupPlace.title(of: running), "Listing hosts, projects, and agents")
    XCTAssertEqual(ToolGroupPlace.title(of: finished(["hosts_list", "agents_prompt", "agents_history"])),
      "Listed hosts, messaged agent, read agent history")
  }

  func testSummariesCapDistinctActionsAndCountEveryHiddenCall() {
    let names = ["hosts_list", "projects_list", "agents_list", "agents_prompt", "agents_history", "agents_prompt"]
    XCTAssertEqual(ToolGroupPlace.title(of: finished(names)), "Listed hosts, projects, and agents · +3 more")
    XCTAssertEqual(ToolGroupPlace.title(of: finished([])), "")
    XCTAssertEqual(ToolGroupPlace.title(of: finished(["hosts_list", "hosts_list"])), "Listed hosts 2 times")
  }

  func testLongUnknownNamesAreHumanizedAndBoundedWithoutChangingTheIdentifier() {
    let raw = "mcp__github__" + String(repeating: "long_tool_", count: 30)
    let tool = finished([raw])[0]
    XCTAssertEqual(tool.name, raw)
    XCTAssertEqual(tool.displayName, "GitHub · Long tool " + Array(repeating: "long tool", count: 29).joined(separator: " "))
    let title = ToolGroupPlace.title(of: [tool])
    XCTAssertEqual(title.count, 52, "Ran plus at most 48 characters")
    XCTAssertTrue(title.hasSuffix("…"))
  }

  func testMCPAndFunctionsNamespacesKeepHumanNamesAndStatus() {
    let samples: [(String, String)] = [
      ("mcp__axo__hosts_list", "List hosts"),
      ("functions.mcp__axo__projects_get", "Get project"),
      ("functions.agents_prompt", "Message agent"),
      ("mcp__github__get_pull_request", "GitHub · Get pull request"),
      ("someJSONTool", "Some jsontool"), ("odd.tool-name", "Odd tool name"), ("", "Tool"),
    ]
    for (raw, label) in samples {
      let tool = finished([raw])[0]
      XCTAssertEqual(tool.name, raw)
      XCTAssertEqual(tool.displayName, label)
      XCTAssertEqual(finished([raw], failed: true)[0].summary, "Failed · " + label)
    }
    XCTAssertEqual(finished(["mcp__github__get_pull_request"])[0].summary, "Ran GitHub · Get pull request")
    XCTAssertEqual(tools(call("x", "functions.agents_prompt", "{}"))[0].summary, "Messaging agent…")
  }

  func testSameFileWithDifferentReadRangesCountsOnce() {
    let reads = tools(call("a", "read", #"{"path":"a.swift","offset":1,"limit":10}"#),
      call("b", "read", #"{"path":"a.swift","offset":11,"limit":10}"#))
    XCTAssertEqual(ToolGroupPlace.title(of: reads), "Read a file")
  }

  func testTheFeedTellsEachToolItsPlaceInItsBlock() {
    let records = [
      piRecord(1, message: #"{"role":"user","content":"go"}"#),
      piRecord(
        2,
        message: #"{"role":"assistant","content":[{"type":"text","text":"Looking."},\#(call("a", "read", #"{"path":"a.ts"}"#)),\#(call("b", "bash", #"{"command":"ls"}"#))]}"#),
      piRecord(3, message: #"{"role":"assistant","content":[{"type":"text","text":"One more."},\#(call("c", "bash", #"{"command":"pwd"}"#))]}"#),
    ]
    let feed = ConversationFeed(ticks: false)
    feed.update(transcript: ChatTranscript(records: records), pending: [])
    feed.opened()
    XCTAssertEqual(feed.items.map(\.group), [
      nil, nil,
      ToolGroupPlace(first: true, last: false, title: "Read a file, ran a command"),
      ToolGroupPlace(first: false, last: true, title: nil),
      nil,
      ToolGroupPlace(first: true, last: true, title: nil),
    ])
  }

  func testAToolJoiningABlockChangesTheRowAboveIt() {
    let first = piRecord(1, message: #"{"role":"assistant","content":[\#(call("a", "bash", #"{"command":"ls"}"#))]}"#)
    let feed = ConversationFeed(ticks: false)
    var grew: Set<String> = []
    feed.changed = { grew.formUnion($0) }
    feed.update(transcript: ChatTranscript(records: [first]), pending: [])
    feed.opened()
    let above = feed.items[0]
    XCTAssertEqual(above.group, ToolGroupPlace(first: true, last: true, title: nil))
    grew = []
    let second = piRecord(2, message: #"{"role":"assistant","content":[\#(call("b", "read", #"{"path":"a.ts"}"#))]}"#)
    feed.update(transcript: ChatTranscript(records: [first, second]), pending: [])
    XCTAssertEqual(above.group, ToolGroupPlace(first: true, last: false, title: "Ran a command, read a file"))
    XCTAssertTrue(grew.contains(above.id), "the list sizes the row it joined")
  }

  func testOpeningARowSizesItAtOnceAndAsksTheListToHoldIt() {
    let record = piRecord(1, message: #"{"role":"assistant","content":[\#(call("a", "bash", #"{"command":"ls"}"#))]}"#)
    let feed = ConversationFeed(ticks: false)
    feed.update(transcript: ChatTranscript(records: [record]), pending: [])
    feed.opened()
    let row = feed.items[0]
    var told: (grew: Set<String>, held: String?)?
    feed.changed = { [weak feed] grew in told = (grew, feed?.held) }
    feed.toggleOpen(row.id)
    XCTAssertTrue(row.open)
    XCTAssertEqual(told?.grew, [row.id], "the list sizes it in the same turn")
    XCTAssertEqual(told?.held, row.id, "and keeps it where it is")
    XCTAssertNil(feed.held, "read once")
    // It stays open as the transcript changes around it.
    feed.update(transcript: ChatTranscript(records: [record]), pending: [])
    XCTAssertTrue(row.open)
  }
}
