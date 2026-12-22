import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor
final class MobileProjectTests: XCTestCase {
  private let method = "axo.client.projects.v4"

  private func directory(_ project: AccountProject, revision: Int) throws -> String {
    func address(_ ref: ProjectSession) -> [String: String] {
      ["hostId": ref.hostId.uuidString.lowercased(), "sessionId": ref.sessionId.rawValue]
    }
    var fields: [String: Any] = [
      "id": project.id.uuidString.lowercased(), "name": project.name, "icon": project.icon.rawValue,
      "instructions": project.instructions, "pinned": project.pinned, "archived": project.archived,
      "sessions": project.sessions.map(address),
    ]
    if let lead = project.coordinator { fields["coordinator"] = address(lead) }
    let data = try JSONSerialization.data(withJSONObject: ["revision": revision, "projects": [fields]])
    return String(decoding: data, as: UTF8.self)
  }

  private func start(_ world: PhoneWorld, with project: AccountProject) async throws -> (PhoneWorkbench, ScriptedChannel) {
    try await world.start(answerProjectLists: false)
    let phone = try XCTUnwrap(world.workbench)
    let channel = try await world.transport.channel()
    let list = try await channel.nextRequest(method)
    XCTAssertEqual(list.params["op"] as? String, "list")
    channel.reply(to: list.id, result: try directory(project, revision: 1))
    try await eventually { phone.projects.revision == 1 }
    return (phone, channel)
  }

