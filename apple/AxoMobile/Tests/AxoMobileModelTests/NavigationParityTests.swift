import AxoProtocol
import Foundation
import Observation
import XCTest
@testable import AxoMobileModel

@MainActor
final class NavigationParityTests: XCTestCase {
  private let hostA = UUID(uuidString: "00000000-0000-0000-0000-000000000001")!
  private let hostB = UUID(uuidString: "00000000-0000-0000-0000-000000000002")!
  private func host(_ id: UUID, online: Bool = true) -> RemoteHost {
    RemoteHost(hostId: id, hostGeneration: id, label: "Machine", status: online ? .online : .offline, sessions: [])
  }
  private func ref(_ id: UInt32, _ host: UUID) -> ProjectSession { ProjectSession(hostId: host, sessionId: .fixture(id)) }
  private func entry(_ id: UInt32, _ name: String, at: Int64 = 100, status: RemoteSessionStatus = .ready,
                     on idHost: UUID? = nil, online: Bool = true) -> ChatMenuEntry {
    let target = idHost ?? hostA
    return ChatMenuEntry(host: host(target, online: online), session: RemoteSession(hostId: target,
      sessionId: .fixture(id), name: name, status: status, hasAgent: true, lastMessageAt: at, createdAt: Int64(id)))
  }
  private func insert(_ entry: ChatMenuEntry, into directory: SessionDirectory) {
    directory.upsert(entry.session, host: entry.host)
  }

  func testDescriptionTrimsJoinsAndOmitsEmptyMetadata() {
    XCTAssertEqual(SessionDescription(purpose: " \n ", statusText: nil).text, "")
    XCTAssertEqual(SessionDescription(purpose: " Purpose \n", statusText: " Progress ").text, "Purpose · Progress")
    XCTAssertEqual(SessionDescription(purpose: nil, statusText: " Progress ").text, "Progress")
  }

  func testDescriptionBudgetIncludesSeparatorAndEllipsis() {
    let exact = String(repeating: "a", count: 256)
    XCTAssertEqual(SessionDescription(purpose: exact, statusText: nil).text, exact)
    let full = exact + "b"
    let result = SessionDescription(purpose: full, statusText: nil)
    XCTAssertEqual(result.text, String(repeating: "a", count: 255) + "…")
    XCTAssertEqual(result.fullText, full, "Accessibility must retain the original complete text")
    XCTAssertEqual(result.text.unicodeScalars.count, 256)
    let combined = SessionDescription(purpose: String(repeating: "a", count: 250), statusText: "Progress")
    XCTAssertEqual(combined.text.unicodeScalars.count, 256)
    XCTAssertTrue(combined.text.hasSuffix("…"))
  }

  func testDescriptionCountsUnicodeCodePointsNotUTF16OrGraphemes() {
    let emoji = String(repeating: "🦀", count: 256)
    XCTAssertEqual(SessionDescription(purpose: emoji, statusText: nil).text, emoji)
    let joined = String(repeating: "👩🏽‍💻", count: 100)
    let result = SessionDescription(purpose: joined, statusText: nil)
    XCTAssertEqual(result.text.unicodeScalars.count, 256)
    XCTAssertEqual(result.fullText, joined)
    XCTAssertEqual(SessionDescription(purpose: String(repeating: "a", count: 254) + "  more", statusText: nil).text,
                   String(repeating: "a", count: 254) + "…")
  }

  func testTitleOrderUsesLeadingTrimBaseNumericThenHostAndSessionNotActivity() {
    let rows = [entry(3, " task 10", at: 500), entry(2, "Tásk 2", at: 900, on: hostB),
                entry(4, "task 2", at: 1), entry(1, "TASK 2", at: 800)]
    XCTAssertEqual(rows.sorted(by: ChatMenu.compareTitles).map(\.projectRef),
                   [ref(1, hostA), ref(4, hostA), ref(2, hostB), ref(3, hostA)])
    let updated = entry(1, "TASK 2", at: 10_000)
    XCTAssertFalse(ChatMenu.compareTitles(updated, rows[3]))
    XCTAssertFalse(ChatMenu.compareTitles(rows[3], updated))
  }

