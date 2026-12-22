import CryptoKit
import AxoClient
import AxoProtocol
import XCTest

@testable import AxoMobileModel

/// A Mac of the account, as the ClientDO lists it.
struct Mac {
  let id = UUID()
  var generation = UUID()
  let label: String
  var online: Bool
  var sessions: [SessionID]

  init(_ label: String, online: Bool, sessions: [SessionID] = []) {
    self.label = label
    self.online = online
    self.sessions = sessions
  }

  var hostJSON: String { Wire.host(id, label, online: online, generation: generation) }
  var sessionsJSON: [String] {
    sessions.map { Wire.session(host: id, id: $0, name: "S\($0.rawValue.prefix(8))", createdAt: Int64(sessions.firstIndex(of: $0)! + 1)) }
  }

  static func listing(_ macs: [Mac]) -> String {
    Wire.listing(hosts: macs.map(\.hostJSON), sessions: macs.flatMap(\.sessionsJSON))
  }
}

/// What the Macs were asked to do, shared with the test.
final class Creations: @unchecked Sendable {
  private let lock = NSLock()
  private var made: [NewChatPlace] = []
  private var said: [String] = []
  private var files: [[String]] = []
  /// The names of the files each prompt carried, in order.
  var attached: [[String]] { lock.withLock { files } }
  func record(attached names: [String]) { lock.withLock { files.append(names) } }
  /// Where chats were made, in order.
  var places: [NewChatPlace] { lock.withLock { made } }
  /// What was sent to chats, in order.
  var prompts: [String] { lock.withLock { said } }
  func record(_ place: NewChatPlace) { lock.withLock { made.append(place) } }
  func record(prompt: String) { lock.withLock { said.append(prompt) } }
}

/// The phone with its account socket, a relay that answers what the Macs would, and every Mac
/// model it made.
@MainActor
final class PhoneWorld {
  let transport: ScriptedTransport
  let feed: AccountConnection
  let account = AccountSession(store: MemoryTokenStore(SessionToken.fixture()))
  let creations = Creations()
  private(set) var workbench: PhoneWorkbench!
  private(set) var made: [HostWorkbenchModel] = []

  init(
    _ macs: [Mac], createsSession: SessionID? = 99, refusesPrompts: Bool = false,
    answers: Bool = true, draftStore: DraftTextStore? = nil,
    uploadAsset: @escaping @Sendable (ProtectedDraftFile, String, String) async throws -> Attachment = { _, _, _ in
      throw AxoClientError.invalidResponse("no uploads in this test")
    }
  ) {
    transport = ScriptedTransport(listing: Mac.listing(macs))
    feed = AccountConnection(transport: transport, clientID: ClientID(rawValue: "test-client")!)
    if answers { transport.responder = Self.responder(createsSession: createsSession, refusesPrompts: refusesPrompts, creations: creations) }
    let feed = feed
    let account = account
    workbench = PhoneWorkbench(
      hosts: HostsModel(profile: NoProfile()), feed: feed, account: account, draftStore: draftStore, reconnectDelays: [.milliseconds(10)],
      uploadAsset: uploadAsset
    ) { [unowned self] remote in
      let model = HostWorkbenchModel(
        host: remote, connection: HostConnection(account: feed, host: remote.reference), feed: feed, account: account)
      self.made.append(model)
      return model
    }
  }

