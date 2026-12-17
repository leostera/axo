import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor
final class MobileProjectTests: XCTestCase {
  private let method = "axo.client.projects.v2"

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