  func testSidebarHasOnlyPinnedAndSessionsWithWorkingAZThenRecentHistory() {
    let rows = [entry(1, "Recent", at: 999), entry(2, "Zulu", status: .working),
                entry(3, "Alpha", at: 10, status: .starting), entry(4, "Needs you", status: .needsAttention),
                entry(5, "Pin", at: 1)]
    let sections = ChatGrouping.sidebarSections(rows, pins: ChatPins([.fixture(5)]))
    XCTAssertEqual(sections.map(\.group), [.pinned, .sessions])
    XCTAssertEqual(sections[1].chats.map(\.session.displayName), ["Alpha", "Zulu", "Recent", "Needs you"])
    XCTAssertEqual(sections[0].chats.map(\.session.displayName), ["Pin"])
  }

  func testSidebarExplicitSortAndPinsAndHeldOrder() {
    let a = entry(1, "Zulu", at: 300), b = entry(2, "Alpha", at: 200, status: .working)
    var settings = ChatGroupingSettings()
    settings.earlierOrder = .name
    let sorted = ChatGrouping.sidebarSections([a, b], pins: ChatPins(), settings: settings)
    XCTAssertEqual(sorted[0].chats, [b, a])
    let held = ChatGrouping.sidebarSections([a, b], pins: ChatPins())
    let live = ChatGrouping.sidebarSections([entry(3, "Fresh"), a, b], pins: ChatPins([.fixture(1)]))
    let result = ChatGrouping.holdingSidebar(held, live: live)
    XCTAssertEqual(result.map(\.group), [.pinned, .sessions])
    XCTAssertEqual(result[0].chats, [a])
    XCTAssertEqual(result[1].chats.map(\.session.displayName), ["Fresh", "Alpha"])
    let oldSettings = ChatGroupingSettings(storedValue: Data(#"{"earlierCollapsed":true}"#.utf8))
    XCTAssertFalse(oldSettings.sessionsCollapsed, "Folding old history must not hide recent work")
  }

  func testIndexedDefaultOrderIncludesOldWorkBeyondRecentWindow() {
    let directory = SessionDirectory()
    for id in UInt32(1)...350 {
      insert(entry(id, "Task \(id)", at: Int64(id), status: id <= 5 ? .working : .ready), into: directory)
    }
    XCTAssertEqual(directory.navigationEntries(limit: 5).map(\.session.displayName), (1...5).map { "Task \($0)" })
    XCTAssertEqual(directory.navigationEntries(offset: 5, limit: 2).map(\.session.displayName), ["Task 350", "Task 349"])
    XCTAssertEqual(directory.entries(limit: 2).map(\.session.displayName), ["Task 350", "Task 349"],
                   "Latest activity and project aggregates must remain recent-first")
    insert(entry(2, "A renamed task", at: 9999, status: .working), into: directory)
    XCTAssertEqual(directory.navigationEntries(limit: 1).first?.session.displayName, "A renamed task")
    insert(entry(2, "A renamed task", at: 9999), into: directory)
    XCTAssertEqual(directory.navigationEntries(limit: 1).first?.session.displayName, "Task 1")
    XCTAssertEqual(directory.entries(limit: 1).first?.session.displayName, "A renamed task")
  }

  func testInferredWorkRekeysOneRowAndSearchUntilExplicitSettlement() async throws {
    let directory = SessionDirectory()
    let project = AccountProject(sessions: [ref(1, hostA), ref(2, hostA)])
    directory.setProjects([project])
    insert(entry(1, "Alpha", at: 1), into: directory)
    insert(entry(2, "Newest", at: 1000), into: directory)
    directory.setRunning(true, in: ref(1, hostA))
    XCTAssertEqual(directory.navigationEntries(limit: 1).first?.projectRef, ref(1, hostA))
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .working), 1)
    XCTAssertEqual(directory.summary(project.id).working, 1)
    var options = DirectorySearch.Options()
    options.order = .workingFirst
    let found = try await directory.searchResults("", options: options)
    XCTAssertEqual(found.first?.projectRef, ref(1, hostA))
    insert(entry(1, "Alpha", at: 2), into: directory)
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .working), 1, "Duplicate ready metadata does not settle live work")
    insert(entry(1, "Alpha", at: 3, status: .working), into: directory)
    insert(entry(1, "Alpha", at: 4), into: directory)
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .working), 0, "Working to ready is explicit settlement")
    directory.setRunning(true, in: ref(1, hostA))
    directory.setRunning(false, in: ref(1, hostA))
    XCTAssertEqual(directory.summary(project.id).working, 0)
  }

  func testWorkspaceGroupsCountersRequestsOfflineMovesAndRemoval() {
    let directory = SessionDirectory()
    var project = AccountProject(name: "Workspace", sessions: [ref(1, hostA), ref(2, hostA), ref(3, hostA), ref(4, hostB)])
    directory.setProjects([project])
    for row in [entry(1, "Zulu", status: .working), entry(2, "Alpha", status: .starting),
                entry(3, "Wait", status: .needsAttention), entry(4, "Offline", status: .working, on: hostB, online: false)] {
      insert(row, into: directory)
    }
    XCTAssertEqual(directory.workspaceEntries(in: project.id, group: .working).map(\.session.displayName), ["Alpha", "Zulu"])
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .needsYou), 1)
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .idle), 1)
    directory.setAsking([ref(1, hostA), ref(4, hostB)])
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .needsYou), 3)
    XCTAssertEqual(directory.workspaceEntries(in: project.id, group: .working).map(\.session.displayName), ["Alpha"])
    XCTAssertEqual(directory.summary(project.id).working, 2, "A working request remains working in aggregate markers")
    directory.setAsking([])
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .working), 2)
    project.sessions.removeAll { $0 == ref(2, hostA) }
    directory.setProject(project)
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .working), 1)
    XCTAssertEqual(directory.navigationEntries(standaloneOnly: true).map(\.projectRef), [ref(2, hostA)])
    directory.remove(ref(1, hostA))
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .working), 0)
    XCTAssertEqual(directory.summary(project.id).count, 2)
  }

  func testWorkspaceCapKeepsSelectionAndTitleSortWithoutChangingLatest() {
    let directory = SessionDirectory()
    let project = AccountProject(sessions: (1...70).map { ref(UInt32($0), hostA) })
    directory.setProjects([project])
    for id in UInt32(1)...70 { insert(entry(id, "Task \(id)", at: Int64(id), status: .working), into: directory) }
    let rows = directory.workspaceEntries(in: project.id, group: .working, limit: 50, keeping: ref(70, hostA))
    XCTAssertEqual(rows.count, 50)
    XCTAssertEqual(rows.last?.projectRef, ref(70, hostA))
    XCTAssertEqual(rows.map(\.projectRef), rows.sorted(by: ChatMenu.compareTitles).map(\.projectRef))
    XCTAssertEqual(directory.summary(project.id).latest?.projectRef, ref(70, hostA))
    XCTAssertEqual(directory.workspaceEntries(in: project.id, group: .idle, keeping: ref(70, hostA)), [])
    XCTAssertTrue(directory.workspaceEntries(in: project.id, group: .working, limit: 0, keeping: ref(70, hostA)).isEmpty)
  }

  func testSearchDefaultAndExplicitOrdersApplyBeforeTopKAndRespectHostTie() async throws {
    let directory = SessionDirectory()
    let rows = [entry(1, "Task 10", at: 1, status: .working), entry(2, "Task 2", at: 2, status: .working),
                entry(3, "Newest", at: 999), entry(4, "Task 2", at: 1000, status: .working, on: hostB)]
    for row in rows { insert(row, into: directory) }
    directory.publishSearchChanges()
    var options = DirectorySearch.Options()
    options.order = .workingFirst
    let defaults = try await directory.searchResults("", limit: 2, options: options)
    XCTAssertEqual(defaults.map(\.projectRef), [ref(2, hostA), ref(4, hostB)])
    options.order = .activity
    let recent = try await directory.searchResults("", limit: 2, options: options)
    XCTAssertEqual(recent.map(\.projectRef), [ref(4, hostB), ref(3, hostA)])
    options.order = .name
    let names = try await directory.searchResults("task", limit: 2, options: options)
    XCTAssertEqual(names.map(\.projectRef), [ref(2, hostA), ref(4, hostB)])
    options.order = .created
    let created = try await directory.searchResults("", limit: 1, options: options)
    XCTAssertEqual(created.first?.projectRef, ref(4, hostB))
  }

  func testWorkspaceSearchUsesExclusiveGroupsAndKeepsPendingWorkingInNeedsYou() async throws {
    let directory = SessionDirectory()
    let project = AccountProject(name: "Project", sessions: [ref(1, hostA), ref(2, hostA), ref(3, hostA)])
    directory.setProjects([project])
    for row in [entry(1, "Task Z", status: .working), entry(2, "Task A", status: .working), entry(3, "Task idle")] {
      insert(row, into: directory)
    }
    directory.setAsking([ref(1, hostA)])
    var options = DirectorySearch.Options()
    let expectedGroups: [(SessionDirectory.WorkspaceGroup, UInt32)] = [(.needsYou, 1), (.working, 2), (.idle, 3)]
    for (group, expected) in expectedGroups {
      options.workspaceGroup = group
      options.order = group == .working ? .name : .activity
      let found = try await directory.searchResults("task", project: project.id, options: options)
      XCTAssertEqual(found.map(\.projectRef), [ref(expected, hostA)])
    }
  }

  func testWorkspaceSearchReportsFullCountsWithBoundedRowsAndExactSelectedLookup() async throws {
    let directory = SessionDirectory()
    var project = AccountProject(name: "Project", sessions: (1...75).map { ref(UInt32($0), hostA) })
    project.coordinator = ref(75, hostA)
    directory.setProjects([project])
    for id in UInt32(1)...75 { insert(entry(id, "Task \(id)", at: Int64(id), status: .working), into: directory) }
    directory.publishSearchChanges()
    var options = DirectorySearch.Options()
    options.workspaceGroup = .working
    options.order = .name
    let all = try await directory.searchSessionRows("task", project: project.id, options: options)
    XCTAssertEqual(all.total, 75)
    XCTAssertEqual(all.entries.count, 50)
    XCTAssertEqual(all.entries.first?.projectRef, ref(1, hostA))
    options.session = ref(75, hostA)
    let selected = try await directory.searchSessionRows("task", limit: 1, project: project.id, options: options)
    XCTAssertEqual(selected.entries.map(\.projectRef), [ref(75, hostA)])
    let role = try await directory.searchSessionRows("coordinator", project: project.id, options: options)
    XCTAssertEqual(role.entries.map(\.projectRef), [ref(75, hostA)])
    options.workspaceGroup = .idle
    let wrongGroup = try await directory.searchSessionRows("task", project: project.id, options: options)
    XCTAssertEqual(wrongGroup.total, 0)
  }

  func testAssistantIsExcludedFromAllProjectionsPinsSearchAndCountersAndRebindRestoresLatest() async throws {
    let directory = SessionDirectory()
    let project = AccountProject(sessions: [ref(1, hostA)])
    directory.setProjects([project])
    insert(entry(1, "Cloud session", status: .working), into: directory)
    insert(entry(1, "Other host", status: .working, on: hostB), into: directory)
    directory.excludeAssistant(ref(1, hostA))
    XCTAssertNil(directory.entry(ref(1, hostA)))
    XCTAssertEqual(directory.count, 1)
    XCTAssertEqual(directory.summary(project.id).count, 0)
    XCTAssertEqual(directory.summary(project.id).working, 0)
    XCTAssertEqual(directory.pinned(ChatPins([.fixture(1)])).map(\.projectRef), [ref(1, hostB)])
    XCTAssertEqual(directory.navigationEntries().map(\.projectRef), [ref(1, hostB)])
    insert(entry(1, "Updated assistant", at: 999), into: directory)
    let hidden = try await directory.searchResults("assistant")
    XCTAssertTrue(hidden.isEmpty)
    directory.excludeAssistant(ref(1, hostB))
    XCTAssertEqual(directory.entry(ref(1, hostA))?.session.displayName, "Updated assistant")
    XCTAssertEqual(directory.summary(project.id).count, 1)
    XCTAssertEqual(directory.count, 1)
    directory.excludeAssistant(nil)
    XCTAssertEqual(directory.count, 2)
    let restored = try await directory.searchResults("assistant")
    XCTAssertEqual(restored.map(\.projectRef), [ref(1, hostA)])
  }

  func testAssistantExclusionSurvivesBulkResetAndDeletionDoesNotResurrectIt() async throws {
    let directory = SessionDirectory()
    directory.excludeAssistant(ref(1, hostA))
    let sessions = [ClientSession(hostId: hostA, sessionId: .fixture(1), metadata: SessionMetadata(name: "Cloud session", agent: .pi), status: .working),
                    ClientSession(hostId: hostA, sessionId: .fixture(2), metadata: SessionMetadata(name: "Normal", agent: .pi), status: .ready)]
    directory.reset(hosts: [host(hostA)], sessions: sessions)
    XCTAssertEqual(directory.count, 1)
    XCTAssertEqual(directory.navigationEntries().map(\.projectRef), [ref(2, hostA)])
    let hidden = try await directory.searchResults("Cloud")
    XCTAssertTrue(hidden.isEmpty)
    directory.remove(ref(1, hostA))
    directory.excludeAssistant(nil)
    XCTAssertEqual(directory.count, 1)
    directory.excludeAssistant(ref(2, hostA))
    directory.removeHost(hostA)
    directory.excludeAssistant(nil)
    XCTAssertEqual(directory.count, 0)
  }

  func testMixedMutationsKeepNavigationAndWorkspaceIndexesEquivalentToReference() {
    let directory = SessionDirectory()
    var project = AccountProject(sessions: (1...300).map { ref(UInt32($0), hostA) })
    directory.setProjects([project])
    var live: [UInt32: ChatMenuEntry] = [:]
    for id in UInt32(1)...300 { let row = entry(id, "Task \(id)", at: Int64(id), status: id % 3 == 0 ? .working : .ready); live[id] = row; insert(row, into: directory) }
    for iteration in UInt32(1)...100 {
      let id = iteration * 7 % 300 + 1
      let row = entry(id, "Renamed \(101 - iteration)", at: Int64(iteration + 900), status: iteration % 2 == 0 ? .working : .ready)
      live[id] = row; insert(row, into: directory)
      if iteration % 10 == 0 {
        let recent = live.values.sorted(by: ChatMenu.isMoreRecent)
        XCTAssertEqual(directory.navigationEntries(limit: 300), ChatMenu.workingFirst(recent))
        let working = recent.filter { $0.session.status == .working }.sorted(by: ChatMenu.compareTitles)
        XCTAssertEqual(directory.workspaceEntries(in: project.id, group: .working, limit: 300), working)
      }
    }
    project.sessions = []
    directory.setProject(project)
    XCTAssertEqual(directory.workspaceCount(in: project.id, group: .working), 0)
    XCTAssertEqual(directory.navigationEntries(limit: 300), directory.navigationEntries(limit: 300, standaloneOnly: true))
  }

  func testProjectSchemaDecodesSymbolAndRoleDefaultsAndRoundTripsExactWireIdentity() throws {
    let json = #"{"id":"00000000-0000-0000-0000-000000000001","name":"Axo","icon":"cube","symbol":"👩🏽‍💻","instructions":"Build","pinned":true,"archived":false,"sessions":[],"coordinatorModel":{"agent":"pi","model":{"provider":"anthropic","id":"opus"},"thinkingLevel":"high"},"sessionModel":{"agent":"codex","model":{"provider":"openai","id":"gpt"}}}"#
    let project = try JSONDecoder().decode(AccountProject.self, from: Data(json.utf8))
    XCTAssertEqual(project.symbol, "👩🏽‍💻")
    XCTAssertEqual(project.coordinatorModel?.thinkingLevel, .high)
    XCTAssertEqual(project.sessionModel?.agent, .codex)
    let data = try JSONEncoder().encode(ProjectRequest.update(project, revision: 7))
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let choice = try XCTUnwrap(object["coordinatorModel"] as? [String: Any])
    let model = try XCTUnwrap(choice["model"] as? [String: Any])
    XCTAssertEqual(Set(model.keys), ["provider", "id"], "Do not leak PiModelRef.name into Web's strict model schema")
    XCTAssertEqual(object["symbol"] as? String, "👩🏽‍💻")
    XCTAssertEqual(object["revision"] as? Int, 7)
  }

  func testProjectSchemaOmissionOnCreateAndExplicitNullOnClear() throws {
    let project = AccountProject(name: "Legacy")
    let create = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(ProjectRequest.create(project, revision: 1))) as? [String: Any])
    for key in ["symbol", "coordinatorModel", "sessionModel"] { XCTAssertNil(create[key]) }
    let update = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(ProjectRequest.update(project, revision: 2))) as? [String: Any])
    for key in ["symbol", "coordinatorModel", "sessionModel"] { XCTAssertTrue(update[key] is NSNull, key) }
    let legacy = #"{"id":"00000000-0000-0000-0000-000000000001","name":"Old","icon":"folder","instructions":"","pinned":false,"archived":false,"sessions":[]}"#
    let decoded = try JSONDecoder().decode(AccountProject.self, from: Data(legacy.utf8))
    XCTAssertNil(decoded.symbol)
    XCTAssertNil(decoded.sessionModel)
  }

  func testProjectModelDefaultsAndExtendedMetadataParticipateInSnapshotDeltas() {
    let original = AccountProject(name: "Axo")
    var edited = original
    edited.symbol = "rocket"
    edited.coordinatorModel = .init(agent: .pi, model: .init(provider: "openai", id: "gpt"), thinkingLevel: .high)
    let changes = ProjectSnapshotChanges(ProjectSnapshot(revision: 2, projects: [edited]), previous: [original.id: original], baseRevision: 1)
    XCTAssertEqual(changes.changed, [edited])
    XCTAssertTrue(changes.removed.isEmpty)
    let noModel = AccountProject.ModelDefault(agent: .pi, thinkingLevel: .high)
    XCTAssertNil(noModel.thinkingLevel)
    let claude = AccountProject.ModelDefault(agent: .claudeCode, model: .init(provider: "anthropic", id: "opus"), thinkingLevel: .high)
    XCTAssertNil(claude.model)
    XCTAssertNil(claude.thinkingLevel)
  }

  func testNavigationIconPrefersEmojiThenAgentThenMutedFallback() {
    func session(emoji: String?, agent: CodingAgent?) -> RemoteSession {
      RemoteSession(hostId: hostA, sessionId: .fixture(1), emoji: emoji, agent: agent)
    }
    XCTAssertEqual(SessionNavigationIcon(session(emoji: " 🦀 ", agent: .pi)), .emoji("🦀"))
    XCTAssertEqual(SessionNavigationIcon(session(emoji: "", agent: .codex)), .agent(.codex))
    XCTAssertEqual(SessionNavigationIcon(session(emoji: nil, agent: .claudeCode)), .agent(.claudeCode))
    XCTAssertEqual(SessionNavigationIcon(session(emoji: " \n", agent: nil)), .fallback)
  }

  private final class Changed: @unchecked Sendable { var value = false }
  func testExcludedAssistantMetadataStillInvalidatesDirectSessionLookup() {
    let directory = SessionDirectory()
    insert(entry(1, "Assistant"), into: directory)
    directory.excludeAssistant(ref(1, hostA))
    let changed = Changed()
    withObservationTracking { _ = directory.row(ref(1, hostA)) } onChange: { changed.value = true }
    insert(entry(1, "Updated assistant", at: 500), into: directory)
    XCTAssertTrue(changed.value, "HostsModel.session must observe its hidden assistant's metadata")
    XCTAssertEqual(directory.count, 0)
    XCTAssertTrue(directory.navigationEntries().isEmpty)
  }

  func testExtendedProjectSymbolsAndEmojiAndWorkspaceBounds() {
    XCTAssertEqual(ProjectPresentation.symbols.count, 24)
    for name in ProjectPresentation.symbols { XCTAssertNotNil(ProjectPresentation.systemSymbol(name), name) }
    for emoji in ["🦀", "❤", "❤️", "🇦🇷", "1️⃣", "👩🏽‍💻", "🏳️‍🌈", "👨‍👩‍👧‍👦"] { XCTAssertTrue(ProjectPresentation.isEmoji(emoji), emoji) }
    for invalid in ["", "text", "1", "12", "🦀🦀"] { XCTAssertFalse(ProjectPresentation.isEmoji(invalid), invalid) }
    XCTAssertFalse(ProjectWorkspaceLayout.canSplit(width: 765))
    XCTAssertTrue(ProjectWorkspaceLayout.canSplit(width: 766))
    XCTAssertEqual(ProjectWorkspaceLayout.fraction(0.1), 0.32)
    XCTAssertEqual(ProjectWorkspaceLayout.fraction(0.9), 0.60)
    XCTAssertEqual(ProjectWorkspaceLayout.defaultFraction, 0.43)
  }
}
