import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor
final class ComposerDeliveryDraftTests: XCTestCase {
  private func world(_ mac: Mac) async throws -> PhoneWorld {
    let world = PhoneWorld([mac], answers: false, uploadAsset: { file, name, mime in
      Attachment(asset: "sha256:" + String(repeating: "ab", count: 32), name: name, mimeType: mime, size: file.size)
    })
    world.transport.responder = { request in
      request.method == "axo.client.session.open" ? .result(Wire.opened(epoch: nil, [])) : nil
    }
    try await world.start()
    return world
  }

  private func chooseExisting(_ phone: PhoneWorkbench, on mac: Mac) throws -> PhoneWorkbench.Selection {
    phone.select(host: mac.id, session: 1)
    return try XCTUnwrap(phone.selection)
  }

  private func created(_ channel: ScriptedChannel, request: ScriptedRequest, on mac: Mac) {
    channel.reply(to: request.id, result: #"{"session":\#(sessionJSON(host: mac.id, id: 99, name: "New chat", shells: []))}"#)
  }

  private func attach(_ name: String, to phone: PhoneWorkbench) async throws {
    phone.attach([(Data(name.utf8), name, "text/plain", nil)])
    try await eventually { phone.canSendDraft }
  }

  func testTapSynchronouslyClearsAndFreezesPayloadBeforeTheAsyncTaskStarts() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = try chooseExisting(phone, on: mac)
    phone.setDraft("First message", for: destination)
    XCTAssertTrue(phone.stageDraftForSend())
    XCTAssertTrue(phone.isSending)
    XCTAssertEqual(phone.draft(for: destination), "", "clears at the tap, before an async Send task runs")
    phone.setDraft("Next message 👋", for: destination)
    XCTAssertFalse(phone.stageDraftForSend(), "a second tap cannot replace the staged payload")
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    XCTAssertEqual(prompt.params["text"] as? String, "First message")
    XCTAssertEqual(phone.draft(for: destination), "Next message 👋")
    channel.reply(to: prompt.id, result: #"{"accepted":true}"#)
    let outcome = await sending.value
    XCTAssertEqual(outcome, .sent)
    XCTAssertEqual(phone.draft(for: destination), "Next message 👋")
    XCTAssertFalse(phone.isSending)
  }

  func testProgrammaticSendAlsoClearsBeforeAwaitingDeliveryAndFailureNeverClobbersNewTyping() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = try chooseExisting(phone, on: mac)
    phone.setDraft("First", for: destination)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    XCTAssertTrue(phone.isSending)
    XCTAssertEqual(phone.draft(for: destination), "")
    phone.setDraft("N", for: destination)
    channel.reply(to: prompt.id, error: -32003, message: "Not delivered")
    let outcome = await sending.value
    XCTAssertEqual(outcome, .failed)
    XCTAssertEqual(phone.draft(for: destination), "N", "even a single newly typed character wins")
  }

