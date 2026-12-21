import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor
final class NewSessionShelfTests: XCTestCase {
  private final class ShelfDictation: DictationEngine {
    let audioLevel = 0.5
    func requestPermission() async -> Bool { true }
    func prepare(progress: @escaping @MainActor (VoiceSetupProgress) -> Void) async throws {}
    func start(heard: @escaping @MainActor (HeardText) -> Void, interrupted: @escaping @MainActor () -> Void) async throws {}
    func finish() async throws -> String { "Keep my words" }
    func cancel() async {}
  }

  private let model = PiModel(provider: "anthropic:personal", id: "reasoner", name: "Reasoner", thinkingLevels: [.off, .high])

  private func world(_ macs: [Mac], projects: [AccountProject] = []) async throws -> PhoneWorld {
    let world = PhoneWorld(macs)
    try await world.start()
    world.workbench.projects.receive(ProjectSnapshot(revision: 1, projects: projects))
    return world
  }

  func testRealProjectRoleDefaultsAreAdaptedAtWorkbenchConstruction() async throws {
    let mac = Mac("Studio", online: true)
    let project = AccountProject(name: "Work", coordinatorModel: .init(agent: .codex,
      model: .init(provider: "openai:work", id: "coordinator"), thinkingLevel: .high),
      sessionModel: .init(agent: .pi, model: .init(provider: model.provider, id: model.id), thinkingLevel: .off))
    let world = try await world([mac], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    phone.beginNewChat(in: project.id)
    let session = try XCTUnwrap(phone.selection)
    phone.applyDraftProjectAgent()
    XCTAssertEqual(phone.newChatAgent, .pi)
    XCTAssertEqual(phone.modelChoice(for: session)?.model.provider, model.provider)
    XCTAssertEqual(phone.modelChoice(for: session)?.model.id, model.id)
    XCTAssertEqual(phone.modelChoice(for: session)?.thinkingLevel, .off)

    phone.select(host: mac.id, session: nil, projectID: project.id, coordinator: true)
    phone.applyDraftProjectAgent()
    let coordinator = try XCTUnwrap(phone.selection)
    XCTAssertEqual(phone.newChatAgent, .codex)
    XCTAssertEqual(phone.modelChoice(for: coordinator)?.model.provider, "openai:work")
    XCTAssertEqual(phone.modelChoice(for: coordinator)?.model.id, "coordinator")
    XCTAssertEqual(phone.modelChoice(for: coordinator)?.thinkingLevel, .high)
    phone.select(host: mac.id, session: nil, projectID: project.id, assistant: true)
    XCTAssertNil(phone.draftProjectModel(for: try XCTUnwrap(phone.selection)))
    XCTAssertTrue(world.creations.places.isEmpty)
  }

  func testRealProjectDefaultsTrackUpdatesAndExplicitHostDefaultWins() async throws {
    var project = AccountProject(name: "Work", sessionModel: .init(agent: .pi,
      model: .init(provider: model.provider, id: model.id), thinkingLevel: .high))
    let world = try await world([Mac("Studio", online: true)], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    phone.beginNewChat(in: project.id)
    let destination = try XCTUnwrap(phone.selection)
    XCTAssertEqual(phone.modelChoice(for: destination)?.thinkingLevel, .high)
    project.sessionModel?.thinkingLevel = .off
    phone.projects.receive(ProjectSnapshot(revision: 2, projects: [project]))
    XCTAssertEqual(phone.modelChoice(for: destination)?.thinkingLevel, .off)
    phone.chooseModel(nil, for: destination)
    XCTAssertNil(phone.draftProjectModel(for: destination))
    XCTAssertNil(phone.modelChoice(for: destination))
  }

  func testRealProjectHarnessOnlyDefaultDoesNotInventAModel() async throws {
    let project = AccountProject(name: "Work", sessionModel: .init(agent: .claudeCode))
    let world = try await world([Mac("Studio", online: true)], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    phone.beginNewChat(in: project.id)
    phone.applyDraftProjectAgent()
    XCTAssertEqual(phone.newChatAgent, .claudeCode)
    XCTAssertNil(phone.modelChoice(for: try XCTUnwrap(phone.selection)))
  }

  func testShelfOnlyAppearsForUncreatedNonAssistantSessions() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = try await world([mac])
    let phone = world.workbench!
    defer { phone.stop() }
    phone.beginNewChat()
    XCTAssertTrue(phone.showsNewSessionShelf)
    phone.select(host: mac.id, session: 1)
    XCTAssertFalse(phone.showsNewSessionShelf)
    phone.select(host: mac.id, session: nil, assistant: true)
    XCTAssertFalse(phone.showsNewSessionShelf)
    phone.close()
    XCTAssertFalse(phone.showsNewSessionShelf)
  }

  func testProjectWorkspacePreselectionAndChangingFilingKeepTextAndSkillsWithoutCreating() async throws {
    let mac = Mac("Studio", online: true)
    let first = AccountProject(name: "First")
    let second = AccountProject(name: "Second")
    let world = try await world([mac], projects: [first, second])
    let phone = world.workbench!
    defer { phone.stop() }
    phone.beginNewChat(in: first.id)
    XCTAssertEqual(phone.selectedProject?.id, first.id)
    let source = try XCTUnwrap(phone.selection)
    phone.setDraft("Use $mcpfs to inspect", for: source)
    phone.composer.choose("mcpfs", for: source, text: phone.draft(for: source))
    XCTAssertTrue(phone.chooseDraftProject(second.id))
    let destination = try XCTUnwrap(phone.selection)
    XCTAssertEqual(phone.selectedProject?.id, second.id)
    XCTAssertEqual(phone.draft(for: destination), "Use $mcpfs to inspect")
    XCTAssertEqual(phone.composer.skill(for: destination), "mcpfs")
    XCTAssertEqual(phone.draft(for: source), "")
    XCTAssertNil(phone.composer.skill(for: source))
    XCTAssertTrue(phone.chooseDraftProject(nil))
    XCTAssertNil(phone.selectedProject)
    XCTAssertEqual(phone.draft(for: try XCTUnwrap(phone.selection)), "Use $mcpfs to inspect")
    XCTAssertTrue(world.creations.places.isEmpty)
    XCTAssertTrue(world.creations.prompts.isEmpty)
  }

  func testFilingChangesMoveAttachmentsByIdentityWithoutRestartingUpload() async throws {
    let project = AccountProject(name: "Photos")
    let world = try await world([Mac("Studio", online: true)], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    let source = try XCTUnwrap(phone.selection)
    // A failed staged file needs no network operation, but has the same draft migration semantics.
    phone.attach([(source: .failed(size: 5, reason: "Read failed"), name: "photo.png", mimeType: "image/png", thumbnail: nil)])
    let file = try XCTUnwrap(phone.attachments(for: source).first)
    XCTAssertTrue(phone.chooseDraftProject(project.id))
    let destination = try XCTUnwrap(phone.selection)
    XCTAssertEqual(phone.attachments(for: destination), [file])
    XCTAssertTrue(phone.attachments(for: source).isEmpty)
    XCTAssertTrue(phone.chooseDraftProject(nil))
    XCTAssertEqual(phone.attachments(for: try XCTUnwrap(phone.selection)), [file])
  }

  func testChangingProjectRetargetsRecordingWithoutLosingTranscript() async throws {
    let project = AccountProject(name: "Voice")
    let world = try await world([Mac("Studio", online: true)], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    let voice = VoicePrompt(engine: ShelfDictation())
    let source = try XCTUnwrap(phone.selection)
    voice.start(in: source)
    try await eventually { voice.isListening }
    XCTAssertTrue(phone.chooseDraftProject(project.id, voice: voice))
    let destination = try XCTUnwrap(phone.selection)
    XCTAssertTrue(voice.isTargeting(destination))
    XCTAssertFalse(voice.isTargeting(source))
    voice.finish(.draft)
    try await eventually { voice.transcript != nil }
    XCTAssertEqual(voice.transcript?.destination, destination)
    XCTAssertTrue(world.creations.prompts.isEmpty)
  }

  func testExistingDestinationDraftIsNeverOverwritten() async throws {
    let project = AccountProject(name: "Busy")
    let mac = Mac("Studio", online: true)
    let world = try await world([mac], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = PhoneWorkbench.Selection(host: mac.id, session: nil, projectID: project.id)
    phone.setDraft("Saved project work", for: destination)
    let source = try XCTUnwrap(phone.selection)
    phone.setDraft("Current work", for: source)
    XCTAssertFalse(phone.chooseDraftProject(project.id))
    XCTAssertEqual(phone.selection, source)
    XCTAssertEqual(phone.draft(for: source), "Current work")
    XCTAssertEqual(phone.draft(for: destination), "Saved project work")
  }

  func testUnknownArchivedAssistantAndExistingSessionCannotBeRefiledThroughShelf() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let archived = AccountProject(name: "Old", archived: true)
    let active = AccountProject(name: "New")
    let world = try await world([mac], projects: [archived, active])
    let phone = world.workbench!
    defer { phone.stop() }
    XCTAssertFalse(phone.chooseDraftProject(UUID()))
    XCTAssertFalse(phone.chooseDraftProject(archived.id))
    phone.select(host: mac.id, session: 1)
    XCTAssertFalse(phone.chooseDraftProject(active.id))
    phone.select(host: mac.id, session: nil, assistant: true)
    XCTAssertFalse(phone.chooseDraftProject(active.id))
  }

  func testProjectSearchExcludesArchivedAndPromotesPinnedAndActiveBeforeNameOrder() {
    let ordinary = AccountProject(name: "Alpha", pinned: false)
    let pinned = AccountProject(name: "Beta")
    let active = AccountProject(name: "Gamma", pinned: false)
    let archived = AccountProject(name: "Archived", archived: true)
    let all = [active, ordinary, archived, pinned]
    XCTAssertEqual(MobileComposer.projectChoices(all, query: "", activeID: active.id).map(\.id), [pinned.id, active.id, ordinary.id])
    XCTAssertEqual(MobileComposer.projectChoices(all, query: "ALP", activeID: active.id), [ordinary])
    XCTAssertTrue(MobileComposer.projectChoices(all, query: "missing", activeID: nil).isEmpty)
  }

  func testComputerChoicesPutCloudFirstThenOnlineThenMutedOffline() {
    func host(_ name: String, online: Bool, cloud: Bool = false) -> RemoteHost {
      RemoteHost(hostId: UUID(), hostGeneration: UUID(), label: name, hostKind: cloud ? "cloud" : "macos",
        status: online ? .online : .offline, stale: false, sessions: [])
    }
    let cloud = host("Axo Cloud", online: true, cloud: true)
    let onlineA = host("Alpha", online: true)
    let onlineB = host("Beta", online: true)
    let offline = host("Aardvark", online: false)
    XCTAssertEqual(MobileComposer.hostChoices([onlineB, offline, cloud, onlineA]), [cloud, onlineA, onlineB, offline])
  }

  func testSwitchingComputersKeepsProjectAndDraftWhileOfflineChoiceDoesNothing() async throws {
    let first = Mac("First", online: true)
    let second = Mac("Second", online: true)
    let offline = Mac("Offline", online: false)
    let project = AccountProject(name: "Work")
    let world = try await world([first, second, offline], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    phone.select(host: first.id, session: nil, projectID: project.id)
    phone.setDraft("Carry this", for: try XCTUnwrap(phone.selection))
    phone.chooseHost(second.id)
    XCTAssertEqual(phone.selection?.host, second.id)
    XCTAssertEqual(phone.selection?.projectID, project.id)
    XCTAssertEqual(phone.draft(for: try XCTUnwrap(phone.selection)), "Carry this")
    phone.chooseHost(offline.id)
    XCTAssertEqual(phone.selection?.host, second.id)
    XCTAssertEqual(phone.draft(for: try XCTUnwrap(phone.selection)), "Carry this")
    XCTAssertTrue(world.creations.places.isEmpty)
  }

  func testProjectDefaultsAndExplicitHostDefaultHaveDistinctPrecedence() async throws {
    let mac = Mac("Studio", online: true)
    let project = AccountProject(name: "Work")
    let world = try await world([mac], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    let configured = try XCTUnwrap(DraftModelChoice(model: model, thinkingLevel: .high))
    phone.composer.projectDefaultModel = { _, _ in .init(agent: .pi, choice: configured) }
    phone.beginNewChat(in: project.id)
    let destination = try XCTUnwrap(phone.selection)
    XCTAssertEqual(phone.modelChoice(for: destination), configured)
    phone.chooseModel(nil, for: destination)
    XCTAssertNil(phone.modelChoice(for: destination), "explicit Host default is not the project default")
    phone.chooseModel(model, thinkingLevel: .off, for: destination)
    XCTAssertEqual(phone.modelChoice(for: destination)?.thinkingLevel, .off)
    XCTAssertTrue(phone.chooseDraftProject(nil))
    XCTAssertEqual(phone.modelChoice(for: try XCTUnwrap(phone.selection))?.thinkingLevel, .off)
    XCTAssertTrue(phone.chooseDraftProject(project.id))
    XCTAssertEqual(phone.modelChoice(for: try XCTUnwrap(phone.selection))?.thinkingLevel, .off)
  }

  func testProjectThinkingCanBeManuallyOverriddenUsingFreshHostCatalog() async throws {
    let project = AccountProject(name: "Work")
    let world = try await world([Mac("Studio", online: true)], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    let intended = DraftModelChoice(projectModel: PiModelRef(provider: model.provider, id: model.id, name: model.name),
      thinkingLevel: .high)
    phone.composer.projectDefaultModel = { _, _ in .init(agent: .pi, choice: intended) }
    phone.beginNewChat(in: project.id)
    let loading = Task { await phone.current?.loadDraftModels() }
    let channel = try await world.transport.channel()
    let request = try await channel.nextRequest("axo.remote.agents.models")
    channel.reply(to: request.id, result: #"{"models":[{"provider":"anthropic:personal","id":"reasoner","name":"Reasoner","thinkingLevels":["off","high"]}]}"#)
    await loading.value
    phone.chooseModel(intended.model, thinkingLevel: .off, for: try XCTUnwrap(phone.selection))
    XCTAssertEqual(phone.modelChoice(for: try XCTUnwrap(phone.selection))?.thinkingLevel, .off)
    XCTAssertEqual(phone.modelChoice(for: try XCTUnwrap(phone.selection))?.model.thinkingLevels, [.off, .high])
  }

  func testCoordinatorDefaultsAreSelectedSeparatelyAndAssistantIgnoresProjectDefaults() async throws {
    let mac = Mac("Studio", online: true)
    let project = AccountProject(name: "Work")
    let world = try await world([mac], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    let choice = try XCTUnwrap(DraftModelChoice(model: model))
    phone.composer.projectDefaultModel = { _, coordinator in .init(agent: .pi, choice: coordinator ? choice : nil) }
    phone.select(host: mac.id, session: nil, projectID: project.id)
    XCTAssertNil(phone.modelChoice(for: try XCTUnwrap(phone.selection)))
    phone.select(host: mac.id, session: nil, projectID: project.id, coordinator: true)
    XCTAssertEqual(phone.modelChoice(for: try XCTUnwrap(phone.selection)), choice)
    phone.select(host: mac.id, session: nil, projectID: project.id, assistant: true)
    XCTAssertNil(phone.modelChoice(for: try XCTUnwrap(phone.selection)))
  }

  func testProjectAgentIsAppliedBeforeDraftCatalogLoads() async throws {
    let project = AccountProject(name: "Work")
    let world = try await world([Mac("Studio", online: true)], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    phone.composer.projectDefaultModel = { _, _ in .init(agent: .codex) }
    phone.beginNewChat(in: project.id)
    phone.applyDraftProjectAgent()
    XCTAssertEqual(phone.newChatAgent, .codex)
    XCTAssertNil(phone.modelChoice(for: try XCTUnwrap(phone.selection)))
    XCTAssertTrue(world.creations.places.isEmpty)
  }

  func testManualHarnessChoiceDoesNotGetReplacedByProjectDefaults() async throws {
    let project = AccountProject(name: "Work")
    let world = try await world([Mac("Studio", online: true)], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    phone.composer.projectDefaultModel = { _, _ in .init(agent: .codex) }
    phone.beginNewChat(in: project.id)
    phone.applyDraftProjectAgent()
    XCTAssertEqual(phone.newChatAgent, .codex)
    phone.chooseDraftAgent(.pi)
    phone.applyDraftProjectAgent()
    XCTAssertEqual(phone.newChatAgent, .pi)
    XCTAssertNil(phone.draftProjectModel(for: try XCTUnwrap(phone.selection)))
  }

  func testSendFilesBeforeApplyingProjectModelAndNeverPromptsUntilBothAcknowledge() async throws {
    let mac = Mac("Studio", online: true)
    let project = AccountProject(name: "Work")
    let world = try await world([mac], projects: [project])
    let phone = world.workbench!
    defer { phone.stop() }
    let choice = try XCTUnwrap(DraftModelChoice(model: model, thinkingLevel: .high))
    phone.composer.projectDefaultModel = { _, _ in .init(agent: .pi, choice: choice) }
    phone.beginNewChat(in: project.id)
    phone.setDraft("First message", for: try XCTUnwrap(phone.selection))
    let channel = try await world.transport.channel()
    let sending = Task { await phone.send() }
    let filing = try await channel.nextRequest("axo.client.projects.v4")
    XCTAssertEqual(filing.params["op"] as? String, "move")
    XCTAssertTrue(world.creations.prompts.isEmpty)
    channel.reply(to: filing.id, result: #"{"revision":2,"projects":[{"id":"\#(project.id.uuidString.lowercased())","name":"Work","icon":"folder","instructions":"","pinned":true,"archived":false,"sessions":[{"hostId":"\#(mac.id.uuidString.lowercased())","sessionId":"\#(SessionID(integerLiteral: 99).rawValue)"}]}]}"#)
    let catalog = try await channel.nextRequest("axo.remote.session.models")
    XCTAssertTrue(world.creations.prompts.isEmpty)
    channel.reply(to: catalog.id, result: #"{"models":[{"provider":"anthropic:personal","id":"reasoner","name":"Reasoner","thinkingLevels":["off","high"]}]}"#)
    let configuration = try await channel.nextRequest("axo.remote.session.model.set")
    XCTAssertEqual(configuration.params["model"] as? [String: String], ["provider": "anthropic:personal", "id": "reasoner"])
    XCTAssertEqual(configuration.params["thinkingLevel"] as? String, "high")
    XCTAssertTrue(world.creations.prompts.isEmpty)
    channel.reply(to: configuration.id, result: #"{"saved":true}"#)
    let outcome = await sending.value
    XCTAssertEqual(outcome, .sent)
    XCTAssertEqual(world.creations.prompts, ["First message"])
    XCTAssertEqual(phone.selectedProject?.id, project.id)
  }
}