  /// Answers the Macs' commands and opens every chat empty.
  private static func responder(
    createsSession: SessionID?, refusesPrompts: Bool, creations: Creations
  ) -> @Sendable (ScriptedRequest) -> ScriptedReply? {
    return { request in
      switch request.method {
      case "axo.client.session.open": return .result(Wire.opened(epoch: nil, []))
      case "axo.remote.session.create":
        let target = request.params["target"] as? [String: Any]
        guard let session = createsSession, let host = (target?["hostId"] as? String).flatMap(UUID.init) else {
          return .error(-32003, "Operation failed")
        }
        if let like = (request.params["like"] as? String).flatMap(SessionID.init(rawValue:)) {
          creations.record(.beside(like))
        } else {
          creations.record(.home)
        }
        let number = Int(session.rawValue.prefix(8), radix: 16)!
        return .result(#"{"session":\#(sessionJSON(host: host, id: number, name: "New chat", shells: []))}"#)
      case "axo.remote.session.prompt":
        guard !refusesPrompts else { return .error(-32003, "Operation failed") }
        creations.record(prompt: request.params["text"] as? String ?? "")
        let files = request.params["attachments"] as? [[String: Any]] ?? []
        creations.record(attached: files.compactMap { $0["name"] as? String })
        return .result(#"{"accepted":true}"#)
      case "axo.remote.session.key": return .result(#"{"accepted":true}"#)
      case "axo.client.host.rename":
        // An empty name goes back to the Mac's own, which these Macs call "Own name".
        let name = request.params["name"] as? String ?? ""
        if name == "refuse" { return .error(-32602, "Invalid params") }
        return .result(#"{"label":"\#(name.isEmpty ? "Own name" : name)"}"#)
      default: return nil
      }
    }
  }

  /// Starts and waits for the first listing.
  func start(answerProjectLists: Bool = true) async throws {
    // Startup reads the account directory in parallel with opening the chat. Unless a test
    // drives that RPC itself, keep it out of the ordered stream of commands under test.
    if answerProjectLists {
      let responder = transport.responder
      transport.responder = { request in
        if request.method == "axo.client.projects.v4", request.params["op"] as? String == "list" {
          return .result(#"{"revision":0,"projects":[]}"#)
        }
        return responder?(request)
      }
    }
    await workbench.start()
    try await eventually { self.workbench.link == .connected && self.workbench.hosts.phase == .loaded }
  }
}

private struct NoProfile: SignedInAccountLoading {
  func signedInAccount() async -> SignedInAccount? { nil }
}

@MainActor
final class PhoneWorkbenchTests: XCTestCase {
  /// Types `text` into the open chat's box.
  private func type(_ text: String, in workbench: PhoneWorkbench) throws {
    workbench.setDraft(text, for: try XCTUnwrap(workbench.selection))
  }

  private func notification(account: UUID, host: UUID, session: SessionID) throws -> RequestNotificationRoute {
    try XCTUnwrap(RequestNotificationRoute(userInfo: ["axo": ["version": 1,
      "accountId": account.uuidString, "hostId": host.uuidString,
      "sessionId": session.rawValue, "requestId": UUID().uuidString]]))
  }

  func testForkRetriesWithAnExplicitDestinationFolderAndPreservesSourceDraft() async throws {
    let first = Mac("First", online: true, sessions: [1])
    let second = Mac("Second", online: true)
    let world = PhoneWorld([first, second])
    world.transport.responder = { request in
      switch request.method {
      case "axo.client.session.open":
        return .result(Wire.opened(epoch: nil, []))
      case "axo.remote.session.fork.plan":
        return .result(#"{"sourceAgent":"pi","historyFormat":"pi/3","decision":{"kind":"choose","agents":["codex"]}}"#)
      case "axo.remote.session.fork":
        guard request.params["agent"] as? String == "codex" else { return .error(-32602, "Expected explicit harness") }
        guard request.params["folder"] as? String == "/src/project" else {
          return .error(-32602, "Choose a destination folder")
        }
        return .result(#"{"session":\#(sessionJSON(host: second.id, id: 7, name: "Fork", shells: []))}"#)
      default: return nil
      }
    }
    try await world.start()
    let phone = world.workbench!
    phone.select(host: first.id, session: 1)
    let origin = try XCTUnwrap(phone.selection)
    phone.setDraft("A’s unsent draft", for: origin)
    XCTAssertThrowsError(try phone.forkSnapshot(), "an unavailable snapshot cannot fork")
    let boundary = ClientSession(hostId: first.id, sessionId: 1, metadata: .init(agent: .pi), epoch: 2, head: 55)
    phone.hosts.update(sessions: [boundary], of: first.id)
    let snapshot = try phone.forkSnapshot()
    let target = try XCTUnwrap(phone.hosts.hosts.first { $0.hostId == second.id }).reference
    XCTAssertEqual(snapshot.head, 55)
    let plan = try await phone.planSessionFork(from: snapshot, to: target)
    XCTAssertEqual(plan.decision, .choose([.codex]))
    XCTAssertEqual(phone.selection, origin)
    do {
      try await phone.forkSession(from: snapshot, to: target, requestID: UUID(), folder: nil, agent: .codex)
      XCTFail("a missing destination folder must not create a session")
    } catch {
      XCTAssertTrue(SessionForkError.needsDestinationFolder(error))
    }
    XCTAssertEqual(phone.selection, origin)
    XCTAssertEqual(phone.draft(for: origin), "A’s unsent draft")

    try await phone.forkSession(from: snapshot, to: target, requestID: UUID(), folder: "/src/project", agent: .codex)
    XCTAssertEqual(phone.selection, .init(host: second.id, session: 7))
    XCTAssertEqual(phone.current?.selectedSession?.displayName, "Fork")
    XCTAssertEqual(phone.draft(for: origin), "A’s unsent draft")
    XCTAssertEqual(phone.draft(for: try XCTUnwrap(phone.selection)), "")
  }

  func testNotificationOpensOriginatingConversationAndPreservesDraftWithoutSending() async throws {
    let first = Mac("First", online: true, sessions: [1])
    let second = Mac("Second", online: true, sessions: [2])
    let world = PhoneWorld([first, second])
    try await world.start()
    let phone = world.workbench!
    phone.select(host: first.id, session: 1)
    let origin = try XCTUnwrap(phone.selection)
    phone.setDraft("Keep these unsent words", for: origin)
    let token = try await world.account.tokens.sessionToken()
    let route = try notification(account: token.accountID, host: second.id, session: 2)
    let opened = await phone.openNotification(route)
    XCTAssertTrue(opened)
    XCTAssertEqual(phone.selection, .init(host: second.id, session: 2))
    XCTAssertEqual(phone.draft(for: origin), "Keep these unsent words")
    XCTAssertTrue(world.creations.prompts.isEmpty)
    XCTAssertTrue(world.creations.places.isEmpty)
  }

  func testNotificationCannotOpenAnotherAccountOrAnUnlistedConversation() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = PhoneWorld([mac])
    try await world.start()
    let phone = world.workbench!
    let original = phone.selection
    let token = try await world.account.tokens.sessionToken()
    let foreign = try notification(account: UUID(), host: mac.id, session: 1)
    let foreignOpened = await phone.openNotification(foreign)
    XCTAssertFalse(foreignOpened)
    let missing = try notification(account: token.accountID, host: mac.id, session: 999)
    let missingOpened = await phone.openNotification(missing)
    XCTAssertFalse(missingOpened)
    XCTAssertEqual(phone.selection, original)
    XCTAssertTrue(world.creations.prompts.isEmpty)
  }

  func testStartingLandsOnANewChatOnTheFirstOnlineMacAndOpensNoExistingChat() async throws {
    let empty = Mac("Empty", online: false)
    let studio = Mac("Studio", online: true, sessions: [3, 2])
    let world = PhoneWorld([empty, studio])
    try await world.start()
    let workbench = world.workbench!
    XCTAssertEqual(workbench.selection, PhoneWorkbench.Selection(host: studio.id, session: nil))
    XCTAssertTrue(workbench.isDrafting)
    XCTAssertNil(workbench.current?.selectedSession, "the app opens on a blank chat, not on an old one")
    XCTAssertEqual(workbench.current?.hostLabel, "Studio")
    XCTAssertEqual(world.made.count, 1)
    XCTAssertEqual(workbench.hosts.hosts.map(\.label), ["Studio", "Empty"], "online Macs first")
  }

  func testAChatStartsInTheMacsHomeFolderWithItsFirstMessage() async throws {
    let offline = Mac("Old", online: false, sessions: [1])
    let online = Mac("New", online: true)
    let world = PhoneWorld([offline, online])
    try await world.start()
    let workbench = world.workbench!
    XCTAssertEqual(workbench.selection, PhoneWorkbench.Selection(host: online.id, session: nil), "a blank chat on the Mac that is online")
    try type("hello", in: workbench)
    let sent = await workbench.send()
    XCTAssertEqual(sent, .sent)
    XCTAssertEqual(workbench.selection, PhoneWorkbench.Selection(host: online.id, session: 99))
    XCTAssertEqual(workbench.current?.selectedSession?.displayName, "New chat")
    XCTAssertEqual(world.creations.places, [.home], "a new chat starts in the Mac's home folder")
    XCTAssertEqual(world.creations.prompts, ["hello"], "the first message goes to the chat it created")
    XCTAssertFalse(workbench.isDrafting)
    XCTAssertEqual(workbench.draft(for: PhoneWorkbench.Selection(host: online.id, session: nil)), "", "the blank chat's box is empty again")
    XCTAssertEqual(workbench.draft(for: try XCTUnwrap(workbench.selection)), "")
    XCTAssertEqual(workbench.current?.pendingPrompts[99]?.map(\.text), ["hello"], "shown until the agent records it")
    XCTAssertEqual(workbench.current?.pendingPrompts[99]?.first?.state, .sent)
  }

  func testAChatCanStartBesideAnotherInstead() async throws {
    let online = Mac("New", online: true, sessions: [1])
    let world = PhoneWorld([online])
    try await world.start()
    let workbench = world.workbench!
    try type("hello", in: workbench)
    let sent = await workbench.send(in: .beside(1))
    XCTAssertEqual(sent, .sent)
    XCTAssertEqual(world.creations.places, [.beside(1)])
    XCTAssertEqual(world.creations.prompts, ["hello"])
    XCTAssertEqual(workbench.selection?.session, 99)
    try type("more", in: workbench)
    let again = await workbench.send(in: .beside(1))
    XCTAssertEqual(again, .failed, "only a new chat can be placed; an open one already has its folder")
    XCTAssertEqual(world.creations.places.count, 1)
  }

  func testAChatIsOnlyCreatedByItsFirstMessageAndTheChatButtonJustGoesBackToABlankOne() async throws {
    let world = PhoneWorld([Mac("New", online: true, sessions: [1, 2])])
    try await world.start()
    let workbench = world.workbench!
    XCTAssertTrue(workbench.isDrafting)
    XCTAssertTrue(world.creations.places.isEmpty, "opening the app creates nothing")
    workbench.select(session: 2)
    XCTAssertFalse(workbench.isDrafting)
    XCTAssertEqual(workbench.current?.selectedSession?.sessionId, 2)
    workbench.beginNewChat()
    XCTAssertTrue(workbench.isDrafting)
    XCTAssertNil(workbench.current?.selectedSession)
    let outcome = await workbench.send()
    XCTAssertEqual(outcome, .failed, "an empty box sends nothing")
    XCTAssertTrue(world.creations.places.isEmpty && world.creations.prompts.isEmpty, "a blank chat is not a chat")
  }

  func testEachChatKeepsItsOwnDraftWhileOthersAreOpen() async throws {
    let world = PhoneWorld([Mac("New", online: true, sessions: [1, 2])])
    try await world.start()
    let workbench = world.workbench!
    try type("an idea", in: workbench)
    workbench.select(session: 1)
    try type("for one", in: workbench)
    workbench.select(session: 2)
    XCTAssertEqual(workbench.draft(for: try XCTUnwrap(workbench.selection)), "")
    workbench.select(session: 1)
    XCTAssertEqual(workbench.draft(for: try XCTUnwrap(workbench.selection)), "for one")
    workbench.beginNewChat()
    XCTAssertEqual(workbench.draft(for: try XCTUnwrap(workbench.selection)), "an idea")
  }

  func testAMessageLeavesTheBoxAsItGoesAndComesBackIfTheMacRefusesIt() async throws {
    let world = PhoneWorld([Mac("New", online: true, sessions: [1])], refusesPrompts: true)
    try await world.start()
    let workbench = world.workbench!
    workbench.select(session: 1)
    try type("  run it  ", in: workbench)
    let outcome = await workbench.send()
    XCTAssertEqual(outcome, .failed)
    XCTAssertEqual(workbench.draft(for: try XCTUnwrap(workbench.selection)), "run it", "a refusal loses nothing")
    XCTAssertNil(workbench.current?.pendingPrompts[1], "a refused message is not shown as sent")
    XCTAssertNotNil(workbench.current?.failure)
    XCTAssertFalse(workbench.isSending)
  }

  func testAFirstMessageTheMacRefusesStaysInTheBoxOfTheChatItStarted() async throws {
    let world = PhoneWorld([Mac("New", online: true)], refusesPrompts: true)
    try await world.start()
    let workbench = world.workbench!
    try type("hello", in: workbench)
    let outcome = await workbench.send()
    XCTAssertEqual(outcome, .failed)
    XCTAssertEqual(workbench.selection?.session, 99, "the chat exists and is open")
    XCTAssertEqual(workbench.draft(for: try XCTUnwrap(workbench.selection)), "hello")
  }

  func testAChatTheMacRefusesToCreateLeavesTheBlankChatAndItsWords() async throws {
    let world = PhoneWorld([Mac("New", online: true, sessions: [1])], createsSession: nil)
    try await world.start()
    let workbench = world.workbench!
    try type("hello", in: workbench)
    let sent = await workbench.send()
    XCTAssertEqual(sent, .failed)
    XCTAssertNotNil(workbench.current?.failure)
    XCTAssertTrue(workbench.isDrafting)
    XCTAssertEqual(workbench.draft(for: try XCTUnwrap(workbench.selection)), "hello")
  }

  func testANewChatsMacIsChosenByTheMessageBoxAndWhatIsTypedComesAlong() async throws {
    let studio = Mac("Studio", online: true, sessions: [1])
    let laptop = Mac("Laptop", online: true)
    let world = PhoneWorld([studio, laptop])
    try await world.start()
    let workbench = world.workbench!
    workbench.select(host: studio.id, session: nil)
    XCTAssertTrue(workbench.canChooseHost)
    try type("hello", in: workbench)

    workbench.chooseHost(laptop.id)
    XCTAssertEqual(workbench.selection, PhoneWorkbench.Selection(host: laptop.id, session: nil))
    XCTAssertEqual(workbench.current?.hostLabel, "Laptop")
    XCTAssertEqual(workbench.draft(for: try XCTUnwrap(workbench.selection)), "hello", "the words move with it")
    XCTAssertEqual(workbench.draft(for: PhoneWorkbench.Selection(host: studio.id, session: nil)), "")

    let sent = await workbench.send()
    XCTAssertEqual(sent, .sent)
    XCTAssertEqual(workbench.selection, PhoneWorkbench.Selection(host: laptop.id, session: 99), "the chat starts on the Mac chosen")
    XCTAssertEqual(world.creations.places, [.home])
  }

  func testOnlyANewChatMovesAndOnlyToAnotherOnlineMac() async throws {
    let studio = Mac("Studio", online: true, sessions: [1])
    let old = Mac("Old", online: false)
    let world = PhoneWorld([studio, old])
    try await world.start()
    let workbench = world.workbench!
    XCTAssertEqual(workbench.selection?.host, studio.id, "the online Mac")
    workbench.chooseHost(old.id)
    XCTAssertEqual(workbench.selection?.host, studio.id, "an offline Mac cannot take a chat")
    workbench.chooseHost(UUID())
    XCTAssertEqual(workbench.selection?.host, studio.id, "nor a Mac the account does not have")

    workbench.select(session: 1)
    XCTAssertFalse(workbench.canChooseHost, "a chat already going stays on its Mac")
    workbench.chooseHost(old.id)
    XCTAssertEqual(workbench.selection, PhoneWorkbench.Selection(host: studio.id, session: 1))

    let alone = PhoneWorld([Mac("Only", online: true)])
    try await alone.start()
    XCTAssertFalse(alone.workbench.canChooseHost, "with one Mac there is nothing to choose")
  }

  func testAMacIsRenamedForTheAccountAndShownByItsNewNameAtOnce() async throws {
    let studio = Mac("MacBook-Pro-7.local", online: true, sessions: [1])
    let world = PhoneWorld([studio])
    try await world.start()
    let workbench = world.workbench!
    XCTAssertEqual(workbench.current?.hostLabel, "MacBook-Pro-7.local")

    let failure = await workbench.renameHost(studio.id, to: "  Studio  ")
    XCTAssertNil(failure)
    // The relay echoes the name it was sent: sent trimmed.
    XCTAssertEqual(workbench.hosts.hosts.map(\.label), ["Studio"], "the listing shows it before the account's notice")
    XCTAssertEqual(workbench.current?.hostLabel, "Studio", "and so does the open Mac")

    let reset = await workbench.renameHost(studio.id, to: "")
    XCTAssertNil(reset)
    XCTAssertEqual(workbench.current?.hostLabel, "Own name", "an empty name goes back to the Mac's own")

    let refused = await workbench.renameHost(studio.id, to: "refuse")
    XCTAssertNotNil(refused)
    XCTAssertEqual(workbench.current?.hostLabel, "Own name", "a refusal changes nothing")
  }

  func testNoChatCanStartWhenEveryMacIsOffline() async throws {
    let world = PhoneWorld([Mac("Old", online: false, sessions: [1])])
    try await world.start()
    let workbench = world.workbench!
    XCTAssertNil(workbench.newChatHost)
    try type("hello", in: workbench)
    let sent = await workbench.send()
    XCTAssertEqual(sent, .failed)
    XCTAssertEqual(workbench.current?.failure, "Old is offline.")
    XCTAssertTrue(world.creations.places.isEmpty)
  }

  func testTheMenuListsTheOpenMacsChatsAsTheyAreNowNotAsTheyWereListed() async throws {
    let online = Mac("New", online: true, sessions: [1])
    let other = Mac("Other", online: true, sessions: [5])
    let world = PhoneWorld([online, other])
    try await world.start()
    let workbench = world.workbench!
    workbench.select(host: online.id, session: nil)
    try type("hello", in: workbench)
    _ = await workbench.send()
    let listedOnline = try XCTUnwrap(workbench.hosts.hosts.first { $0.hostId == online.id })
    let listedOther = try XCTUnwrap(workbench.hosts.hosts.first { $0.hostId == other.id })
    XCTAssertEqual(Set(workbench.sessions(of: listedOnline).map(\.sessionId)), [1, 99], "the chat just made is listed")
    XCTAssertEqual(listedOnline.sessions.map(\.sessionId), [1], "the listing itself has not caught up")
    XCTAssertEqual(workbench.sessions(of: listedOther).map(\.sessionId), [5], "other Macs are as listed")
  }

  func testAMacWithoutChatsStillLandsOnABlankOneAndNoMacMeansNothingToOpen() async throws {
    let world = PhoneWorld([Mac("Empty", online: true)])
    try await world.start()
    XCTAssertTrue(world.workbench.isDrafting)
    XCTAssertEqual(world.made.count, 1)
    let none = PhoneWorld([])
    try await none.start()
    XCTAssertNil(none.workbench.selection)
    XCTAssertTrue(none.made.isEmpty)
  }

  func testOpeningAnotherMacClosesTheFirstAndSameMacJustSwitchesSession() async throws {
    let a = Mac("A", online: true, sessions: [1, 2])
    let b = Mac("B", online: false, sessions: [5])
    let world = PhoneWorld([a, b])
    try await world.start()
    let workbench = world.workbench!
    let first = try XCTUnwrap(workbench.current)

    workbench.select(session: 2)
    XCTAssertEqual(workbench.selection?.session, 2)
    XCTAssertTrue(workbench.current === first, "the same Mac stays open")
    XCTAssertEqual(first.selectedSessionID, 2)
    let channel = try await world.transport.channel()
    try await eventually { first.historyStates[2] == .loaded(records: 0, hasOlder: false) }

    workbench.select(host: b.id, session: 5)
    XCTAssertFalse(workbench.current === first)
    XCTAssertEqual(workbench.current?.hostLabel, "B")
    try await eventually { channel.closes(of: 2) == 1 }
    try await eventually { workbench.current?.historyStates[5] == .loaded(records: 0, hasOlder: false) }
    XCTAssertEqual(world.made.count, 2)
    XCTAssertEqual(world.transport.connects, 1, "one socket for every Mac")
  }

  func testAnUnknownMacIsNotOpenedAndClosingForgetsEverything() async throws {
    let a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a])
    try await world.start()
    let workbench = world.workbench!
    workbench.select(host: UUID(), session: 1)
    XCTAssertEqual(workbench.selection?.host, a.id, "nothing changed")
    workbench.close()
    XCTAssertNil(workbench.selection)
    XCTAssertNil(workbench.current)
  }

  // MARK: - Following the account

  func testTheAccountsChangesReachTheOpenMac() async throws {
    var a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a])
    try await world.start()
    let workbench = world.workbench!
    workbench.select(session: 1)
    let channel = try await world.transport.channel()
    try await eventually { workbench.current?.historyStates[1] != nil && workbench.current?.historyStates[1] != .loading }

    channel.notify("axo.client.sessions", Wire.sessionsNotice(host: a.id, [
      Wire.session(host: a.id, id: 1, name: "Renamed", status: "working", createdAt: 1),
      Wire.session(host: a.id, id: 2, name: "Two", createdAt: 2),
    ]))
    try await eventually { workbench.current?.sessions.map(\.displayName) == ["Renamed", "Two"] }
    XCTAssertEqual(workbench.current?.chats[1]?.activity, .working)

    channel.notify("axo.client.session.records", Wire.recordsNotice(1, [said(1, "hi", role: "assistant")]))
    try await eventually { workbench.current?.chats[1]?.messages.map(\.text) == ["hi"] }
    try await eventually { channel.acks(of: 1) == [1] }

    channel.notify("axo.client.session.progress", Wire.progressNotice(1, slot: "question", #"{"kind":"input","title":"Name?"}"#))
    try await eventually { workbench.current?.chat(1).transcript?.question?.title == "Name?" }

    a.online = false
    channel.notify("axo.client.hosts", #"{"hosts":[\#(a.hostJSON)]}"#)
    try await eventually { workbench.current?.status == .offline }
  }

  func testAgentPickerUsesOnlyTheSelectedHostsRunnableAgents() async throws {
    let a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a], answers: false)
    try await world.start()
    let phone = world.workbench!
    phone.select(host: a.id, session: nil)
    let channel = try await world.transport.channel()
    let loading = Task { await phone.refreshAvailableCodingAgents() }
    let request = try await channel.nextRequest("axo.remote.agents.list")
    channel.reply(to: request.id, result: #"{"agents":["codex"]}"#)
    await loading.value
    XCTAssertEqual(phone.availableCodingAgents, [.codex])
    XCTAssertEqual(phone.newChatAgent, .codex)

    let empty = Task { await phone.refreshAvailableCodingAgents(force: true) }
    let next = try await channel.nextRequest("axo.remote.agents.list")
    channel.reply(to: next.id, result: #"{"agents":[]}"#)
    await empty.value
    phone.setDraft("hello", for: phone.selection!)
    XCTAssertEqual(phone.availableCodingAgents, [])
    XCTAssertFalse(phone.canSendDraft)
  }

  func testAgentDiscoveryRetriesTransientFailuresWithoutAnExplicitRetryOrChangingTheDraft() async throws {
    let a = Mac("A", online: true)
    let world = PhoneWorld([a], answers: false)
    try await world.start()
    let phone = world.workbench!
    phone.agentCatalogRetryDelays = [.milliseconds(1)]
    let destination = try XCTUnwrap(phone.selection)
    phone.setDraft("Keep this message", for: destination)
    let channel = try await world.transport.channel()
    let loading = Task { await phone.refreshAvailableCodingAgents() }
    let first = try await channel.nextRequest("axo.remote.agents.list")
    channel.reply(to: first.id, error: -32005, message: "Host connecting")
    let second = try await channel.nextRequest("axo.remote.agents.list")
    channel.reply(to: second.id, result: #"{"agents":["pi"]}"#)
    await loading.value
    XCTAssertEqual(phone.availableCodingAgents, [.pi])
    XCTAssertEqual(phone.draft(for: destination), "Keep this message")
    XCTAssertEqual(channel.requestsSent(for: "axo.remote.agents.list"), 2)
    XCTAssertTrue(world.creations.places.isEmpty)
    XCTAssertTrue(world.creations.prompts.isEmpty)
  }

  func testAgentChecksCoalesceSurviveAWaiterCancellationAndReuseFreshResults() async throws {
    let world = PhoneWorld([Mac("A", online: true)], answers: false)
    try await world.start()
    let phone = world.workbench!
    let channel = try await world.transport.channel()
    let first = Task { await phone.refreshAvailableCodingAgents() }
    let request = try await channel.nextRequest("axo.remote.agents.list")
    let second = Task { await phone.refreshAvailableCodingAgents() }
    first.cancel()
    channel.reply(to: request.id, result: #"{"agents":["pi"]}"#)
    await first.value
    await second.value
    XCTAssertEqual(phone.availableCodingAgents, [.pi])
    await phone.refreshAvailableCodingAgents()
    XCTAssertEqual(channel.requestsSent(for: "axo.remote.agents.list"), 1)
  }

  func testChangingHostCancelsDiscoveryAndLateResultsCannotReplaceTheNewCatalog() async throws {
    let a = Mac("A", online: true), b = Mac("B", online: true)
    let world = PhoneWorld([a, b], answers: false)
    try await world.start()
    let phone = world.workbench!
    phone.select(host: a.id, session: nil)
    let channel = try await world.transport.channel()
    let old = Task { await phone.refreshAvailableCodingAgents() }
    let oldRequest = try await channel.nextRequest("axo.remote.agents.list")
    phone.chooseHost(b.id)
    let current = Task { await phone.refreshAvailableCodingAgents() }
    let newRequest = try await channel.nextRequest("axo.remote.agents.list")
    channel.reply(to: newRequest.id, result: #"{"agents":["codex"]}"#)
    await current.value
    channel.reply(to: oldRequest.id, result: #"{"agents":["pi"]}"#)
    await old.value
    XCTAssertEqual(phone.availableCodingAgents, [.codex])
    XCTAssertEqual(phone.newChatAgent, .codex)
  }

  func testUnsupportedHostIsNotRetriedAndShowsAnActionableUpdateState() async throws {
    let world = PhoneWorld([Mac("A", online: true)], answers: false)
    try await world.start()
    let phone = world.workbench!
    let channel = try await world.transport.channel()
    let loading = Task { await phone.refreshAvailableCodingAgents() }
    let request = try await channel.nextRequest("axo.remote.agents.list")
    channel.reply(to: request.id, error: -32601, message: "Method not found")
    await loading.value
    XCTAssertEqual(phone.agentCatalogState, .updateRequired)
    XCTAssertNil(phone.availableCodingAgents)
    XCTAssertEqual(channel.requestsSent(for: "axo.remote.agents.list"), 1)
  }

  // MARK: - What the agents ask (RFD0029)

  func testRequestsBelongToOneHostAndExpireWithoutAnotherServerMessage() async throws {
    let mac = Mac("Studio", online: true, sessions: [1])
    let world = PhoneWorld([mac], answers: false)
    try await world.start()
    let phone = try XCTUnwrap(world.workbench)
    let channel = try await world.transport.channel()
    let now = Int64(Date.now.timeIntervalSince1970 * 1000)
    let id = UUID().uuidString.lowercased()
    let session = (1 as SessionID).rawValue
    let ask = #"{"hostId":"\#(mac.id.uuidString.lowercased())","elicitation":{"id":"\#(id)","sessionId":"\#(session)","kind":"confirm","message":"Deploy?","createdAt":\#(now),"expiresAt":\#(now + 550)}}"#
    channel.notify("axo.elicitation.requested", ask)
    try await eventually { phone.pending(in: 1, on: mac.id).count == 1 }
    XCTAssertTrue(phone.pending(in: 1, on: UUID()).isEmpty)
    let entry = try XCTUnwrap(ChatMenu.recent(hosts: phone.hosts.hosts, sessionsOf: phone.sessions(of:)).first)
    XCTAssertTrue(phone.activity(of: entry).needsAttention)
    try await eventually { phone.pendingQuestions.isEmpty }
    XCTAssertFalse(phone.activity(of: entry).needsAttention)
    XCTAssertEqual(phone.questions.first?.id, id, "The feed still owns acknowledgement of expired questions")
  }

  func testWhatAMacAsksShowsInItsChatUntilSettledAndOnlyOneAnswerGoes() async throws {
    let a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a], answers: false)
    try await world.start()
    let workbench = world.workbench!
    let channel = try await world.transport.channel()
    let id = "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f5a"
    let asked = #"{"hostId":"\#(a.id.uuidString.lowercased())","elicitation":{"id":"\#(id)","sessionId":"\#((1 as SessionID).rawValue)","kind":"confirm","message":"Delete the branch?","createdAt":1,"expiresAt":2}}"#
    channel.notify("axo.elicitation.requested", asked)
    channel.notify("axo.elicitation.requested", asked)
    try await eventually { workbench.questions(in: 1).map(\.elicitation.message) == ["Delete the branch?"] }
    XCTAssertEqual(workbench.questions.count, 1)
    XCTAssertTrue(workbench.questions(in: 2).isEmpty)

    let answering = Task { await workbench.answer(id, .accept) }
    let request = try await channel.nextRequest("axo.elicitation.resolve")
    XCTAssertEqual(request.params["elicitationId"] as? String, id)
    XCTAssertEqual(request.params["action"] as? String, "accept")
    XCTAssertEqual(request.hostID, a.id.uuidString.lowercased())
    XCTAssertNil(request.params["device"], "a signed-in client does not need device enrollment")
    XCTAssertEqual(workbench.questions.first?.answering, .accept)
    await workbench.answer(id, .decline)
    channel.reply(to: request.id, result: #"{"resolved":true}"#)
    await answering.value
    XCTAssertFalse(channel.hasRequest, "a second answer never goes")

    // The card goes when the Mac says so, wherever the answer came from.
    XCTAssertEqual(workbench.questions.count, 1)
    channel.notify("axo.elicitation.resolved", #"{"hostId":"\#(a.id.uuidString.lowercased())","id":"\#(id)","sessionId":"\#((1 as SessionID).rawValue)","action":"accept"}"#)
    try await eventually { workbench.questions.isEmpty }
  }

  func testAFormsValuesLeaveSealedWithoutEnrollmentOrKeyConfirmation() async throws {
    let a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a], answers: false)
    try await world.start()
    let workbench = world.workbench!
    let channel = try await world.transport.channel()
    let key = P256.KeyAgreement.PrivateKey().publicKey.x963Representation.base64EncodedString()
    let id = "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f60"
    channel.notify("axo.elicitation.requested",
      #"{"hostId":"\#(a.id.uuidString.lowercased())","elicitation":{"id":"\#(id)","sessionId":"\#((1 as SessionID).rawValue)","kind":"input","askedBy":"computerUse","message":"Fill Password in Safari.","input":{"app":"Safari","window":"Sign in","origin":"https://github.com","fields":[{"id":"f0","label":"Password","kind":"password"}],"key":"\#(key)"},"createdAt":1,"expiresAt":2}}"#)
    try await eventually { workbench.questions.count == 1 }
    let answering = Task { await workbench.answer(id, .accept, values: ["f0": "fixture-password"]) }
    let request = try await channel.nextRequest("axo.elicitation.resolve")
    let sealed = request.params["sealed"] as? [String: Any]
    XCTAssertNotNil(sealed?["enc"] as? String)
    XCTAssertNotNil(sealed?["ciphertext"] as? String)
    XCTAssertNil(request.params["device"], "account authentication is enough; no signing key is accessed")
    XCTAssertFalse("\(request.params)".contains("fixture-password"))
    channel.reply(to: request.id, result: #"{"resolved":true}"#)
    await answering.value
  }

  func testAnMCPFormForwardsStructuredContentOnAccept() async throws {
    let a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a], answers: false)
    try await world.start()
    let workbench = world.workbench!
    let channel = try await world.transport.channel()
    let id = "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f61"
    channel.notify("axo.elicitation.requested",
      #"{"hostId":"\#(a.id.uuidString.lowercased())","elicitation":{"id":"\#(id)","sessionId":"\#((1 as SessionID).rawValue)","kind":"form","askedBy":"agent","title":"Quick check","message":"Pick a device.","form":{"requestedSchema":{"type":"object","properties":{"device":{"type":"string","enum":["ios","web"]},"ready":{"type":"boolean"}},"required":["device"]}},"createdAt":1,"expiresAt":2}}"#)
    try await eventually { workbench.questions.count == 1 }
    XCTAssertEqual(workbench.questions.first?.elicitation.kind, .form)
    XCTAssertNotNil(workbench.questions.first?.elicitation.form)
    let answering = Task {
      await workbench.answer(id, .accept, content: ["device": .string("ios"), "ready": .bool(true)])
    }
    let request = try await channel.nextRequest("axo.elicitation.resolve")
    XCTAssertEqual(request.params["action"] as? String, "accept")
    let content = request.params["content"] as? [String: Any]
    XCTAssertEqual(content?["device"] as? String, "ios")
    XCTAssertEqual(content?["ready"] as? Bool, true)
    channel.reply(to: request.id, result: #"{"resolved":true}"#)
    await answering.value
  }

  func testAnAnswerThatCameTooLateRemovesTheCard() async throws {
    let a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a], answers: false)
    try await world.start()
    let workbench = world.workbench!
    let channel = try await world.transport.channel()
    let id = "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f5b"
    channel.notify("axo.elicitation.requested", #"{"hostId":"\#(a.id.uuidString.lowercased())","elicitation":{"id":"\#(id)","sessionId":"\#((1 as SessionID).rawValue)","kind":"confirm","message":"Go?","createdAt":1,"expiresAt":2}}"#)
    try await eventually { workbench.questions.count == 1 }
    let answering = Task { await workbench.answer(id, .accept) }
    let request = try await channel.nextRequest("axo.elicitation.resolve")
    channel.reply(to: request.id, error: -32011, message: "Already answered, or no longer asked")
    await answering.value
    XCTAssertTrue(workbench.questions.isEmpty)
  }

  func testAnArchivedChatLeavesTheList() async throws {
    let a = Mac("A", online: true, sessions: [1, 2])
    let world = PhoneWorld([a])
    try await world.start()
    let channel = try await world.transport.channel()
    channel.notify("axo.client.sessions", Wire.sessionsNotice(host: a.id, [Wire.session(host: a.id, id: 2, name: "Two", archived: true)]))
    try await eventually { world.workbench.hosts.hosts.first?.sessions.map(\.sessionId) == [1] }
  }

  func testAMacThatLeftTheAccountCloses() async throws {
    let a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a])
    try await world.start()
    XCTAssertNotNil(world.workbench.current)
    let channel = try await world.transport.channel()
    channel.notify("axo.client.hosts", #"{"hosts":[]}"#)
    try await eventually { world.workbench.current == nil }
  }

  func testAMacThatComesBackAsANewRunIsOpenedAfreshOnTheSameChat() async throws {
    var a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a])
    try await world.start()
    let workbench = world.workbench!
    workbench.select(session: 1)
    let old = try XCTUnwrap(workbench.current)
    a.generation = UUID()
    let channel = try await world.transport.channel()
    channel.notify("axo.client.hosts", #"{"hosts":[\#(a.hostJSON)]}"#)
    try await eventually { workbench.current?.reference.hostGeneration == a.generation }
    XCTAssertFalse(workbench.current === old)
    XCTAssertEqual(workbench.selection?.session, 1)
  }

  func testRefreshListsAMacPairedAMomentAgo() async throws {
    let a = Mac("A", online: true)
    let world = PhoneWorld([a])
    try await world.start()
    let laptop = Mac("Laptop", online: true)
    world.transport.listing = Mac.listing([a, laptop])
    await world.workbench.refresh()
    XCTAssertEqual(Set(world.workbench.hosts.hosts.map(\.label)), ["A", "Laptop"])
  }

  func testADroppedSocketReconnectsAndTheOpenChatReadsOnFromWhatItHolds() async throws {
    let a = Mac("A", online: true, sessions: [1])
    let world = PhoneWorld([a], answers: false)
    try await world.start()
    let workbench = world.workbench!
    workbench.select(session: 1)
    let first = try await world.transport.channel(number: 1)
    let open = try await first.nextRequest("axo.client.session.open")
    first.reply(to: open.id, result: Wire.opened(epoch: 3, [said(4, "q")]))
    try await eventually { workbench.current?.chats[1]?.messages.count == 1 }

    first.close()
    let second = try await world.transport.channel(number: 2)
    try await eventually { workbench.link == .connected }
    let reopen = try await second.nextRequest("axo.client.session.open")
    XCTAssertEqual(reopen.method, "axo.client.session.open")
    XCTAssertEqual((reopen.params["have"] as? [String: Any])?["cursor"] as? Int, 4)
    second.reply(to: reopen.id, result: Wire.opened(epoch: 3, [said(5, "missed", role: "assistant")]))
    try await eventually { workbench.current?.chats[1]?.messages.map(\.text) == ["q", "missed"] }
    workbench.stop()
  }

  func testTheBackgroundLetsTheSocketGoAndTheForegroundComesBack() async throws {
    let world = PhoneWorld([Mac("A", online: true)])
    try await world.start()
    let workbench = world.workbench!
    try await eventually { workbench.current != nil }
    workbench.suspend()
    XCTAssertEqual(workbench.link, .suspended)
    XCTAssertEqual(workbench.current?.link, .suspended)
    try await Task.sleep(for: .milliseconds(50))
    XCTAssertEqual(world.transport.connects, 1, "no reconnecting in the background")
    XCTAssertEqual(workbench.link, .suspended, "letting go on purpose is not a loss")

    await workbench.resume()
    try await eventually { workbench.link == .connected }
    XCTAssertEqual(world.transport.connects, 2)
    workbench.stop()
  }

  func testBackgroundingDuringProjectReadDoesNotReportFailureOrReopenTheSocket() async throws {
    let world = PhoneWorld([Mac("A", online: true)])
    try await world.start(answerProjectLists: false)
    let workbench = world.workbench!
    defer { workbench.stop() }
    let first = try await world.transport.channel(number: 1)
    _ = try await first.nextRequest("axo.client.projects.v4")

    // One read is waiting for a reply and a second one is scheduled by the pull.
    await workbench.refresh()
    workbench.suspend()
    try await Task.sleep(for: .milliseconds(50))
    XCTAssertEqual(world.transport.connects, 1)
    XCTAssertNil(workbench.projects.error)

    await workbench.resume()
    let second = try await world.transport.channel(number: 2)
    let read = try await second.nextRequest("axo.client.projects.v4")
    second.reply(to: read.id, result: #"{"revision":1,"projects":[]}"#)
    try await eventually { workbench.projects.revision == 1 }
    XCTAssertEqual(world.transport.connects, 2)
    XCTAssertEqual(workbench.link, .connected)
  }

  func testImmediateResumeStillGetsAFreshConnection() async throws {
    let world = PhoneWorld([Mac("A", online: true)])
    try await world.start()
    let workbench = world.workbench!
    defer { workbench.stop() }
    for index in 2...5 {
      workbench.suspend()
      await workbench.resume()
      try await eventually { workbench.link == .connected }
      XCTAssertEqual(world.transport.connects, index)
    }
  }

  func testBecomingActiveWithoutHavingBeenAwayDoesNothing() async throws {
    let world = PhoneWorld([Mac("A", online: true)])
    try await world.start()
    await world.workbench.resume()
    try await Task.sleep(for: .milliseconds(30))
    XCTAssertEqual(world.transport.connects, 1)
  }

  func testARefusedSocketSignsThePhoneOut() async throws {
    let world = PhoneWorld([Mac("A", online: true)])
    world.transport.refuse(RelayError.signInRequired)
    await world.workbench.start()
    XCTAssertEqual(world.account.state, .signedOut)
  }

  // MARK: - Attachments (RFD0030)

  func testAPhotoUploadsAtOnceAndTheMessageWaitsForItThenCarriesIt() async throws {
    let studio = Mac("Studio", online: true, sessions: [3])
    let gate = AsyncGate()
    let world = PhoneWorld([studio], uploadAsset: { data, name, mimeType in
      await gate.wait()
      return Attachment(asset: "sha256:" + String(repeating: "ab", count: 32), name: name, mimeType: mimeType, size: data.size)
    })
    try await world.start()
    let workbench = world.workbench!
    workbench.select(session: 3)
    workbench.attach([(data: Data("jpeg".utf8), name: "IMG/0001.jpg", mimeType: "image/jpeg", thumbnail: nil)])
    let selection = try XCTUnwrap(workbench.selection)
    XCTAssertEqual(workbench.attachments(for: selection).map(\.name), ["IMG_0001.jpg"], "a slash never reaches the account")
    XCTAssertFalse(workbench.canSendDraft, "not while the photo is on its way")
    let refused = await workbench.send()
    XCTAssertEqual(refused, .failed)
    await gate.open()
    try await eventually { workbench.canSendDraft }
    let sent = await workbench.send()
    XCTAssertEqual(sent, .sent)
    try await eventually { world.creations.attached.count == 1 }
    XCTAssertEqual(world.creations.attached, [["IMG_0001.jpg"]])
    XCTAssertEqual(world.creations.prompts, [""], "a photo alone is a message")
    XCTAssertTrue(workbench.attachments(for: selection).isEmpty)
  }

  func testAFailedUploadHoldsTheMessageUntilItIsTakenOut() async throws {
    let studio = Mac("Studio", online: true, sessions: [3])
    let world = PhoneWorld([studio], uploadAsset: { _, _, _ in
      throw AccountRequestRefusal(status: 413, message: "The account's assets are full")
    })
    try await world.start()
    let workbench = world.workbench!
    workbench.select(session: 3)
    try type("see attached", in: workbench)
    workbench.attach([(data: Data("x".utf8), name: "a.bin", mimeType: "application/octet-stream", thumbnail: nil)])
    let selection = try XCTUnwrap(workbench.selection)
    try await eventually { workbench.attachments(for: selection).first?.state == .failed("The account's assets are full") }
    XCTAssertFalse(workbench.canSendDraft)
    workbench.detach(try XCTUnwrap(workbench.attachments(for: selection).first?.id))
    XCTAssertTrue(workbench.canSendDraft)
  }

  func testAtMostEightFilesGoInOneMessage() async throws {
    let studio = Mac("Studio", online: true, sessions: [3])
    let world = PhoneWorld([studio], uploadAsset: { data, name, mimeType in
      Attachment(asset: "sha256:" + String(repeating: "cd", count: 32), name: name, mimeType: mimeType, size: data.size)
    })
    try await world.start()
    let workbench = world.workbench!
    workbench.select(session: 3)
    workbench.attach((0..<10).map { (data: Data("\($0)".utf8), name: "\($0).txt", mimeType: "text/plain", thumbnail: nil) })
    XCTAssertEqual(workbench.attachments(for: try XCTUnwrap(workbench.selection)).count, 8)
  }

  func testAttachmentLinesAreShortInTheTranscript() {
    let hex = String(repeating: "ab", count: 32)
    let said = """
      what is in these?

      [Attached image: board.png at /Users/leo/.axo/assets/\(hex)/board.png axo-asset:sha256:\(hex)]

      [Attached file: invoice (final).pdf (application/pdf, 3.0 MB) at /x/invoice (final).pdf axo-asset:sha256:\(hex)]
      """
    XCTAssertEqual(ChatTranscript.attachmentsShown(said), "what is in these?\n\n📎 invoice (final).pdf")
    XCTAssertEqual(Attachment.safeName(".."), "file")
    XCTAssertEqual(Attachment.storedType("image/svg+xml"), "application/octet-stream")
    XCTAssertEqual(Attachment.storedType("text/plain; charset=utf-8"), "text/plain")
  }
}

/// Holds an upload until the test lets it finish.
actor AsyncGate {
  private var opened = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func wait() async {
    if opened { return }
    await withCheckedContinuation { waiters.append($0) }
  }

  func open() {
    opened = true
    for waiter in waiters { waiter.resume() }
    waiters = []
  }
}