  func testFailedDeliveryRestoresOnlyWhenTheEditorIsStillEmpty() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = try chooseExisting(phone, on: mac)
    phone.setDraft("  Failed message  ", for: destination)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    channel.reply(to: prompt.id, error: -32003, message: "Not delivered")
    let outcome = await sending.value
    XCTAssertEqual(outcome, .failed)
    XCTAssertEqual(phone.draft(for: destination), "Failed message")
  }

  func testSpacesTypedDuringDeliveryAreNotTreatedAsAnEmptyDraft() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = try chooseExisting(phone, on: mac)
    phone.setDraft("First", for: destination)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    phone.setDraft(" \n", for: destination)
    channel.reply(to: prompt.id, error: -32003, message: "Not delivered")
    _ = await sending.value
    XCTAssertEqual(phone.draft(for: destination), " \n")
  }

  func testTypingDuringCreationFollowsTheCreatedSessionWithoutJoiningTheFirstPayload() async throws {
    let mac = Mac("Studio", online: true)
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let draft = try XCTUnwrap(phone.selection)
    phone.setDraft("Create with this", for: draft)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    let create = try await channel.nextRequest("axo.remote.session.create")
    XCTAssertTrue(phone.isSending)
    XCTAssertEqual(phone.draft(for: draft), "")
    phone.setDraft("Second message", for: draft)
    created(channel, request: create, on: mac)
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    let destination = try XCTUnwrap(phone.selection)
    XCTAssertEqual(destination.session, 99)
    XCTAssertEqual(prompt.params["text"] as? String, "Create with this")
    XCTAssertEqual(phone.draft(for: destination), "Second message")
    XCTAssertEqual(phone.draft(for: draft), "")
    channel.reply(to: prompt.id, result: #"{"accepted":true}"#)
    let outcome = await sending.value
    XCTAssertEqual(outcome, .sent)
    XCTAssertEqual(phone.draft(for: destination), "Second message")
  }

  func testCreationFailureKeepsNewTypingAndEmptyEditorStillRestoresOriginal() async throws {
    let mac = Mac("Studio", online: true)
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let draft = try XCTUnwrap(phone.selection)
    let channel = try await world.transport.channel()
    for next in ["New typing", ""] {
      phone.setDraft("Original", for: draft)
      let sending = Task { await phone.send() }
      let create = try await channel.nextRequest("axo.remote.session.create")
      XCTAssertEqual(phone.draft(for: draft), "")
      phone.setDraft(next, for: draft)
      channel.reply(to: create.id, error: -32003, message: "Creation failed")
      let outcome = await sending.value
      XCTAssertEqual(outcome, .failed)
      XCTAssertEqual(phone.draft(for: draft), next.isEmpty ? "Original" : next)
    }
  }

  func testInitialModelFailureDoesNotOverwriteNewTypingInTheCreatedSession() async throws {
    let mac = Mac("Studio", online: true)
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let draft = try XCTUnwrap(phone.selection)
    let model = PiModel(provider: "test", id: "reasoner", name: "Reasoner", thinkingLevels: [.high])
    phone.chooseModel(model, thinkingLevel: .high, for: draft)
    phone.setDraft("First", for: draft)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    created(channel, request: try await channel.nextRequest("axo.remote.session.create"), on: mac)
    let catalog = try await channel.nextRequest("axo.remote.session.models")
    let destination = try XCTUnwrap(phone.selection)
    XCTAssertEqual(phone.draft(for: destination), "")
    phone.setDraft("My next draft", for: destination)
    channel.reply(to: catalog.id, result: #"{"models":[{"provider":"test","id":"reasoner","name":"Reasoner","thinkingLevels":["high"]}]}"#)
    let configuration = try await channel.nextRequest("axo.remote.session.model.set")
    channel.reply(to: configuration.id, error: -32007, message: "Configuration failed")
    let outcome = await sending.value
    XCTAssertEqual(outcome, .failed)
    XCTAssertEqual(phone.draft(for: destination), "My next draft")
    XCTAssertEqual(phone.modelChoice(for: destination)?.model, model)
    XCTAssertFalse(channel.hasRequest, "no first prompt after a refused model initialization")
  }

  func testInitialModelAcknowledgementSendsOnlyFrozenTextAndKeepsTheNextDraft() async throws {
    let mac = Mac("Studio", online: true)
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let draft = try XCTUnwrap(phone.selection)
    let model = PiModel(provider: "test", id: "reasoner", name: "Reasoner", thinkingLevels: [.high])
    phone.chooseModel(model, thinkingLevel: .high, for: draft)
    phone.setDraft("First", for: draft)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    created(channel, request: try await channel.nextRequest("axo.remote.session.create"), on: mac)
    let catalog = try await channel.nextRequest("axo.remote.session.models")
    let destination = try XCTUnwrap(phone.selection)
    phone.setDraft("Second", for: destination)
    channel.reply(to: catalog.id, result: #"{"models":[{"provider":"test","id":"reasoner","name":"Reasoner","thinkingLevels":["high"]}]}"#)
    let configuration = try await channel.nextRequest("axo.remote.session.model.set")
    phone.setDraft("Second keeps growing", for: destination)
    channel.reply(to: configuration.id, result: #"{"saved":true}"#)
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    XCTAssertEqual(prompt.params["text"] as? String, "First")
    channel.reply(to: prompt.id, result: #"{"accepted":true}"#)
    let outcome = await sending.value
    XCTAssertEqual(outcome, .sent)
    XCTAssertEqual(phone.draft(for: destination), "Second keeps growing")
  }

  func testRepeatedSendWhileDeliveryIsInFlightDoesNotClearTheNextDraft() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = try chooseExisting(phone, on: mac)
    phone.setDraft("First", for: destination)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    phone.setDraft("Second", for: destination)
    let repeated = await phone.send()
    XCTAssertEqual(repeated, .failed)
    XCTAssertEqual(phone.draft(for: destination), "Second")
    XCTAssertEqual(channel.requestsSent(for: "axo.remote.session.prompt"), 1)
    channel.reply(to: prompt.id, result: #"{"accepted":true}"#)
    _ = await sending.value
  }

  func testFilingWaitDoesNotLockOrCaptureTheNextDraft() async throws {
    let mac = Mac("Studio", online: true)
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let project = AccountProject(name: "Work", instructions: "Read the README")
    phone.projects.receive(ProjectSnapshot(revision: 1, projects: [project]))
    phone.beginNewChat(in: project.id)
    let draft = try XCTUnwrap(phone.selection)
    phone.setDraft("First", for: draft)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    created(channel, request: try await channel.nextRequest("axo.remote.session.create"), on: mac)
    let filing = try await channel.nextRequest("axo.client.projects.v2")
    XCTAssertEqual(phone.draft(for: draft), "")
    phone.setDraft("Next, not project instructions", for: draft)
    channel.reply(to: filing.id, result: #"{"revision":2,"projects":[{"id":"\#(project.id.uuidString.lowercased())","name":"Work","icon":"folder","instructions":"Read the README","pinned":true,"archived":false,"sessions":[{"hostId":"\#(mac.id.uuidString.lowercased())","sessionId":"\#(SessionID(integerLiteral: 99).rawValue)"}]}]}"#)
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    XCTAssertEqual(prompt.params["text"] as? String, "Request\nFirst\n\nProject instructions (Work)\nRead the README")
    XCTAssertEqual(phone.draft(for: try XCTUnwrap(phone.selection)), "Next, not project instructions")
    channel.reply(to: prompt.id, result: #"{"accepted":true}"#)
    let outcome = await sending.value
    XCTAssertEqual(outcome, .sent)
  }

  func testAttachmentsAreSnapshottedAndFailedOldMessageDoesNotMixIntoNewFiles() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = try chooseExisting(phone, on: mac)
    phone.setDraft("First", for: destination)
    try await attach("old.txt", to: phone)
    XCTAssertTrue(phone.stageDraftForSend())
    XCTAssertTrue(phone.attachments(for: destination).isEmpty)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    let prompt = try await channel.nextRequest("axo.remote.session.prompt")
    XCTAssertEqual((prompt.params["attachments"] as? [[String: Any]])?.compactMap { $0["name"] as? String }, ["old.txt"])
    try await attach("next.txt", to: phone)
    channel.reply(to: prompt.id, error: -32003, message: "Not delivered")
    _ = await sending.value
    XCTAssertEqual(phone.draft(for: destination), "")
    XCTAssertEqual(phone.attachments(for: destination).map(\.name), ["next.txt"])
  }

  func testNavigatingBeforeStagedTaskStartsCannotSendToTheNewConversation() async throws {
    let mac = Mac("Studio", online: true, sessions: [1, 2])
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let source = try chooseExisting(phone, on: mac)
    phone.setDraft("Original", for: source)
    XCTAssertTrue(phone.stageDraftForSend())
    phone.select(host: mac.id, session: 2)
    let destination = try XCTUnwrap(phone.selection)
    phone.setDraft("Other conversation", for: destination)
    let outcome = await phone.send()
    XCTAssertEqual(outcome, .failed)
    XCTAssertEqual(phone.draft(for: source), "Original")
    XCTAssertEqual(phone.draft(for: destination), "Other conversation")
    let channel = try await world.transport.channel()
    XCTAssertEqual(channel.requestsSent(for: "axo.remote.session.prompt"), 0)
  }

  func testOfflineAndDisconnectedDraftsStillAcceptTyping() async throws {
    let mac = Mac("Offline", online: false, sessions: [1])
    let world = try await world(mac)
    let phone = world.workbench!
    let destination = try chooseExisting(phone, on: mac)
    XCTAssertEqual(phone.current?.status, .offline)
    phone.setDraft("Offline writing", for: destination)
    XCTAssertEqual(phone.draft(for: destination), "Offline writing")
    phone.stop()
    phone.setDraft("Offline writing continues", for: destination)
    XCTAssertEqual(phone.draft(for: destination), "Offline writing continues")
  }

  func testUnaddressedStartupTextIsAdoptedWithoutOverwritingAnExistingDraft() async throws {
    let mac = Mac("Studio", online: true)
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = try XCTUnwrap(phone.selection)
    phone.composer.unaddressedDraft = "Typed during the host listing"
    phone.adoptUnaddressedDraft()
    XCTAssertEqual(phone.draft(for: destination), "Typed during the host listing")
    XCTAssertEqual(phone.composer.unaddressedDraft, "")
    phone.composer.unaddressedDraft = "Other unsent work"
    phone.adoptUnaddressedDraft()
    XCTAssertEqual(phone.draft(for: destination), "Typed during the host listing")
    XCTAssertEqual(phone.composer.unaddressedDraft, "Other unsent work")
  }

  func testUncertainDeliveryNeverRestoresOrClobbersTheNextDraft() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = try await world(mac)
    let phone = world.workbench!
    defer { phone.stop() }
    let destination = try chooseExisting(phone, on: mac)
    phone.setDraft("First", for: destination)
    let sending = Task { await phone.send() }
    let channel = try await world.transport.channel()
    _ = try await channel.nextRequest("axo.remote.session.prompt")
    phone.setDraft("Second", for: destination)
    world.transport.refuse(AxoClientError.connectionClosed)
    channel.close()
    let outcome = await sending.value
    XCTAssertEqual(outcome, .uncertain)
    XCTAssertEqual(phone.draft(for: destination), "Second")
  }
}