  func testSidebarDefersUnknownMembershipExceptPinsAndRecoversAfterProjectFailure() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let world = PhoneWorld([mac])
    try await world.start(answerProjectLists: false)
    let phone = try XCTUnwrap(world.workbench)
    defer { phone.stop() }
    let channel = try await world.transport.channel()
    let listing = try await channel.nextRequest(method)
    let entries = ChatMenu.recent(hosts: phone.hosts.hosts, sessionsOf: phone.sessions(of:))
    XCTAssertEqual(entries.count, 2)
    XCTAssertTrue(phone.projects.sidebar(entries, pins: ChatPins()).isEmpty)
    let pinned = ProjectSession(hostId: mac.id, sessionId: 1)
    XCTAssertEqual(phone.projects.sidebar(entries, pins: ChatPins([1])).map(\.projectRef), [pinned])
    let dismissed = Task { await phone.refreshProjects() }
    let overlap = try await channel.nextRequest(method)
    dismissed.cancel()
    channel.reply(to: overlap.id, error: -32004, message: "Cancelled")
    await dismissed.value
    XCTAssertNil(phone.projects.error)
    channel.reply(to: listing.id, error: -32004, message: "Temporarily unavailable")
    try await eventually { phone.projects.error != nil }
    XCTAssertEqual(phone.projects.sidebar(entries, pins: ChatPins()), entries)
    let recovery = Task { await phone.refreshProjects() }
    let retry = try await channel.nextRequest(method)
    let project = AccountProject(name: "Spock", sessions: [pinned])
    channel.reply(to: retry.id, result: try directory(project, revision: 1))
    await recovery.value
    XCTAssertNil(phone.projects.error)
    XCTAssertEqual(phone.projects.sidebar(entries, pins: ChatPins()).map(\.session.sessionId), [2])
    XCTAssertEqual(phone.projects.sidebar(entries, pins: ChatPins([1])), entries)
  }

  func testMissingCoordinatorDoesNotRedirectAndBulkMovesExcludeHiddenOrProtectedRows() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let world = PhoneWorld([mac])
    let regular = ProjectSession(hostId: mac.id, sessionId: 1)
    let lead = ProjectSession(hostId: mac.id, sessionId: 2)
    let missing = ProjectSession(hostId: mac.id, sessionId: 3)
    var project = AccountProject(name: "Spock", sessions: [regular, missing])
    project.coordinator = missing
    let (phone, _) = try await start(world, with: project)
    defer { phone.stop() }
    phone.select(host: mac.id, session: 1)
    XCTAssertFalse(phone.canOpenCoordinator(project))
    phone.openCoordinator(project)
    XCTAssertEqual(phone.selection?.session, 1)
    project.coordinator = lead
    project.sessions = [regular, lead]
    phone.projects.receive(ProjectSnapshot(revision: 2, projects: [project]))
    XCTAssertTrue(phone.canOpenCoordinator(project))
    let entries = ChatMenu.recent(hosts: phone.hosts.hosts, sessionsOf: phone.sessions(of:))
    let selected: Set<ProjectSession> = [regular, lead, missing]
    XCTAssertEqual(phone.projects.movable(selected, in: entries), [regular])
    XCTAssertTrue(phone.projects.movable(selected, in: entries.filter { $0.projectRef == lead }).isEmpty)
  }

  func testPromotingAcrossHostsPreservesTheFormerCoordinatorWithoutStartingOrPromptingASession() async throws {
    let first = Mac("Studio", online: false, sessions: [1])
    let second = Mac("Laptop", online: true, sessions: [1])
    let old = ProjectSession(hostId: first.id, sessionId: 1)
    let next = ProjectSession(hostId: second.id, sessionId: 1)
    var project = AccountProject(name: "Spock", sessions: [old, next])
    project.coordinator = old
    let world = PhoneWorld([first, second])
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    let original = project
    let promotion = Task { await phone.updateProjects(.promote(next, in: original.id, revision: 1)) }
    let request = try await channel.nextRequest(method)
    XCTAssertEqual(request.params["op"] as? String, "promote")
    XCTAssertEqual(request.params["revision"] as? Int, 1)
    XCTAssertEqual(request.params["id"] as? String, project.id.uuidString.lowercased())
    XCTAssertEqual(request.params["sessions"] as? [[String: String]],
      [["hostId": second.id.uuidString.lowercased(), "sessionId": next.sessionId.rawValue]])
    XCTAssertEqual(phone.projects.project(project.id)?.coordinator, old)
    project.coordinator = next
    channel.reply(to: request.id, result: try directory(project, revision: 2))
    let saved = await promotion.value
    XCTAssertTrue(saved)
    XCTAssertEqual(phone.projects.project(of: old), project)
    phone.openCoordinator(original)
    XCTAssertEqual(phone.selection, .init(host: second.id, session: 1))
    XCTAssertTrue(world.creations.places.isEmpty)
    XCTAssertTrue(world.creations.prompts.isEmpty)
  }

  func testCoordinatorBriefProtectsDraftsAndOnlyAddressesPeersWithinThePromptLimit() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let world = PhoneWorld([mac])
    let refs = (1...101).map { ProjectSession(hostId: mac.id, sessionId: .fixture(UInt32($0))) }
    let lead = refs[0]
    let target = PhoneWorkbench.Selection(host: lead.hostId, session: lead.sessionId)
    let instructions = String(repeating: "界", count: 5_000)
    var project = AccountProject(name: "Spock", instructions: instructions, sessions: refs)
    project.coordinator = lead
    let (phone, _) = try await start(world, with: project)
    defer { phone.stop() }
    phone.select(host: mac.id, session: 2)
    XCTAssertFalse(phone.draftCoordinatorBrief(for: refs[1], in: project.id))
    phone.setDraft("My draft", for: target)
    XCTAssertFalse(phone.draftCoordinatorBrief(for: lead, in: project.id))
    XCTAssertEqual(phone.draft(for: target), "My draft")
    XCTAssertEqual(phone.selection?.session, 2)
    phone.setDraft("", for: target)
    XCTAssertTrue(phone.draftCoordinatorBrief(for: lead, in: project.id))
    XCTAssertEqual(phone.selection, target)
    let brief = phone.draft(for: target)
    XCTAssertTrue(brief.contains("You coordinate the project Spock."))
    XCTAssertTrue(brief.contains("Project ID: \(project.id.uuidString.lowercased())."))
    XCTAssertTrue(brief.contains("agents_create(projectId: \"\(project.id.uuidString.lowercased())\""))
    XCTAssertTrue(brief.contains("supervisor: \"<your host>:<sessionId>\""))
    XCTAssertTrue(brief.contains("agents_supervise"))
    XCTAssertTrue(brief.contains("projects_move(projectId: \"\(project.id.uuidString.lowercased())\""))
    XCTAssertTrue(brief.contains(instructions))
    XCTAssertFalse(brief.contains(lead.sessionId.rawValue))
    XCTAssertTrue(brief.contains(refs[1].sessionId.rawValue))
    XCTAssertLessThanOrEqual(brief.utf8.count, 16_000)
    XCTAssertTrue(refs.contains { brief.hasSuffix($0.sessionId.rawValue) })
    XCTAssertTrue(world.creations.prompts.isEmpty)
    project.instructions += String(repeating: "界", count: 400)
    phone.projects.receive(.init(revision: 2, projects: [project]))
    phone.setDraft("", for: target)
    XCTAssertTrue(phone.coordinatorBriefError(for: lead)?.contains("16,000 bytes") == true)
    XCTAssertFalse(phone.draftCoordinatorBrief(for: lead, in: project.id))
    XCTAssertEqual(phone.draft(for: target), "")
    project.instructions = instructions
    project.coordinator = refs[1]
    phone.projects.receive(.init(revision: 3, projects: [project]))
    XCTAssertNil(phone.coordinatorBriefError(for: lead))
    XCTAssertFalse(phone.draftCoordinatorBrief(for: lead, in: project.id))
    XCTAssertEqual(phone.draft(for: target), "")
  }

  func testCoordinatorStartsOnlyOnSendAndReopensOnTheChosenMachine() async throws {
    let first = Mac("Studio", online: true, sessions: [1])
    let second = Mac("Laptop", online: true)
    let world = PhoneWorld([first, second])
    let member = ProjectSession(hostId: first.id, sessionId: 1)
    let coordinator = ProjectSession(hostId: second.id, sessionId: 99)
    var project = AccountProject(name: "Spock", instructions: "Reuse the replay seed.", sessions: [member])
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }

    phone.select(host: first.id, session: nil)
    let global = try XCTUnwrap(phone.selection)
    phone.setDraft("Unrelated work", for: global)
    phone.beginNewChat(in: project.id)
    let ordinary = try XCTUnwrap(phone.selection)
    phone.setDraft("One check", for: ordinary)
    phone.openCoordinator(project)
    let draft = try XCTUnwrap(phone.selection)
    XCTAssertEqual(draft, .init(host: first.id, session: nil, projectID: project.id, coordinator: true))
    XCTAssertEqual(phone.draft(for: draft), "")
    phone.setDraft("Plan the run", for: draft)
    phone.chooseHost(second.id)
    let moved = try XCTUnwrap(phone.selection)
    XCTAssertEqual(moved, .init(host: second.id, session: nil, projectID: project.id, coordinator: true))
    XCTAssertEqual(phone.draft(for: moved), "Plan the run")
    XCTAssertTrue(world.creations.places.isEmpty)

    let sending = Task { await phone.send() }
    let request = try await channel.nextRequest(method)
    XCTAssertEqual(request.params["op"] as? String, "coordinate")
    XCTAssertEqual(request.params["id"] as? String, project.id.uuidString.lowercased())
    XCTAssertEqual(request.params["revision"] as? Int, 1)
    XCTAssertEqual(request.params["sessions"] as? [[String: String]],
      [["hostId": second.id.uuidString.lowercased(), "sessionId": coordinator.sessionId.rawValue]])
    XCTAssertTrue(world.creations.prompts.isEmpty)
    channel.reply(to: request.id, error: -32010, message: "Waiting for the session listing")
    let retry = try await channel.nextRequest(method)
    XCTAssertEqual(retry.params as NSDictionary, request.params as NSDictionary)
    project.sessions.append(coordinator)
    project.coordinator = coordinator
    channel.reply(to: retry.id, result: try directory(project, revision: 2))
    let outcome = await sending.value
    XCTAssertEqual(outcome, .sent)
    XCTAssertEqual(phone.selectedProject, project)
    let prompt = try XCTUnwrap(world.creations.prompts.first)
    XCTAssertTrue(prompt.hasPrefix("Plan the run\n\nYou coordinate the project Spock."))
    XCTAssertTrue(prompt.contains("Project instructions\nReuse the replay seed."))
    XCTAssertTrue(prompt.hasSuffix("\(first.id.uuidString.lowercased())/\(member.sessionId.rawValue)"))
    XCTAssertEqual(phone.draft(for: ordinary), "One check")
    XCTAssertEqual(phone.draft(for: global), "Unrelated work")
    XCTAssertEqual(phone.draft(for: moved), "")
    phone.select(host: first.id, session: 1)
    phone.openCoordinator(project)
    XCTAssertEqual(phone.selection, .init(host: second.id, session: 99))
    XCTAssertEqual(world.creations.places, [.home])
    XCTAssertEqual(world.creations.prompts.count, 1)
  }

  func testCompetingCoordinatorRefreshesAndKeepsTheDraftWithoutDispatching() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = PhoneWorld([mac])
    let member = ProjectSession(hostId: mac.id, sessionId: 1)
    var project = AccountProject(name: "Spock", sessions: [member])
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    phone.openCoordinator(project)
    let draft = try XCTUnwrap(phone.selection)
    phone.setDraft("Start the run", for: draft)
    let sending = Task { await phone.send() }
    let coordinate = try await channel.nextRequest(method)
    XCTAssertEqual(coordinate.params["op"] as? String, "coordinate")
    channel.reply(to: coordinate.id, error: -32009, message: "Another coordinator was chosen.")
    let list = try await channel.nextRequest(method)
    XCTAssertEqual(list.params["op"] as? String, "list")
    project.coordinator = member
    channel.reply(to: list.id, result: try directory(project, revision: 2))
    let outcome = await sending.value
    XCTAssertEqual(outcome, .failed)
    XCTAssertEqual(phone.draft(for: draft), "Start the run")
    XCTAssertEqual(phone.projects.project(project.id)?.coordinator, member)
    let retry = await phone.send()
    XCTAssertEqual(retry, .failed)
    XCTAssertEqual(world.creations.places.count, 1)
    XCTAssertTrue(world.creations.prompts.isEmpty)
    phone.openCoordinator(project)
    XCTAssertEqual(phone.selection, .init(host: mac.id, session: 1))
  }

  func testArchivingSelectedSubagentReturnsToCoordinatorAcrossHosts() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let laptop = Mac("Laptop", online: true, sessions: [3])
    let member = ProjectSession(hostId: mac.id, sessionId: 1)
    let lead = ProjectSession(hostId: laptop.id, sessionId: 3)
    var project = AccountProject(name: "Axo", sessions: [member, lead])
    project.coordinator = lead
    let world = PhoneWorld([mac, laptop])
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    phone.select(host: mac.id, session: 1)
    let entry = try XCTUnwrap(phone.hosts.directory.row(member)?.entry)
    let archiving = Task { await phone.performSessionAction(entry, archive: true) }
    let close = try await channel.nextRequest("axo.remote.session.close")
    // Refresh must list the same identities with just the archived member removed.
    world.transport.listing = Wire.listing(hosts: [mac.hostJSON, laptop.hostJSON], sessions:
      [Wire.session(host: mac.id, id: 2, name: "Other"), Wire.session(host: laptop.id, id: 3, name: "Lead")])
    channel.reply(to: close.id, result: #"{"closed":true,"sessionId":"\#(member.sessionId.rawValue)"}"#)
    let failure = await archiving.value
    XCTAssertNil(failure)
    XCTAssertEqual(phone.selection, .init(host: laptop.id, session: 3))
    XCTAssertEqual(phone.selectedProject?.id, project.id)
    XCTAssertTrue(world.creations.places.isEmpty)
  }

  func testExternalArchiveBatchUsesNeedsYouThenWorkingAlphabeticallyThenIdleRecent() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2, 3, 4, 5, 6, 7])
    let refs = (1...7).map { ProjectSession(hostId: mac.id, sessionId: .fixture(UInt32($0))) }
    var project = AccountProject(name: "Axo", sessions: refs)
    project.coordinator = refs[6] // Missing/archived coordinator must not win.
    let world = PhoneWorld([mac])
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    channel.notify("axo.client.sessions", Wire.sessionsNotice(host: mac.id, [
      Wire.session(host: mac.id, id: 2, name: "Needs you", status: "needsAttention"),
      Wire.session(host: mac.id, id: 3, name: "Zulu", status: "working"),
      Wire.session(host: mac.id, id: 4, name: "Alpha", status: "working"),
      Wire.session(host: mac.id, id: 5, name: "Old idle", lastMessageAt: 10),
      Wire.session(host: mac.id, id: 6, name: "Recent idle", lastMessageAt: 20),
      Wire.session(host: mac.id, id: 7, name: "Archived lead", archived: true),
    ]))
    try await eventually { phone.hosts.directory.row(refs[6]) == nil }
    phone.select(host: mac.id, session: 1)
    func archive(_ ids: [Int], expect target: SessionID) async throws {
      channel.notify("axo.client.sessions", Wire.sessionsNotice(host: mac.id, ids.map {
        Wire.session(host: mac.id, id: .fixture(UInt32($0)), name: "Archived", archived: true)
      }))
      try await eventually { phone.selection?.session == target }
      XCTAssertEqual(phone.selectedProject?.id, project.id)
    }
    try await archive([1], expect: 2)
    try await archive([2], expect: 4)
    try await archive([4], expect: 3)
    try await archive([3], expect: 6)
    try await archive([6], expect: 5)
    channel.notify("axo.client.sessions", Wire.sessionsNotice(host: mac.id,
      [Wire.session(host: mac.id, id: 5, name: "Archived", archived: true)]))
    try await eventually { phone.selection?.session == nil }
    XCTAssertEqual(phone.selection?.projectID, project.id)
  }

  func testNonSelectedArchiveNeverNavigatesAndFullListingRemovalKeepsProjectDraft() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let refs = [1, 2].map { ProjectSession(hostId: mac.id, sessionId: .fixture(UInt32($0))) }
    let project = AccountProject(name: "Axo", sessions: refs)
    let world = PhoneWorld([mac])
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    phone.select(host: mac.id, session: 1)
    phone.setDraft("Keep my work", for: try XCTUnwrap(phone.selection))
    channel.notify("axo.client.sessions", Wire.sessionsNotice(host: mac.id,
      [Wire.session(host: mac.id, id: 2, name: "Archived", archived: true)]))
    try await eventually { phone.hosts.directory.row(refs[1]) == nil }
    XCTAssertEqual(phone.selection?.session, 1)
    XCTAssertEqual(phone.draft(for: try XCTUnwrap(phone.selection)), "Keep my work")
    world.transport.listing = Wire.listing(hosts: [mac.hostJSON], sessions: [])
    await phone.refresh()
    XCTAssertEqual(phone.selection?.projectID, project.id)
    XCTAssertNil(phone.selection?.session)
    XCTAssertEqual(phone.draft(for: .init(host: mac.id, session: 1)), "Keep my work")
  }

  func testArchivedProjectAndStandaloneArchivesStillOpenOrdinaryDrafts() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let ref = ProjectSession(hostId: mac.id, sessionId: 1)
    var project = AccountProject(name: "Archived project", sessions: [ref])
    project.archived = true
    let world = PhoneWorld([mac])
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    for id: SessionID in [1, 2] {
      phone.select(host: mac.id, session: id)
      channel.notify("axo.client.sessions", Wire.sessionsNotice(host: mac.id,
        [Wire.session(host: mac.id, id: id, name: "Archived", archived: true)]))
      try await eventually { phone.selection?.session == nil }
      XCTAssertNil(phone.selection?.projectID)
    }
  }

  func testMembershipUsesTheHostAndUpdatesPinsAndSidebarWhenUnfiled() async throws {
    let first = Mac("Studio", online: true, sessions: [1])
    let second = Mac("Laptop", online: true, sessions: [1, 2])
    let world = PhoneWorld([first, second])
    let member = ProjectSession(hostId: first.id, sessionId: 1)
    let other = ProjectSession(hostId: second.id, sessionId: 1)
    let lead = ProjectSession(hostId: second.id, sessionId: 2)
    var project = AccountProject(name: "Spock", sessions: [member, lead])
    project.coordinator = lead
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    let rows = ChatMenu.recent(hosts: phone.hosts.hosts, sessionsOf: phone.sessions(of:))
    let coordinator = try XCTUnwrap(rows.first { $0.projectRef == lead })
    let blocked = await phone.performSessionAction(coordinator, archive: true)
    XCTAssertTrue(blocked?.contains("coordinator") == true)
    XCTAssertEqual(phone.projects.sidebar(rows, pins: ChatPins()).map(\.projectRef), [other])
    XCTAssertEqual(Set(phone.projects.sidebar(rows, pins: ChatPins([2])).map(\.projectRef)), [other, lead])
    phone.select(host: first.id, session: 1)
    XCTAssertEqual(phone.selectedProject, project)

    let removing = Task { await phone.updateProjects(.move([member], to: nil, revision: 1)) }
    let move = try await channel.nextRequest(method)
    XCTAssertEqual(move.params["op"] as? String, "move")
    XCTAssertTrue(move.params["id"] is NSNull)
    project.sessions = [lead]
    channel.reply(to: move.id, result: try directory(project, revision: 2))
    let removed = await removing.value
    XCTAssertTrue(removed)
    XCTAssertNil(phone.selectedProject)
    XCTAssertEqual(Set(phone.projects.sidebar(rows, pins: ChatPins()).map(\.projectRef)), [member, other])
  }

  func testProjectDraftRetainsThePreparedChatOnConflictAndUsesOnlyConfirmedInstructions() async throws {
    let mac = Mac("Studio", online: true)
    let world = PhoneWorld([mac])
    var project = AccountProject(name: "Axo", instructions: "Old instructions")
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    phone.beginNewChat(in: project.id)
    let draft = try XCTUnwrap(phone.selection)
    phone.setDraft("Review sessions", for: draft)
    let sending = Task { await phone.send() }
    let move = try await channel.nextRequest(method)
    XCTAssertEqual(move.params["op"] as? String, "move")
    XCTAssertEqual(move.params["id"] as? String, project.id.uuidString.lowercased())
    channel.reply(to: move.id, error: -32009, message: "Project updated elsewhere.")
    let list = try await channel.nextRequest(method)
    project.instructions = "Preserve pin shortcuts."
    channel.reply(to: list.id, result: try directory(project, revision: 2))
    let outcome = await sending.value
    XCTAssertEqual(outcome, .failed)
    XCTAssertTrue(world.creations.prompts.isEmpty)
    XCTAssertEqual(phone.draft(for: draft), "Review sessions")
    let retry = Task { await phone.send() }
    let next = try await channel.nextRequest(method)
    XCTAssertEqual(next.params["revision"] as? Int, 2)
    XCTAssertEqual(next.params["sessions"] as? [[String: String]], move.params["sessions"] as? [[String: String]])
    project.sessions = [ProjectSession(hostId: mac.id, sessionId: 99)]
    channel.reply(to: next.id, result: try directory(project, revision: 3))
    let resent = await retry.value
    XCTAssertEqual(resent, .sent)
    XCTAssertEqual(world.creations.places, [.home])
    XCTAssertEqual(world.creations.prompts, ["Request\nReview sessions\n\nProject instructions (Axo)\nPreserve pin shortcuts."])
    XCTAssertEqual(phone.selectedProject, project)
  }

  func testForkToAnotherMachineFilesTheCopyWithoutMovingTheCoordinator() async throws {
    let source = Mac("Studio", online: true, sessions: [1])
    let target = Mac("Laptop", online: true)
    let world = PhoneWorld([source, target])
    let parent = ProjectSession(hostId: source.id, sessionId: 1)
    let child = ProjectSession(hostId: target.id, sessionId: 7)
    var project = AccountProject(name: "Spock", sessions: [parent])
    project.coordinator = parent
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    phone.openCoordinator(project)
    let boundary = ClientSession(hostId: source.id, sessionId: 1, metadata: .init(agent: .pi), epoch: 2, head: 55)
    phone.hosts.update(sessions: [boundary], of: source.id)
    let snapshot = try phone.forkSnapshot()
    let destination = try XCTUnwrap(phone.hosts.hosts.first { $0.hostId == target.id }).reference
    let forking = Task { try await phone.forkSession(from: snapshot, to: destination, requestID: UUID(), folder: nil) }
    let fork = try await channel.nextRequest("axo.remote.session.fork")
    channel.reply(to: fork.id, result: #"{"session":\#(sessionJSON(host: target.id, id: 7, name: "Fork", shells: []))}"#)
    let move = try await channel.nextRequest(method)
    XCTAssertEqual(move.params["op"] as? String, "move")
    XCTAssertEqual(move.params["sessions"] as? [[String: String]],
      [["hostId": target.id.uuidString.lowercased(), "sessionId": child.sessionId.rawValue]])
    project.sessions.append(child)
    channel.reply(to: move.id, result: try directory(project, revision: 2))
    try await forking.value
    XCTAssertEqual(phone.selection, .init(host: target.id, session: 7))
    XCTAssertEqual(phone.selectedProject, project)
    XCTAssertEqual(phone.projects.project(of: parent)?.coordinator, parent)
    XCTAssertTrue(world.creations.prompts.isEmpty)
  }

  func testEditFollowsTheReplacementCoordinatorViaAccountNotices() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let host = mac.id.uuidString.lowercased()
    let world = PhoneWorld([mac])
    let old = ProjectSession(hostId: mac.id, sessionId: 1)
    let next = ProjectSession(hostId: mac.id, sessionId: 2)
    var project = AccountProject(name: "Spock", sessions: [old])
    project.coordinator = old
    let last = said(2, "Ready", role: "assistant")
    let first = said(1, "Run")
    world.transport.responder = { request in
      if request.method == "axo.client.session.open" { return .result(Wire.opened([first, last])) }
      if request.method == "axo.client.branches", request.params["op"] as? String == "list" {
        return .result(#"{"revision":0,"entries":[]}"#)
      }
      return nil
    }
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    phone.openCoordinator(project)
    await phone.refreshBranches()
    try await eventually { phone.branchSource != nil }
    let source = try XCTUnwrap(phone.branchSource)
    let at = BranchPoint(cursor: 1, hash: first.hash)
    let edit = Task { try await phone.changeBranch(source, requestID: UUID(), change: .edit(at, text: "Run again", skill: nil)) }
    let request = try await channel.nextRequest("axo.client.branches")
    XCTAssertEqual(request.params["op"] as? String, "edit")
    channel.reply(to: request.id, result: #"""
      {"revision":1,"entries":[
        {"hostId":"\#(host)","sessionId":"\#(old.sessionId)","branchId":"\#(old.sessionId)","name":"Original","createdAt":2,
         "version":"edit","keep":0,"saved":{"epoch":1,"cursor":2,"hash":"\#(last.hash)"}},
        {"hostId":"\#(host)","sessionId":"\#(next.sessionId)","branchId":"\#(old.sessionId)","name":"Edited","createdAt":3}
      ],"opened":{"hostId":"\#(host)","sessionId":"\#(next.sessionId)"}}
      """#)
    try await edit.value
    XCTAssertEqual(phone.selection, .init(host: mac.id, session: 2))
    channel.notify("axo.client.projects.changed", #"{"revision":2}"#)
    let list = try await channel.nextRequest(method)
    XCTAssertEqual(list.params["op"] as? String, "list")
    let original = project
    project.coordinator = next
    project.sessions = [next]
    channel.reply(to: list.id, result: try directory(project, revision: 2))
    try await eventually { phone.projects.revision == 2 }
    XCTAssertNil(phone.projects.project(of: old))
    XCTAssertEqual(phone.selectedProject, project)
    phone.beginNewChat()
    phone.openCoordinator(original)
    XCTAssertEqual(phone.selection, .init(host: mac.id, session: 2))
    XCTAssertEqual(channel.requestsSent(for: method), 2)
  }
}

extension MobileProjectTests {
  func testProjectUsageReadsOnlyWhenRequestedAcrossHostsAndReplacesPartialTotals() async throws {
    let first = Mac("Studio", online: true, sessions: [1])
    let second = Mac("Laptop", online: false, sessions: [1])
    let world = PhoneWorld([first, second])
    let a = ProjectSession(hostId: first.id, sessionId: 1)
    let b = ProjectSession(hostId: second.id, sessionId: 1)
    var project = AccountProject(name: "Checks", sessions: [a, b])
    project.coordinator = a
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    let original = phone.selection
    let model = MobileProjectUsage()
    XCTAssertTrue(model.rows.isEmpty)
    let lookup = Task { await model.refresh(projectID: project.id, on: phone) }
    let method = "axo.client.projects.usage"
    let request = try await channel.nextRequest(method)
    XCTAssertTrue(model.loading)
    XCTAssertEqual(request.params["id"] as? String, project.id.uuidString.lowercased())
    XCTAssertEqual(request.params["revision"] as? Int, 1)
    let addresses = try XCTUnwrap(request.params["sessions"] as? [[String: String]])
    XCTAssertEqual(addresses.map { $0["hostId"] }, [first.id, second.id].map { $0.uuidString.lowercased() })
    let partial = usageRow(a, through: 3, head: 7, messages: 2)
    let missing = usageRow(b, unavailable: true)
    channel.reply(to: request.id, result: #"{"revision":1,"rows":[\#(missing),\#(partial)]}"#)
    let next = try await channel.nextRequest(method)
    XCTAssertEqual(next.params["sessions"] as? [[String: String]], [addresses[0]])
    let complete = usageRow(a, through: 7, head: 7, messages: 4)
    channel.reply(to: next.id, result: #"{"revision":1,"rows":[\#(complete)]}"#)
    await lookup.value
    XCTAssertFalse(model.loading)
    XCTAssertNotNil(model.updatedAt)
    XCTAssertNil(model.error)
    XCTAssertEqual(model.rows.count, 2)
    XCTAssertNil(model.rows[b]?.usage)
    let totals = UsageSummary(rows: model.rows.values, expected: 2)
    XCTAssertEqual(totals.available, 1)
    XCTAssertEqual(totals.messages, 4)
    XCTAssertEqual(totals.totalTokens, 100)
    XCTAssertEqual(totals.inherited, 2)
    XCTAssertEqual(totals.costUSD, 0.01)
    XCTAssertEqual(totals.cost, .partial)
    XCTAssertEqual(totals.tokens, .partial)
    XCTAssertEqual(phone.selection, original)
  }

  private func usageRow(_ ref: ProjectSession, through: Int = 5, head: Int = 5, messages: Int = 4,
    unavailable: Bool = false, priced: Int = 2, cost: Double? = nil, metered: Int = 2, tokens: Int = 100
  ) -> String {
    let usage = unavailable ? "null" : #"""
    {"head":\#(head),"through":\#(through),"messages":\#(messages),"toolCalls":3,"assistantMessages":2,
     "meteredMessages":\#(metered),"pricedMessages":\#(priced),"input":60,"output":20,"cacheRead":15,"cacheWrite":5,
     "totalTokens":\#(tokens),"costUSD":\#(cost ?? (priced == 0 ? 0.0 : 0.01))}
    """#
    return #"{"hostId":"\#(ref.hostId.uuidString)","sessionId":"\#(ref.sessionId)","inherited":2,"usage":\#(usage)}"#
  }

  private func page(_ rows: [String], revision: Int = 3) throws -> ProjectUsageResult {
    let json = #"{"revision":\#(revision),"rows":[\#(rows.joined(separator: ","))]}"#
    return try JSONDecoder().decode(ProjectUsageResult.self, from: Data(json.utf8))
  }

  func testUsageScanStopsWhenSuspendedAndCanResumeAtTheSameRevision() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let ref = ProjectSession(hostId: mac.id, sessionId: 1)
    let project = AccountProject(name: "Usage", sessions: [ref])
    let world = PhoneWorld([mac])
    let (phone, channel) = try await start(world, with: project)
    defer { phone.stop() }
    let model = MobileProjectUsage()
    let usage = "axo.client.projects.usage"
    let first = Task { await model.refresh(projectID: project.id, on: phone) }
    let initial = try await channel.nextRequest(usage)
    channel.reply(to: initial.id, result: #"{"revision":1,"rows":[\#(usageRow(ref, through: 3))]}"#)
    try await eventually { model.rows[ref] != nil }
    phone.suspend()
    await first.value
    XCTAssertNil(model.error)
    XCTAssertFalse(model.loading)
    let idle = Task { await model.refresh(projectID: project.id, on: phone) }
    try await Task.sleep(for: .milliseconds(80))
    XCTAssertEqual(world.transport.connects, 1)
    idle.cancel()
    await idle.value

    await phone.resume()
    let next = try await world.transport.channel(number: 2)
    let list = try await next.nextRequest(method)
    next.reply(to: list.id, result: try directory(project, revision: 1))
    let refresh = Task { await model.refresh(projectID: project.id, on: phone) }
    let request = try await next.nextRequest(usage)
    next.reply(to: request.id, result: #"{"revision":1,"rows":[\#(usageRow(ref))]}"#)
    await refresh.value
    XCTAssertEqual(model.rows(at: 1)[ref]?.usage?.complete, true)
    XCTAssertEqual(world.transport.connects, 2)
  }

  func testProjectUsageRefreshUsesLiveMembersAndDropsResultsFromAnOlderRevision() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let old = ProjectSession(hostId: mac.id, sessionId: 1)
    let new = ProjectSession(hostId: mac.id, sessionId: 2)
    let original = AccountProject(name: "Checks", sessions: [old])
    let world = PhoneWorld([mac])
    let (phone, channel) = try await start(world, with: original)
    defer { phone.stop() }
    let model = MobileProjectUsage()
    let method = "axo.client.projects.usage"
    let first = Task { await model.refresh(projectID: original.id, on: phone) }
    let initial = try await channel.nextRequest(method)
    channel.reply(to: initial.id, result: #"{"revision":1,"rows":[\#(usageRow(old, through: 3))]}"#)
    let retry = try await channel.nextRequest(method)
    XCTAssertNotNil(model.rows(at: 1)[old])

    var moved = original
    moved.sessions = [new]
    phone.projects.receive(ProjectSnapshot(revision: 2, projects: [moved]))
    XCTAssertTrue(model.rows(at: phone.projects.revision).isEmpty, "Drop removed members before the next render")
    channel.reply(to: retry.id, result: #"{"revision":1,"rows":[\#(usageRow(old))]}"#)
    await first.value
    XCTAssertTrue(model.rows.isEmpty)

    let refresh = Task { await model.refresh(projectID: original.id, on: phone) }
    let updated = try await channel.nextRequest(method)
    XCTAssertEqual(updated.params["revision"] as? Int, 2)
    XCTAssertEqual(updated.params["sessions"] as? [[String: String]],
      [["hostId": mac.id.uuidString.lowercased(), "sessionId": new.sessionId.rawValue]])
    channel.reply(to: updated.id, result: #"{"revision":2,"rows":[\#(usageRow(new))]}"#)
    await refresh.value
    XCTAssertEqual(Array(model.rows(at: 2).keys), [new])
    let stale = Task { @MainActor in await model.refresh(projectID: original.id, on: phone) }
    stale.cancel()
    await stale.value
    XCTAssertEqual(Array(model.rows(at: 2).keys), [new], "An already cancelled refresh keeps the new rows")

    phone.projects.receive(ProjectSnapshot(revision: 3, projects: []))
    await model.refresh(projectID: original.id, on: phone)
    XCTAssertTrue(model.rows.isEmpty)
    XCTAssertFalse(model.loading)
    XCTAssertNotNil(model.error)
  }

  func testProjectUsageBatchesAllSessionsBeforeRetryingAndStopsOnStall() async throws {
    let refs = (0..<17).map { _ in ProjectSession(hostId: UUID(), sessionId: .random()) }
    let project = AccountProject(sessions: refs)
    let model = MobileProjectUsage()
    var batches = [[ProjectSession]]()
    await model.load(project: project, revision: 3) { request in
      batches.append(request.sessions)
      return try page(request.sessions.map { usageRow($0, through: $0 == refs.first ? 3 : 5) })
    }
    XCTAssertEqual(batches.map(\.count), [8, 8, 1, 1])
    XCTAssertEqual(batches.last, [refs[0]])
    XCTAssertNil(model.error)
    let summary = UsageSummary(rows: model.rows.values, expected: 17)
    XCTAssertEqual(summary.unfinished, 1)
    XCTAssertEqual(summary.totalTokens, 1700)
    XCTAssertEqual(summary.cacheRead, 255)
    XCTAssertEqual(summary.cacheWrite, 85)
    XCTAssertEqual(summary.tokens, .partial)
  }

  func testProjectUsageRejectsStaleResultsAndDistinguishesFreeFromUnknown() async throws {
    let ref = ProjectSession(hostId: UUID(), sessionId: .random())
    let project = AccountProject(sessions: [ref])
    let model = MobileProjectUsage()
    await model.load(project: project, revision: 3) { _ in try page([usageRow(ref)], revision: 4) }
    XCTAssertNotNil(model.error)
    XCTAssertTrue(model.rows.isEmpty)
    await model.load(project: project, revision: 3) { _ in try page([usageRow(ref, priced: 0)]) }
    let summary = UsageSummary(rows: model.rows.values, expected: 1)
    XCTAssertEqual(summary.cost, .unknown)
    XCTAssertEqual(summary.tokens, .complete)
    XCTAssertEqual(summary.input, 60)
    XCTAssertEqual(summary.output, 20)
    XCTAssertEqual(summary.messages, 4)
    XCTAssertEqual(summary.toolCalls, 3)
    XCTAssertNil(model.error)
    XCTAssertEqual(UsageSummary(rows: [], expected: 1).tokens, .unknown)
    XCTAssertNil(ProjectUsageRequest(id: project.id, revision: 1, sessions: []))
    XCTAssertNil(ProjectUsageRequest(id: project.id, revision: 1, sessions: [ref, ref]))
    let free = try page([usageRow(ref, cost: 0)])
    let reported = UsageSummary(rows: free.rows, expected: 1)
    XCTAssertEqual(reported.cost, .complete)
    XCTAssertEqual(reported.costUSD, 0)
    let part = try page([usageRow(ref, priced: 1)])
    XCTAssertEqual(UsageSummary(rows: part.rows, expected: 1).cost, .partial)
  }

  func testProjectUsageKeepsCumulativeTotalsIndependentOfReplyCoverageAndTokenCategories() throws {
    let ref = ProjectSession(hostId: UUID(), sessionId: .random())
    let values = try page([usageRow(ref, priced: 0, cost: 0.125, metered: 0, tokens: 80)])
    let summary = UsageSummary(rows: values.rows, expected: 1)
    XCTAssertEqual(summary.cost, .complete)
    XCTAssertEqual(summary.tokens, .complete)
    XCTAssertEqual(summary.costUSD, 0.125)
    XCTAssertEqual(summary.totalTokens, 80)
    XCTAssertEqual(summary.input + summary.output + summary.cacheRead + summary.cacheWrite, 100)
    XCTAssertEqual(summary.meteredMessages, 0)
    XCTAssertEqual(summary.pricedMessages, 0)
    let absent = try page([usageRow(ref, priced: 0, metered: 0, tokens: 0)])
    let missing = UsageSummary(rows: absent.rows, expected: 1)
    XCTAssertEqual(missing.cost, .unknown)
    XCTAssertEqual(missing.tokens, .unknown)
  }

  func testProjectUsageLimitsLongScansAndKeepsTheLatestRefresh() async throws {
    let ref = ProjectSession(hostId: UUID(), sessionId: .random())
    let project = AccountProject(sessions: [ref])
    let model = MobileProjectUsage()
    var pages = 0
    await model.load(project: project, revision: 3) { _ in
      pages += 1
      return try page([usageRow(ref, through: pages, head: 40)])
    }
    XCTAssertEqual(pages, 32)
    XCTAssertEqual(model.rows[ref]?.usage?.through, 32)
    XCTAssertEqual(model.rows[ref]?.usage?.complete, false)
    await model.load(project: project, revision: 3) { _ in
      await model.load(project: project, revision: 4) { _ in
        try page([usageRow(ref, messages: 12)], revision: 4)
      }
      return try page([usageRow(ref, messages: 8)])
    }
    XCTAssertEqual(model.rows[ref]?.usage?.messages, 12)
    XCTAssertFalse(model.loading)
    XCTAssertNil(model.error)
  }
}
