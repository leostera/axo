import AxoClient
import AxoProtocol
import Foundation
import Observation

/// The account's socket, as the phone needs it (`AccountConnection`; a stand-in in tests).
public protocol AccountFeed: ChatFeed {
  var events: AsyncStream<AccountEvent> { get }
  var connectionLost: AsyncStream<Void> { get }
  func availableCodingAgents(on host: RemoteHostRef) async throws -> [CodingAgent]
  func planSessionFork(from snapshot: SessionForkSnapshot, to host: RemoteHostRef) async throws -> SessionForkPlan
  func forkSession(from snapshot: SessionForkSnapshot, to host: RemoteHostRef, requestID: UUID, folder: String?, agent: CodingAgent?) async throws -> RemoteSession
  func connect() async throws
  func disconnect() async
  func refresh() async throws -> ClientHello
  func projects(_ request: ProjectRequest) async throws -> ProjectSnapshot
  func assistant(_ request: AssistantRequest) async throws -> AssistantSnapshot
  func projectUsage(_ request: ProjectUsageRequest) async throws -> ProjectUsageResult
  func queue(_ request: AccountQueueRequest) async throws -> AccountQueueSnapshot
  func branches(_ request: BranchRequest) async throws -> BranchSnapshot
  func renameHost(_ host: UUID, to name: String) async throws -> String
  func resolveElicitation(
    _ id: String, on host: UUID, action: ElicitationAnswer, device: DeviceProof?, sealed: SealedInput?,
    content: [String: JSONValue]?) async throws
}

/// What a Mac's agent asks the person (RFD0029), until the Mac says it is settled.
public struct AskedQuestion: Identifiable, Equatable, Sendable {
  public let hostID: UUID
  public let elicitation: Elicitation
  /// This phone sent an answer and waits to hear it was taken.
  public internal(set) var answering: ElicitationAnswer?

  public var id: String { elicitation.id }
}

/// Work and a pending question are independent. Both may be true for one session.
public struct MobileSessionActivity: Equatable, Sendable {
  public let working: Bool
  public let needsAttention: Bool
  public let stopped: Bool

  public init(entry: ChatMenuEntry, pending: Bool, running: Bool) {
    let online = entry.host.status == .online
    stopped = online && entry.session.status == .unavailable
    needsAttention = pending || (online && entry.session.status == .needsAttention)
    working = online && !stopped && (entry.session.status == .working || entry.session.status == .starting || running)
  }
}

extension AccountFeed {
  public func assistant(_ request: AssistantRequest) async throws -> AssistantSnapshot {
    throw AxoClientError.serverRejected(code: -32601, message: "This server does not support Ask Axo.")
  }
}

extension AccountConnection: AccountFeed {}

/// Everything the phone shows: the account's Macs, and the one open Session on one of them.
///
/// One socket follows the whole account (RFD0018): every Mac and chat is listed and kept current,
/// and the chat on screen is open, so its records arrive as they are written. A Mac that is
/// offline can still be read (its conversations are in the cloud), it just cannot be typed into.
@MainActor
@Observable
public final class PhoneWorkbench {
  public struct Selection: Hashable, Codable, Sendable {
    public let host: UUID
    public let session: SessionID?

    public let projectID: UUID?
    public let coordinator: Bool?
    public let assistant: Bool?

    public init(host: UUID, session: SessionID?, projectID: UUID? = nil, coordinator: Bool = false, assistant: Bool = false) {
      self.assistant = session == nil && assistant ? true : nil
      self.coordinator = session == nil && coordinator && projectID != nil ? true : nil
      self.projectID = session == nil ? projectID : nil
      self.host = host
      self.session = session
    }
  }

  public let hosts: HostsModel
  public let projects = MobileProjects()
  public let branches = MobileBranches()
  public private(set) var assistantSession: AssistantSession? {
    didSet {
      hosts.directory.excludeAssistant(assistantSession.map {
        ProjectSession(hostId: $0.hostId, sessionId: $0.sessionId)
      })
    }
  }
  public private(set) var assistantReady = false
  public private(set) var assistantFailure: String?
  @ObservationIgnored private var assistantRead = UUID()
  @ObservationIgnored private var creatingAssistant = false
  public let composer: MobileComposer
  public private(set) var selection: Selection?
  /// The open Mac, if any.
  public private(set) var current: HostWorkbenchModel?
  /// Whether the account's socket is up.
  public private(set) var link: HostWorkbenchModel.Link = .idle {
    didSet { current?.link = link }
  }

  /// What is typed in each chat's box, kept while other chats are open. A new chat's is keyed by
  /// its Mac with no Session.
  private var drafts: [Selection: String] = [:]
  @ObservationIgnored private let draftStore: DraftTextStore?
  @ObservationIgnored private let draftAccountID: UUID?
  @ObservationIgnored private var voiceCheckpoint: DraftTextStore.Checkpoint?
  public private(set) var draftStorageFailure: String?
  /// Preferences never cross host generations; pending initialization stays with its created chat.
  private struct CatalogScope: Hashable {
    let host: RemoteHostRef
    let agent: CodingAgent
  }
  private var draftModels: [CatalogScope: DraftModelChoice] = [:]
  private var initialModels: [Selection: DraftModelChoice] = [:]
  private struct DraftTarget: Hashable {
    let host: RemoteHostRef
    let place: NewChatPlace
    let projectID: UUID?
    let coordinator: Bool
    let agent: CodingAgent
  }
  /// The coding agent a new chat starts with (RFD0072); a Mac without it refuses the chat.
  public var newChatAgent: CodingAgent = .pi
  private var agentCatalog: [CodingAgent]?
  private var agentCatalogHost: RemoteHostRef?
  private var agentCatalogRequest = UUID()
  public enum AgentCatalogState: Equatable, Sendable { case checking, retrying, updateRequired }
  public private(set) var agentCatalogState: AgentCatalogState = .checking
  private var agentCatalogCredential: UUID?
  @ObservationIgnored private var agentCatalogLoadedAt: Date?
  @ObservationIgnored private var agentCatalogTask: Task<Void, Never>?
  @ObservationIgnored var agentCatalogRetryDelays: [Duration] = [.milliseconds(300), .seconds(1), .seconds(3), .seconds(10), .seconds(30)]

  public var availableCodingAgents: [CodingAgent]? {
    guard current?.reference == agentCatalogHost, account.credentialRevision == agentCatalogCredential else { return nil }
    return agentCatalog
  }

  public var agentDiscoveryRevision: UUID { account.credentialRevision }

  public func refreshAvailableCodingAgents(force: Bool = false, voice: VoicePrompt? = nil) async {
    guard !account.hasEndedSession, isDrafting, link == .connected, let target = current?.reference, current?.status == .online else {
      cancelAgentDiscovery()
      return
    }
    let credential = account.credentialRevision
    let sameScope = agentCatalogHost == target && agentCatalogCredential == credential
    if sameScope, let task = agentCatalogTask { await task.value; return }
    if sameScope, !force, agentCatalog != nil, let loaded = agentCatalogLoadedAt,
      Date().timeIntervalSince(loaded) < 30 { return }
    cancelAgentDiscovery()
    if !sameScope { agentCatalog = nil }
    agentCatalogHost = target
    agentCatalogCredential = credential
    agentCatalogState = .checking
    let request = agentCatalogRequest
    // Owned by the model: SwiftUI cancelling one waiter must not cancel the shared read.
    let task = Task { [weak self] in
      await self?.discoverAgents(on: target, credential: credential, request: request, voice: voice)
      if self?.agentCatalogRequest == request { self?.agentCatalogTask = nil }
    }
    agentCatalogTask = task
    await task.value
  }

  public func cancelAgentDiscovery() {
    agentCatalogRequest = UUID()
    agentCatalogTask?.cancel()
    agentCatalogTask = nil
  }

  private func discoverAgents(on target: RemoteHostRef, credential: UUID, request: UUID, voice: VoicePrompt?) async {
    func isCurrent() -> Bool {
      !Task.isCancelled && !account.hasEndedSession && isDrafting && link == .connected && current?.status == .online
        && current?.reference == target && agentCatalogRequest == request && account.credentialRevision == credential
    }
    var attempt = 0
    while isCurrent() {
      do {
        let agents = try await feed.availableCodingAgents(on: target)
        guard isCurrent() else { return }
        agentCatalog = CodingAgent.allCases.filter { agents.contains($0) }
        agentCatalogLoadedAt = .now
        agentCatalogState = .checking
        if !agents.contains(newChatAgent), let first = agentCatalog?.first {
          voice?.destinationOptionsChanged()
          newChatAgent = first
        }
        return
      } catch {
        guard isCurrent() else { return }
        if account.noteFailure(error) { return }
        if case AxoClientError.serverRejected(let code, _) = error, code == -32601 || code == -32602 {
          agentCatalogState = .updateRequired
          return
        }
        // This operation only reads availability. Never apply this retry policy to sends or answers.
        agentCatalogState = .retrying
        let delays = agentCatalogRetryDelays
        let delay = delays.isEmpty ? Duration.seconds(30) : delays[min(attempt, delays.count - 1)]
        attempt += 1
        do { try await Task.sleep(for: delay) } catch { return }
      }
    }
  }
  public func chooseAgent(_ agent: CodingAgent, voice: VoicePrompt? = nil) {
    guard !isAssistant, isDrafting, !isSending, newChatAgent != agent else { return }
    voice?.destinationOptionsChanged()
    newChatAgent = agent
  }

  private var preparedChats: [DraftTarget: RemoteSession] = [:]
  @ObservationIgnored private(set) var navigationRevision = 0

  public func modelChoice(for destination: Selection) -> DraftModelChoice? {
    if destination.session != nil { return initialModels[destination] }
    guard let host = hosts.host(destination.host) else { return nil }
    if let defaults = draftProjectModel(for: destination), defaults.agent == newChatAgent {
      return defaults.choice
    }
    return draftModels[CatalogScope(host: host.reference, agent: newChatAgent)]
  }

  /// Picking changes intent only. Even Retry requires an explicit Send, never an automatic prompt.
  public func chooseModel(_ model: PiModel?, thinkingLevel: ThinkingLevel? = nil, for destination: Selection,
    agent: CodingAgent? = nil) {
    guard !isSending, selection == destination, let current,
      destination.session != nil || agent == nil || agent == newChatAgent else { return }
    guard destination.session != nil || newChatAgent != .claudeCode || model == nil else { return }
    // Project defaults contain identity, not the catalog's advertised thinking levels.
    let models = destination.session.map { current.chat($0).models }
      ?? (current.draftModelsAgent == newChatAgent ? current.draftModels : nil)
    let model = model.map { intent in
      models?.first { $0.provider == intent.provider && $0.id == intent.id } ?? intent
    }
    let choice = model.flatMap { DraftModelChoice(model: $0, thinkingLevel: thinkingLevel) }
    guard model == nil || choice != nil else { return }
    if destination.session != nil {
      initialModels[destination] = choice
    } else {
      composer.markManualModel(on: current.reference, agent: newChatAgent)
      draftModels[CatalogScope(host: current.reference, agent: newChatAgent)] = choice
    }
  }
  /// What the Macs' agents ask now, oldest first (RFD0029).
  public private(set) var questions: [AskedQuestion] = [] {
    didSet { updatePendingQuestions() }
  }
  public private(set) var pendingQuestions: [AskedQuestion] = []
  @ObservationIgnored private var nextExpiry: Task<Void, Never>?

  // Keep the transport's unresolved list for acknowledgements. Invalidate all visible
  // badges and answer cards together, without polling every row on a timer.
  private func updatePendingQuestions() {
    nextExpiry?.cancel()
    let now = Date().timeIntervalSince1970 * 1_000
    pendingQuestions = questions.filter { Double($0.elicitation.expiresAt) > now }
    hosts.directory.setAsking(Set(pendingQuestions.map { ProjectSession(hostId: $0.hostID, sessionId: $0.elicitation.sessionId) }))
    guard let end = pendingQuestions.map({ $0.elicitation.expiresAt }).min() else { return }
    nextExpiry = Task { [weak self] in
      do { try await Task.sleep(for: .milliseconds(max(1, Double(end) - now))) } catch { return }
      self?.updatePendingQuestions()
    }
  }

  public func pending(in session: SessionID, on host: UUID?) -> [AskedQuestion] {
    pendingQuestions.filter { $0.hostID == host && $0.elicitation.sessionId == session }
  }

  public func activity(of entry: ChatMenuEntry) -> MobileSessionActivity {
    let id = entry.session.sessionId
    let running = current?.reference.hostId == entry.host.hostId && current?.isWorking(in: id) == true
    return MobileSessionActivity(entry: entry, pending: !pending(in: id, on: entry.host.hostId).isEmpty, running: running)
  }
  @ObservationIgnored private var settledQuestions: [String: Int64] = [:]
  public private(set) var notificationResolutionRevision = UUID()
  public var settledRequestIDs: Set<UUID> { Set(settledQuestions.keys.compactMap(UUID.init(uuidString:))) }
  private struct AnswerOperation {
    let destination: Selection
    let result: Task<Bool, Never>
  }
  @ObservationIgnored private var answersInFlight: [String: AnswerOperation] = [:]
  @ObservationIgnored private var protectedInteractions: Set<Selection> = []
  /// Why the last answer did not go, until the next one does.
  public private(set) var answerFailure: String?
  private var failedQuestion: String?

  public func failure(for question: AskedQuestion) -> String? {
    failedQuestion == question.id ? answerFailure : nil
  }
  /// A message is on its way; a second tap must not start a second chat.
  public private(set) var isSending = false
  /// The files in each chat's box (RFD0030), uploading or ready, kept like the words.
  private var draftFiles: [Selection: [DraftAttachment]] = [:]
  /// Keep the protected file and its reservation across retry batches until success or removal.
  @ObservationIgnored private var uploads: [UUID: DraftUpload] = [:]
  @ObservationIgnored var uploadRetryDelays: [Duration] = [.seconds(1), .seconds(3)]
  private struct DraftUpload: Sendable {
    let file: ProtectedDraftFile
    let name: String
    let mimeType: String
    var generation = UUID()
    var task: Task<Void, Never>?
  }
  /// Puts a file in the account's assets; what a prompt names it by.
  private let uploadAsset: @Sendable (ProtectedDraftFile, String, String) async throws -> Attachment

  let feed: any AccountFeed
  private let account: AccountSession
  private let startsWithAssistant: Bool
  private let makeWorkbench: @MainActor (RemoteHost) -> HostWorkbenchModel
  /// Pauses between reconnection attempts; tests make them short.
  private let reconnectDelays: [Duration]
  private var started = false
  private var eventTask: Task<Void, Never>?
  private var lossTask: Task<Void, Never>?
  private var reconnectTask: Task<Void, Never>?
  @ObservationIgnored private var disconnectTask: Task<Void, Never>?
  @ObservationIgnored private var socketReads: [UUID: Task<Void, Never>] = [:]

  public init(
    hosts: HostsModel, feed: any AccountFeed, account: AccountSession,
    draftStore: DraftTextStore? = nil,
    startsWithAssistant: Bool = false,
    reconnectDelays: [Duration] = [.milliseconds(500), .seconds(1), .seconds(2), .seconds(5), .seconds(15)],
    uploadAsset: @escaping @Sendable (ProtectedDraftFile, String, String) async throws -> Attachment = { _, _, _ in
      throw AxoClientError.invalidResponse("attachments are unavailable here")
    },
    makeWorkbench: @escaping @MainActor (RemoteHost) -> HostWorkbenchModel
  ) {
    self.uploadAsset = uploadAsset
    self.hosts = hosts
    projects.directory = hosts.directory
    self.feed = feed
    self.account = account
    self.startsWithAssistant = startsWithAssistant
    self.composer = MobileComposer(accountID: account.accountID)
    self.draftStore = draftStore
    self.draftAccountID = account.accountID
    if let draftStore {
      drafts = Dictionary(uniqueKeysWithValues: draftStore.restoredTexts().map { ($0.destination, $0.text) })
      draftStorageFailure = draftStore.failure
    }
    self.reconnectDelays = reconnectDelays
    self.makeWorkbench = makeWorkbench
    composer.projectDefaultModel = { project, coordinator in
      guard let config = coordinator ? project.coordinatorModel : project.sessionModel else { return nil }
      return DraftProjectModelDefault(agent: config.agent, choice: config.model.map {
        DraftModelChoice(projectModel: PiModelRef(provider: $0.provider, id: $0.id, name: $0.id),
          thinkingLevel: config.thinkingLevel)
      })
    }
  }

  deinit {
    for upload in uploads.values { upload.task?.cancel() }
  }

  /// Follows the account's socket, and lands on a new chat, ready to be typed into, on the first
  /// Mac that is online (or the first there is). A chat only comes to exist when its first message
  /// is sent.
  public func start() async {
    guard !started else { return }
    started = true
    let events = feed.events
    eventTask = Task { [weak self] in
      for await event in events {
        guard let self else { return }
        await self.apply(event)
      }
    }
    let losses = feed.connectionLost
    lossTask = Task { [weak self] in
      for await _ in losses {
        guard let self else { return }
        // What is still asked comes again with the next hello.
        self.questions.removeAll()
        if self.link == .connected { self.reconnect() }
      }
    }
    hosts.loading()
    do {
      try await feed.connect()
    } catch {
      guard started, !suspended else { return }
      if account.noteFailure(error) { return }
      hosts.failed(error.localizedDescription)
      reconnect()
    }
  }

  // MARK: - The account's socket

  /// Keep the event stream moving during reads, but retire them before disconnecting.
  /// Otherwise a delayed RPC can open a new socket while the app is in the background.
  private func readWhileConnected(_ read: @escaping @MainActor (PhoneWorkbench) async -> Void) {
    guard link == .connected else { return }
    let id = UUID()
    socketReads[id] = Task { [weak self] in
      guard let self else { return }
      defer { self.socketReads[id] = nil }
      guard !Task.isCancelled, self.link == .connected else { return }
      await read(self)
    }
  }

  private func cancelSocketReads() {
    for read in socketReads.values { read.cancel() }
    socketReads.removeAll()
  }

  private func apply(_ event: AccountEvent) async {
    switch event {
    case .hello(let listing) where suspended:
      // A call made on the way to the background connected again: take the news, let it go.
      hosts.adopt(listing)
      listingChanged()
      await feed.disconnect()
    case .hello(let listing):
      link = .connected
      reconnectTask?.cancel()
      reconnectTask = nil
      hosts.adopt(listing)
      listingChanged()
      if selection == nil {
        if startsWithAssistant, assistantHost != nil { openAssistant() } else { beginNewChat() }
      } else if (startsWithAssistant || isAssistant), assistantHost != nil {
        readWhileConnected { await $0.refreshAssistant() }
      }
      readWhileConnected { await $0.refreshProjects() }
      await current?.reconnected()
    case .assistantChanged:
      if startsWithAssistant || isAssistant { readWhileConnected { await $0.refreshAssistant() } }
    case .projectsChanged(let revision):
      if revision > (projects.revision ?? -1) {
        readWhileConnected { await $0.refreshProjects() }
      }
    case .branchesChanged(let host, let session):
      if selection == Selection(host: host, session: session) { readWhileConnected { await $0.refreshBranches() } }
    case .queueChanged(let host, let session, let revision):
      let change = AccountQueueChange(hostId: host, sessionId: session, revision: revision)
      readWhileConnected { await $0.composer.queueChanged(change, using: $0.feed) }
    case .hosts(let listed):
      hosts.update(hosts: listed)
      listingChanged()
    case .sessions(let host, let changed):
      for session in changed where session.status == .ready || session.status == .unavailable {
        let destination = Selection(host: host, session: session.sessionId)
        if !questions.contains(where: { $0.hostID == host && $0.elicitation.sessionId == session.sessionId })
          && !answersInFlight.values.contains(where: { $0.destination == destination }) {
          protectedInteractions.remove(destination)
        }
      }
      if current?.reference.hostId == host { current?.sessionsChanged(changed) }
      hosts.update(sessions: changed, of: host)
      if let selection, selection.host == host, let id = selection.session,
        changed.contains(where: { $0.sessionId == id && $0.metadata.archived }),
        current?.selectedSessionID == nil {
        navigateAfterRemoval(ProjectSession(hostId: host, sessionId: id))
      }
    case .records(let id, let epoch, let records, let cursor):
      if let current, current.holds(id) {
        current.receive(records: records, epoch: epoch, cursor: cursor, in: id)
      } else {
        await feed.acknowledge(id, cursor: cursor)
      }
    case .progress(let id, let slot, let snapshot):
      current?.receive(progress: slot, snapshot: snapshot, in: id)
    case .reset(let id, let epoch, let keep):
      current?.receive(resetTo: keep, epoch: epoch, in: id)
    case .elicitationRequested(let host, let elicitation):
      let now = Date().timeIntervalSince1970 * 1_000
      settledQuestions = settledQuestions.filter { Double($0.value) > now }
      guard settledQuestions[elicitation.id] == nil else { break }
      protectedInteractions.insert(Selection(host: host, session: elicitation.sessionId))
      if !questions.contains(where: { $0.id == elicitation.id }) {
        questions.append(AskedQuestion(hostID: host, elicitation: elicitation))
      }
    case .elicitationResolved(_, let id, _):
      settledQuestions[id] = questions.first(where: { $0.id == id })?.elicitation.expiresAt
        ?? Int64(Date().timeIntervalSince1970 * 1_000) + 600_000
      notificationResolutionRevision = UUID()
      questions.removeAll { $0.id == id }
    }
  }

  // MARK: - What the agents ask

  #if DEBUG
    /// For the simulator preview only: a question as if a Mac had asked it.
    public func askForPreview(_ elicitation: Elicitation, host: UUID) {
      if !questions.contains(where: { $0.id == elicitation.id }) {
        questions.append(AskedQuestion(hostID: host, elicitation: elicitation))
      }
    }
  #endif

  /// What the agent of `session` asks now.
  public func questions(in session: SessionID) -> [AskedQuestion] {
    questions.filter { $0.elicitation.sessionId == session }
  }

  /// Answers what a Mac's agent asks. The card stays until the Mac says it is settled; an answer
  /// that came too late (another device answered, or it expired) removes it.
  public func answer(
    _ id: String,
    _ action: ElicitationAnswer,
    values: [String: String]? = nil,
    content: [String: JSONValue]? = nil
  ) async {
    guard answersInFlight[id] == nil, let question = questions.first(where: { $0.id == id }),
      question.answering == nil else { return }
    let destination = Selection(host: question.hostID, session: question.elicitation.sessionId)
    protectedInteractions.insert(destination)
    let result = Task { await performAnswer(id, action, values: values, content: content) }
    answersInFlight[id] = AnswerOperation(destination: destination, result: result)
    _ = await result.value
    answersInFlight[id] = nil
  }

  private func performAnswer(
    _ id: String,
    _ action: ElicitationAnswer,
    values: [String: String]? = nil,
    content: [String: JSONValue]? = nil
  ) async -> Bool {
    guard let index = questions.firstIndex(where: { $0.id == id }), questions[index].answering == nil else { return false }
    let host = questions[index].hostID
    var sealed: SealedInput?
    if let input = questions[index].elicitation.input, action == .accept {
      // The authenticated account route supplies the host key (RFD0079).
      guard let values else { return false }
      do {
        sealed = try InputSeal.seal(values, to: input.key, requestID: id, origin: input.origin)
      } catch {
        failedQuestion = id
        answerFailure = "The values could not be encrypted for this Mac."
        return false
      }
    }
    if questions[index].elicitation.form != nil, action == .accept, content == nil {
      return false
    }
    questions[index].answering = action
    do {
      try await feed.resolveElicitation(
        id, on: host, action: action, device: nil, sealed: sealed,
        content: action == .accept ? content : nil)
      if failedQuestion == id { answerFailure = nil; failedQuestion = nil }
      return true
    } catch {
      if case AxoClientError.serverRejected(let code, _) = error, code == ElicitationError.notPending {
        questions.removeAll { $0.id == id }
        return true
      } else {
        if let again = questions.firstIndex(where: { $0.id == id }) { questions[again].answering = nil }
        failedQuestion = id
        answerFailure = error.localizedDescription
        return false
      }
    }
  }

  /// The listing moved: the open Mac takes its part, a Mac that came back as a new run is opened
  /// afresh, and a Mac that left the account closes.
  private func listingChanged() {
    guard let current, let selection else { return }
    guard let listed = hosts.host(current.reference.hostId) else {
      if hosts.phase == .loaded { close() }
      return
    }
    if listed.hostGeneration == current.reference.hostGeneration {
      current.adopt(listing: listed)
      if let id = selection.session, current.selectedSessionID == nil {
        navigateAfterRemoval(ProjectSession(hostId: selection.host, sessionId: id))
      }
    } else {
      // The Mac restarted: its commands must name the new run. Open it again, on the same chat.
      current.stop()
      self.current = nil
      select(host: selection.host, session: selection.session, projectID: selection.projectID, coordinator: selection.coordinator == true, assistant: selection.assistant == true)
    }
  }

  /// Connects again until it works, with growing pauses. The hello that follows lists what
  /// changed meanwhile, and the open chat reads on from what it holds.
  private func reconnect() {
    link = .reconnecting
    reconnectTask?.cancel()
    reconnectTask = Task { [weak self, feed, reconnectDelays] in
      var attempt = 0
      while !Task.isCancelled {
        do {
          try await feed.connect()
          return
        } catch is CancellationError {
          return
        } catch {
          if let self, self.account.noteFailure(error) { return }
          let delay = reconnectDelays[min(attempt, reconnectDelays.count - 1)]
          attempt += 1
          try? await Task.sleep(for: delay)
        }
      }
    }
  }

  /// The app is in the background and has let the socket go.
  private var suspended = false

  /// The app went to the background: let the socket go rather than have it die unnoticed.
  public func suspend() {
    guard started, !suspended else { return }
    suspended = true
    cancelAgentDiscovery()
    cancelSocketReads()
    reconnectTask?.cancel()
    reconnectTask = nil
    link = .suspended
    disconnectTask = Task { [feed] in await feed.disconnect() }
  }

  /// The app is active again (from the background, or just from a passing alert, which needs
  /// nothing): the socket connects again and its hello catches everything up.
  public func resume() async {
    guard suspended else { return }
    suspended = false
    // A quick return must not reuse the socket that suspend is still closing.
    let closing = disconnectTask
    await closing?.value
    guard started, !suspended, disconnectTask == closing else { return }
    disconnectTask = nil
    reconnect()
  }

  /// Lists the account's Macs and chats again now: for a Mac paired a moment ago, or a pull.
  public func refresh() async {
    do {
      hosts.adopt(try await feed.refresh())
      readWhileConnected { await $0.refreshProjects() }
      listingChanged()
      if selection == nil { beginNewChat() }
    } catch {
      account.noteFailure(error)
    }
  }

  /// Names a Mac for the whole account: the network's name for it is rarely what anyone calls it.
  /// An empty name goes back to that. Returns why it could not, or nil once it is saved.
  public func renameHost(_ hostID: UUID, to name: String) async -> String? {
    guard link == .connected else { return "Not connected; try again in a moment." }
    do {
      let label = try await feed.renameHost(hostID, to: name.trimmingCharacters(in: .whitespacesAndNewlines))
      hosts.renamed(hostID, to: label)
      listingChanged()
      return nil
    } catch {
      account.noteFailure(error)
      return "Could not rename the Mac: \(error.localizedDescription)"
    }
  }

  // MARK: - The account assistant

  public var assistantHost: RemoteHost? { CloudAssistant.host(in: hosts.metadata) }
  public var isAssistant: Bool {
    guard let selection else { return false }
    if selection.assistant == true { return true }
    guard let session = selection.session else { return false }
    return assistantSession == AssistantSession(hostId: selection.host, sessionId: session)
  }

  public var assistantNeedsProvider: Bool {
    guard isAssistant, let current, current.isCloud else { return false }
    let models = selection?.session.map { current.chat($0).models } ?? current.draftModels
    return current.cloudNeedsProvider || models?.isEmpty == true
  }

  /// Opening is navigation only. Only an explicit Send can claim/create the shared assistant.
  public func openAssistant() {
    guard let host = assistantHost else {
      assistantFailure = "Axo Cloud is unavailable. Reconnect and try again."
      return
    }
    newChatAgent = .pi
    assistantReady = false
    assistantFailure = nil
    select(host: host.hostId, session: nil, assistant: true)
    readWhileConnected { await $0.refreshAssistant() }
  }

  public func refreshAssistant() async {
    guard link == .connected, !creatingAssistant else { return }
    let read = UUID(), credential = account.credentialRevision
    assistantRead = read
    do {
      let snapshot = try await feed.assistant(.get)
      guard assistantRead == read, account.credentialRevision == credential, link == .connected else { return }
      let follow = isAssistant
      let destination = selection
      if let ref = snapshot.session, !hasAssistant(ref) {
        hosts.adopt(try await feed.refresh())
        listingChanged()
      }
      guard assistantRead == read, account.credentialRevision == credential, link == .connected else { return }
      assistantSession = snapshot.session
      assistantReady = true
      assistantFailure = nil
      guard follow, selection == destination else { return }
      if let ref = snapshot.session {
        try showAssistant(ref)
      } else if let host = assistantHost, selection?.assistant != true {
        // The server migrated the binding. The old physical conversation stays in history.
        select(host: host.hostId, session: nil, assistant: true)
      }
      await refreshCloudModels()
    } catch is CancellationError {
      return
    } catch {
      guard assistantRead == read, account.credentialRevision == credential else { return }
      account.noteFailure(error)
      assistantReady = false
      assistantFailure = error.localizedDescription
    }
  }

  private func hasAssistant(_ ref: AssistantSession) -> Bool {
    hosts.session(ref.sessionId, on: ref.hostId) != nil
  }

  private func showAssistant(_ ref: AssistantSession) throws {
    guard hasAssistant(ref) else { throw CloudAssistant.Failure.syncing }
    let destination = Selection(host: ref.hostId, session: ref.sessionId)
    if let source = selection, source.assistant == true, source != destination {
      // Never replace another device's/local unsent work while following a new binding.
      if !draft(for: source).isEmpty || !attachments(for: source).isEmpty {
        guard draft(for: destination).isEmpty, attachments(for: destination).isEmpty else {
          throw CloudAssistant.Failure.bindingChanged
        }
        setDraft(draft(for: source), for: destination)
        setDraft("", for: source)
        draftFiles[destination] = draftFiles[source]
        draftFiles[source] = nil
        composer.choose(composer.skill(for: source), for: destination, text: draft(for: destination))
      }
    }
    select(host: ref.hostId, session: ref.sessionId)
  }

  /// Settings dismissal and foreground return both reload the dynamic cloud catalog.
  public func refreshCloudModels() async {
    guard let current, current.isCloud, link == .connected else { return }
    if let session = selection?.session { await current.loadModels(in: session) }
    else { await current.loadDraftModels(for: .pi) }
    if !assistantNeedsProvider, assistantFailure == CloudAssistant.setupMessage { assistantFailure = nil }
  }

  private func startAssistant(_ submission: ComposerSubmission) async -> SendOutcome {
    let draft = submission.source
    guard let workbench = current, workbench.isCloud, draft.assistant == true,
      assistantReady, link == .connected, submissionIsCurrent(submission) else { return .failed }
    let revision = submission.navigation, credential = submission.credential
    let choice = submission.model
    creatingAssistant = true
    assistantRead = UUID()
    defer { creatingAssistant = false }
    do {
      let ref = try await CloudAssistant.prepare(request: { try await self.feed.assistant($0) }, create: {
        guard let id = await workbench.createChat(in: .home, agent: .pi) else {
          throw CloudAssistant.Failure.createFailed
        }
        return AssistantSession(hostId: draft.host, sessionId: id)
      }, checkCurrent: {
        guard self.navigationRevision == revision, self.selection == draft,
          self.account.credentialRevision == credential, self.link == .connected else { throw CancellationError() }
      })
      guard account.credentialRevision == credential else { return .failed }
      assistantSession = ref
      assistantReady = true
      guard navigationRevision == revision, selection == draft, current === workbench else { return .failed }
      if !hasAssistant(ref) {
        hosts.adopt(try await feed.refresh())
        listingChanged()
      }
      guard navigationRevision == revision, selection == draft, ref.hostId == assistantHost?.hostId else {
        throw CloudAssistant.Failure.bindingChanged
      }
      try showAssistant(ref)
      let destination = Selection(host: ref.hostId, session: ref.sessionId)
      initialModels[destination] = choice
      submission.destination = destination
      return await prompt(submission)
    } catch is CancellationError {
      return .failed
    } catch {
      account.noteFailure(error)
      let message = workbench.cloudNeedsProvider ? CloudAssistant.setupMessage : error.localizedDescription
      assistantFailure = message
      workbench.report(message)
      return .failed
    }
  }

  /// Whether the screen is on a new chat that does not exist yet.
  public var isDrafting: Bool { selection != nil && selection?.session == nil }

  /// Goes to a blank new chat on the open Mac (or the first online one). Nothing is created.
  public func beginNewChat(in projectID: UUID? = nil) {
    guard let host = newChatHost ?? hosts.metadata.first else { return }
    select(host: host.hostId, session: nil, projectID: projectID)
  }

  /// Leave execution admission behind without losing selection or drafts. Already-dispatched
  /// commands cannot be recalled; a pending create/configuration acknowledgment cannot send later.
  public func retirePendingSend() {
    navigationRevision += 1
  }

  /// A notification is navigation, never execution authority. Resolve only a listed conversation
  /// in the live account; a removed host/session must not silently select an unrelated chat.
  public func openNotification(_ route: RequestNotificationRoute) async -> Bool {
    let revision = account.credentialRevision
    guard let token = try? await account.tokens.sessionToken(), token.accountID == route.accountID,
      let session = SessionID(rawValue: route.sessionID.uuidString.lowercased()) else { return false }
    func destinationExists() -> Bool {
      guard let host = hosts.host(route.hostID) else { return false }
      return self.session(session, on: host.hostId) != nil
    }
    if !destinationExists() { await refresh() }
    guard account.credentialRevision == revision, destinationExists() else { return false }
    select(host: route.hostID, session: session)
    return true
  }

  public func select(host hostID: UUID, session: SessionID?, projectID: UUID? = nil, coordinator: Bool = false, assistant: Bool = false) {
    if session != nil || selection?.host != hostID { cancelAgentDiscovery() }
    guard let remote = hosts.host(hostID) else { return }
    if current?.reference.hostId != hostID {
      current?.stop()
      let workbench = makeWorkbench(remote)
      workbench.bind(to: hosts)
      workbench.link = link
      current = workbench
    }
    navigationRevision += 1
    selection = Selection(host: hostID, session: session, projectID: projectID, coordinator: coordinator, assistant: assistant)
    guard let workbench = current else { return }
    workbench.selectedSessionID = session
    if let session { Task { await workbench.follow(session) } } else { workbench.stop() }
  }

  /// Whether the person can choose the Mac the open chat starts on: it is a new chat, and there is
  /// more than one Mac to choose from.
  public var canChooseHost: Bool { isDrafting && !isAssistant && hosts.metadata.count > 1 }

  /// The Mac a new chat starts on, chosen by the message box: what is typed comes along, and the
  /// chat starts in that Mac's home folder. Only a new chat
  /// can move, and only to another Mac of the account that is online.
  public func chooseHost(_ hostID: UUID, voice: VoicePrompt? = nil) {
    guard !isAssistant, let draft = selection, draft.session == nil, draft.host != hostID,
      hosts.host(hostID)?.status == .online
    else { return }
    let destination = Selection(host: hostID, session: nil, projectID: draft.projectID, coordinator: draft.coordinator == true)
    voice?.retargetNewChat(from: draft, to: destination)
    let text = self.draft(for: draft)
    let files = attachments(for: draft)
    drafts[draft] = nil
    if !text.isEmpty { drafts[destination] = text }
    saveDraftTexts()
    draftFiles[draft] = nil
    select(host: hostID, session: nil, projectID: draft.projectID, coordinator: draft.coordinator == true)
    if !files.isEmpty { draftFiles[destination] = files }
    composer.choose(composer.skill(for: draft), for: destination, text: text)
    composer.draftChanged("", for: draft)
  }

  /// Freeze the cloud listing the person is about to confirm, not any subsequently arriving turn.
  public func performSessionAction(_ entry: ChatMenuEntry, archive: Bool) async -> String? {
    guard link == .connected, let host = hosts.host(entry.host.hostId), host.reference == entry.host.reference,
      host.status == .online, session(entry.session.sessionId, on: host.hostId) != nil else {
      return "This session is no longer available."
    }
    let target = current.flatMap { $0.reference == host.reference ? $0 : nil } ?? makeWorkbench(host)
    target.bind(to: hosts)
    target.link = link
    if archive {
      guard projects.project(of: entry.projectRef)?.coordinator != entry.projectRef else {
        return "Choose another coordinator in Projects before archiving this session."
      }
      await target.closeSession(entry.session.sessionId)
      if target.failure == nil {
        navigateAfterRemoval(entry.projectRef)
        await refresh()
      }
    } else {
      await target.restartPi(in: entry.session.sessionId)
    }
    return target.failure
  }

  /// A closed selected chat returns to its active project, never to an unrelated blank chat.
  /// The directory has already removed archived rows and indexes Needs you, Working A–Z, Idle.
  func navigateAfterRemoval(_ removed: ProjectSession) {
    guard selection?.host == removed.hostId, selection?.session == removed.sessionId else { return }
    guard let project = projects.project(of: removed), !project.archived else {
      beginNewChat()
      return
    }
    if let lead = project.coordinator, lead != removed,
      session(lead.sessionId, on: lead.hostId) != nil {
      select(host: lead.hostId, session: lead.sessionId)
      return
    }
    for group in SessionDirectory.WorkspaceGroup.allCases {
      if let next = hosts.directory.workspaceEntries(in: project.id, group: group, limit: 2)
        .first(where: { $0.projectRef != removed }) {
        select(host: next.host.hostId, session: next.session.sessionId)
        return
      }
    }
    beginNewChat(in: project.id)
  }

  public func forkSnapshot() throws -> SessionForkSnapshot {
    guard let selection, let id = selection.session,
      let source = session(id, on: selection.host)
    else { throw SessionForkError.selectionChanged }
    return try SessionForkSnapshot(source)
  }

  private struct ForkRoute: Hashable {
    let credential: UUID
    let source: Selection
    let target: RemoteHostRef
  }

  @ObservationIgnored private var forkAttempts: [ForkRoute: (SessionForkSnapshot, SessionForkAttempt)] = [:]
  @ObservationIgnored private var sendingForks: Set<UUID> = []

  private func forkRoute(from source: Selection, to target: RemoteHostRef) -> ForkRoute {
    ForkRoute(credential: account.credentialRevision, source: source, target: target)
  }

  public func pendingFork(to target: RemoteHostRef) -> (snapshot: SessionForkSnapshot, attempt: SessionForkAttempt)? {
    guard let selection else { return nil }
    return forkAttempts[forkRoute(from: selection, to: target)]
  }

  private func checkForkRoute(from snapshot: SessionForkSnapshot, to target: RemoteHostRef) throws {
    guard selection == Selection(host: snapshot.hostID, session: snapshot.sessionID) else {
      throw SessionForkError.selectionChanged
    }
    guard target.hostId != snapshot.hostID, hosts.host(target.hostId).map({ $0.reference == target && $0.status == .online }) == true else {
      throw SessionForkError.destinationUnavailable
    }
  }

  public func planSessionFork(from snapshot: SessionForkSnapshot, to target: RemoteHostRef) async throws -> SessionForkPlan {
    try checkForkRoute(from: snapshot, to: target)
    let credential = account.credentialRevision
    let plan = try await feed.planSessionFork(from: snapshot, to: target)
    guard account.credentialRevision == credential else { throw SessionForkError.selectionChanged }
    try checkForkRoute(from: snapshot, to: target)
    return plan
  }

  public func forkSession(
    from snapshot: SessionForkSnapshot, to target: RemoteHostRef, requestID: UUID, folder: String?, agent: CodingAgent? = nil
  ) async throws {
    try checkForkRoute(from: snapshot, to: target)
    let navigation = navigationRevision
    let credential = account.credentialRevision
    let route = forkRoute(from: Selection(host: snapshot.hostID, session: snapshot.sessionID), to: target)
    let attempt = SessionForkAttempt(id: requestID, folder: folder, agent: agent)
    guard forkAttempts[route].map({ $0.0 == snapshot && $0.1 == attempt }) != false,
      sendingForks.insert(requestID).inserted else { throw SessionForkError.pendingAttempt }
    defer { sendingForks.remove(requestID) }
    forkAttempts[route] = (snapshot, attempt)
    let child: RemoteSession
    do {
      child = try await feed.forkSession(from: snapshot, to: target, requestID: requestID, folder: folder, agent: agent)
    } catch {
      if SessionForkError.permitsNewAttempt(error) { forkAttempts[route] = nil }
      throw error
    }
    forkAttempts[route] = nil
    guard account.credentialRevision == credential else { return }
    hosts.registerFork(child)
    let parent = ProjectSession(hostId: snapshot.hostID, sessionId: snapshot.sessionID)
    if let owner = projects.project(of: parent), !owner.archived {
      let ref = ProjectSession(hostId: child.hostId, sessionId: child.sessionId)
      if !(await projects.fileNew(ref, in: owner, using: feed)) {
        current?.report("Fork created. Check its project in Sessions.")
      }
    }
    if navigationRevision == navigation {
      select(host: child.hostId, session: child.sessionId)
    }
  }

  /// The Mac a new chat goes to: the open one if it is online, else the first Mac that is.
  public var newChatHost: RemoteHost? {
    if let current, current.status == .online,
      let open = hosts.host(current.reference.hostId)
    {
      return open
    }
    return hosts.metadata.first { $0.status == .online }
  }

  // MARK: - Drafts and sending

  func transferBranchDraft(from source: Selection, to destination: Selection) {
    guard source != destination, draft(for: destination).isEmpty, attachments(for: destination).isEmpty else { return }
    let text = draft(for: source)
    drafts[destination] = drafts.removeValue(forKey: source)
    draftFiles[destination] = draftFiles.removeValue(forKey: source)
    composer.choose(composer.skill(for: source), for: destination, text: text)
    composer.draftChanged("", for: source)
    saveDraftTexts()
  }

  public func draft(for selection: Selection) -> String { drafts[selection] ?? "" }

  public func setDraft(_ text: String, for selection: Selection) {
    composer.draftChanged(text, for: selection)
    drafts[selection] = text.isEmpty ? nil : text
    saveDraftTexts()
  }

  /// Save partial recognition independently of a mounted composer. Cancel explicitly clears it.
  public func checkpointVoice(_ transcript: VoiceTranscript?) {
    if let transcript, let destination = transcript.destination {
      voiceCheckpoint = DraftTextStore.Checkpoint(id: transcript.id, destination: destination, text: transcript.text)
    } else {
      voiceCheckpoint = nil
    }
    saveDraftTexts()
  }

  /// The base draft and recording checkpoint change in one atomic snapshot, never two appends.
  public func keepVoiceTranscript(_ transcript: VoiceTranscript) {
    guard let destination = transcript.destination else { return }
    if voiceCheckpoint?.id == transcript.id { voiceCheckpoint = nil }
    drafts[destination] = transcript.appending(to: draft(for: destination))
    saveDraftTexts()
  }

  private func saveDraftTexts() {
    guard let draftStore, !account.hasEndedSession, account.accountID == draftAccountID else { return }
    draftStore.save(texts: drafts.map { DraftTextStore.Text(destination: $0.key, text: $0.value) }, voice: voiceCheckpoint)
    draftStorageFailure = draftStore.failure
  }

  /// A file in a chat's box: uploading to the account, ready to send, or refused.
  public struct DraftAttachment: Identifiable, Equatable, Sendable {
    public enum State: Equatable, Sendable {
      case uploading
      case ready(Attachment)
      case failed(String)
    }

    public let id: UUID
    public let name: String
    public let mimeType: String
    public let size: Int
    /// A small picture of it, for an image.
    public let thumbnail: Data?
    public fileprivate(set) var state: State
    fileprivate let retryable: Bool

    public var canRetry: Bool {
      if case .failed = state { return retryable }
      return false
    }
  }

  public func attachments(for selection: Selection) -> [DraftAttachment] { draftFiles[selection] ?? [] }

  /// Puts files in the open chat's box and uploads each to the account at once.
  public func attach(_ files: [(data: Data, name: String, mimeType: String, thumbnail: Data?)]) {
    attach(files.map { (DraftFile.stage($0.data), $0.name, $0.mimeType, $0.thumbnail) })
  }

  public typealias ImportedFile = (source: DraftFile, name: String, mimeType: String, thumbnail: Data?)

  public func attach(_ files: [ImportedFile]) {
    guard let selection else { return }
    let room = Attachment.maxPerPrompt - attachments(for: selection).count
    if files.count > room { current?.report("A message can carry at most \(Attachment.maxPerPrompt) files.") }
    for file in files.prefix(max(0, room)) {
      let id = UUID(), name = Attachment.safeName(file.name), mimeType = Attachment.storedType(file.mimeType)
      let size: Int, state: DraftAttachment.State
      switch file.source {
      case .failed(let bytes, let reason):
        size = bytes
        state = .failed(reason)
        current?.report(reason)
      case .staged(let source):
        size = source.size
        state = .uploading
        uploads[id] = DraftUpload(file: source, name: name, mimeType: mimeType)
      }
      let draft = DraftAttachment(id: id, name: name, mimeType: mimeType, size: size, thumbnail: file.thumbnail,
        state: state, retryable: uploads[id] != nil)
      draftFiles[selection, default: []].append(draft)
      startUpload(draft.id)
    }
  }

  /// Explicit retries start one new bounded batch, never a message or a reconnect outbox.
  public func retryUpload(_ id: UUID) {
    guard let selection, attachments(for: selection).contains(where: { $0.id == id && $0.canRetry }) else { return }
    startUpload(id)
  }

  private func attachmentLocation(_ id: UUID) -> (selection: Selection, index: Int)? {
    for (selection, files) in draftFiles {
      if let index = files.firstIndex(where: { $0.id == id }) { return (selection, index) }
    }
    return nil
  }

  private func startUpload(_ id: UUID) {
    guard var input = uploads[id], let location = attachmentLocation(id) else { return }
    input.task?.cancel()
    input.generation = UUID()
    let generation = input.generation
    let file = input.file, name = input.name, mimeType = input.mimeType
    let upload = uploadAsset, delays = uploadRetryDelays
    draftFiles[location.selection]?[location.index].state = .uploading
    input.task = Task { [weak self] in
      for attempt in 0...delays.count {
        guard self?.uploads[id]?.generation == generation else { return }
        do {
          if attempt > 0 { try await Task.sleep(for: delays[attempt - 1]) }
          try Task.checkCancellation()
          let attachment = try await upload(file, name, mimeType)
          try Task.checkCancellation()
          self?.finishUpload(id, generation: generation, state: .ready(attachment))
          return
        } catch is CancellationError {
          if !Task.isCancelled {
            self?.finishUpload(id, generation: generation, state: .failed("Upload interrupted. Tap to retry."))
          }
          return
        } catch {
          guard !Task.isCancelled else { return }
          if attempt < delays.count, Self.shouldRetryUpload(error) { continue }
          self?.finishUpload(id, generation: generation, state: .failed(error.localizedDescription))
          return
        }
      }
    }
    uploads[id] = input
  }

  nonisolated private static func shouldRetryUpload(_ error: Error) -> Bool {
    if let refusal = error as? AccountRequestRefusal {
      return refusal.status == 408 || (500...599).contains(refusal.status)
    }
    if let relay = error as? RelayError {
      switch relay {
      case .unreachable, .credentialUnavailable: return true
      case .httpStatus(let status): return status == 408 || (500...599).contains(status)
      case .signInRequired: return false
      }
    }
    if let client = error as? AxoClientError {
      switch client {
      case .connectionClosed, .connectionFailed, .requestTimedOut: return true
      default: return false
      }
    }
    if let error = error as? URLError {
      return [.timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed]
        .contains(error.code)
    }
    return false
  }

  private func finishUpload(_ id: UUID, generation: UUID, state: DraftAttachment.State) {
    guard uploads[id]?.generation == generation, let location = attachmentLocation(id) else { return }
    // Locate by attachment identity: choosing another host may have moved its draft while uploading.
    draftFiles[location.selection]?[location.index].state = state
    if case .ready = state { uploads.removeValue(forKey: id)?.file.remove() }
    else { uploads[id]?.task = nil }
  }

  /// Takes a file out of the open chat's box; an uploaded one stays in the account.
  public func detach(_ id: UUID) {
    guard let selection else { return }
    guard attachments(for: selection).contains(where: { $0.id == id }) else { return }
    uploads[id]?.task?.cancel()
    uploads.removeValue(forKey: id)?.file.remove()
    draftFiles[selection]?.removeAll { $0.id == id }
    if draftFiles[selection]?.isEmpty == true { draftFiles[selection] = nil }
  }

  /// Whether the open chat's box can go: words or files, and every file uploaded.
  public var canSendDraft: Bool {
    if isAssistant && (!assistantReady || assistantNeedsProvider) { return false }
    if isDrafting, let agents = availableCodingAgents, !agents.contains(newChatAgent) { return false }
    guard let selection else { return false }
    let files = attachments(for: selection)
    guard files.allSatisfy({ if case .ready = $0.state { true } else { false } }) else { return false }
    return !text(of: selection).isEmpty || !files.isEmpty
  }

  /// How sending went.
  public enum SendOutcome: Equatable, Sendable {
    /// The Mac took the message (for a new chat: the chat exists, is open, and took it).
    case sent
    /// Nothing was sent. The words return only if no new draft has taken their place.
    case failed
    /// The connection dropped while sending: the message may have arrived. It shows as
    /// uncertain in the chat and its words do not come back, so it is not sent twice by mistake.
    case uncertain
  }

  /// Sends what is typed in the open chat. On a new chat, the first message brings the chat into
  /// being in the Mac's home folder. The words leave the box as they go and come back if the
  /// Mac refuses them. `delivery` says when a working Pi takes it (RFD0033): by default it
  /// interrupts, so the agent answers it now.
  public func send(delivery: PromptDelivery = .interrupt) async -> SendOutcome {
    await sendSubmission(in: .home, delivery: delivery)
  }

  /// Starts the new chat in `place` with what is typed in it: how a chat starts somewhere other
  /// than the home folder.
  public func send(in place: NewChatPlace) async -> SendOutcome {
    guard let destination = composer.stagedSubmission?.source ?? selection,
      destination.session == nil else { return .failed }
    return await sendSubmission(in: place, delivery: .interrupt)
  }

  /// Called synchronously by the composer at the tap, before its async Send task can yield.
  /// Programmatic callers of send() take the same snapshot at admission.
  @discardableResult
  public func stageDraftForSend() -> Bool {
    guard !isSending, composer.stagedSubmission == nil, let selection, let current, canSendDraft else { return false }
    applyDraftProjectAgent()
    composer.stagedSubmission = ComposerSubmission(source: selection, host: current.reference,
      navigation: navigationRevision, credential: account.credentialRevision, accountID: account.accountID,
      text: text(of: selection), files: attachments(for: selection), skill: composer.skill(for: selection),
      model: modelChoice(for: selection), agent: newChatAgent, project: projects.draftProject(for: selection))
    isSending = true
    setDraft("", for: selection)
    draftFiles[selection] = nil
    return true
  }

  private func sendSubmission(in place: NewChatPlace, delivery: PromptDelivery) async -> SendOutcome {
    guard !isSending || composer.stagedSubmission != nil else { return .failed }
    if composer.stagedSubmission == nil, !stageDraftForSend() { return .failed }
    guard let submission = composer.stagedSubmission else { return .failed }
    composer.stagedSubmission = nil
    isSending = true
    defer { isSending = false }
    let outcome = await deliverSubmission(submission, in: place, delivery: delivery)
    if outcome == .failed { restoreSubmission(submission) }
    return outcome
  }

  private func submissionIsCurrent(_ submission: ComposerSubmission) -> Bool {
    !Task.isCancelled && selection == submission.source && navigationRevision == submission.navigation
      && current?.reference == submission.host && account.credentialRevision == submission.credential
  }

  private func restoreSubmission(_ submission: ComposerSubmission) {
    guard !account.hasEndedSession, account.accountID == submission.accountID else { return }
    let destination = submission.destination
    // A rejected first message never replaces or mixes into a newly composed message.
    guard draft(for: destination).isEmpty, attachments(for: destination).isEmpty else { return }
    setDraft(submission.recoveryText, for: destination)
    composer.choose(submission.skill, for: destination, text: submission.recoveryText)
    if !submission.files.isEmpty { draftFiles[destination] = submission.files }
  }

  private func deliverSubmission(_ submission: ComposerSubmission, in place: NewChatPlace,
    delivery: PromptDelivery) async -> SendOutcome {
    guard submissionIsCurrent(submission) else { return .failed }
    let destination = submission.source
    if destination.session == nil {
      if destination.assistant == true { return await startAssistant(submission) }
      return await startChat(in: place, submission: submission)
    }
    let answers = answersInFlight.values.filter { $0.destination == destination }.map(\.result)
    for answer in answers {
      guard await answer.value else { return .failed }
    }
    guard submissionIsCurrent(submission) else { return .failed }
    let protected = protectedInteractions.contains(destination)
      || questions.contains { $0.hostID == destination.host && $0.elicitation.sessionId == destination.session }
    let effective: PromptDelivery = delivery == .interrupt && protected ? .followUp : delivery
    return await prompt(submission, delivery: effective)
  }

  private func text(of selection: Selection) -> String {
    draft(for: selection).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func startChat(in place: NewChatPlace, submission: ComposerSubmission) async -> SendOutcome {
    let draft = submission.source
    guard let workbench = await openNewChatHost(for: draft), submissionIsCurrent(submission) else { return .failed }
    let agent = submission.agent
    if let agents = availableCodingAgents, !agents.contains(agent) {
      workbench.report("This project's coding agent is unavailable on this computer. Choose another agent or computer.")
      return .failed
    }
    let target = DraftTarget(host: workbench.reference, place: place, projectID: draft.projectID, coordinator: draft.coordinator == true, agent: agent)
    let original = submission.text
    let project = submission.project
    if target.coordinator && project?.coordinator != nil {
      workbench.report("A coordinator is already active. Open it from Projects.")
      return .failed
    }
    if draft.projectID != nil && (project == nil || projects.saving) {
      workbench.report("The project is unavailable. Check Projects before sending again.")
      return .failed
    }
    let choice = submission.model
    let id: SessionID
    if let prepared = preparedChats[target] {
      id = prepared.sessionId
      if workbench.session(id) == nil { workbench.update([prepared]) }
    } else {
      guard let created = await workbench.createChat(in: place, agent: agent) else { return .failed }
      preparedChats[target] = workbench.session(created)
      id = created
    }
    // Navigation, including A/B/A, retires this Send; keep any prepared chat for an explicit retry.
    guard submissionIsCurrent(submission), current === workbench else { return .failed }
    if let project {
      let ref = ProjectSession(hostId: draft.host, sessionId: id)
      guard await projects.fileNew(ref, in: project, using: feed, coordinator: target.coordinator) else {
        workbench.report(projects.error ?? "Check the project before sending again.")
        return .failed
      }
      guard submissionIsCurrent(submission), current === workbench else { return .failed }
    }
    let chat = Selection(host: draft.host, session: id)
    // A second message may already be in the editor. Move that draft, never the outgoing payload.
    if (!self.draft(for: draft).isEmpty || !attachments(for: draft).isEmpty)
      && (!self.draft(for: chat).isEmpty || !attachments(for: chat).isEmpty) {
      workbench.report("This session already has a draft. Your new message is still in the new-chat editor.")
      return .failed
    }
    transferBranchDraft(from: draft, to: chat)
    preparedChats[target] = nil
    initialModels[chat] = choice
    submission.destination = chat
    submission.recoveryText = project?.firstMessage(original, coordinator: target.coordinator) ?? original
    select(host: draft.host, session: id)
    return await prompt(submission, text: submission.recoveryText)
  }

  private func prompt(_ submission: ComposerSubmission, text: String? = nil,
    delivery: PromptDelivery = .interrupt) async -> SendOutcome {
    let destination = submission.destination
    guard let workbench = current, workbench.reference == submission.host, let session = destination.session,
      selection == destination, account.credentialRevision == submission.credential else { return .failed }
    let revision = navigationRevision
    if let choice = submission.model {
      guard await workbench.applyInitialModel(choice, in: session) else { return .failed }
      guard navigationRevision == revision, selection == destination, current === workbench,
        account.credentialRevision == submission.credential else { return .failed }
      initialModels[destination] = nil
    }
    let ready = submission.files.compactMap { if case .ready(let attachment) = $0.state { attachment } else { nil } }
    switch await deliverDraft(text ?? submission.text, attachments: ready, delivery: delivery, to: destination,
      skill: submission.skill, with: workbench) {
    case .accepted: return .sent
    case .uncertain: return .uncertain
    case .notSent: return .failed
    }
  }

  // MARK: - What the menu lists

  /// A Mac's Sessions as the menu should show them: the open Mac's include a chat just started
  /// there that the listing does not have yet.
  public func sessions(of host: RemoteHost) -> [RemoteSession] {
    if let current, current.reference.hostId == host.hostId { return current.sessions }
    return hosts.sessions(on: host.hostId)
  }

  public func session(_ id: SessionID, on host: UUID) -> RemoteSession? {
    if let current, current.reference.hostId == host { return current.session(id) }
    return hosts.session(id, on: host)
  }

  /// The Mac a new chat drafted on `draft.host` starts on: that one, which must be online.
  private func openNewChatHost(for draft: Selection) async -> HostWorkbenchModel? {
    guard let current, current.reference.hostId == draft.host else { return nil }
    guard current.status == .online else {
      current.report("\(current.hostLabel) is offline.")
      return nil
    }
    return current
  }

  /// Opens one of the open Mac's Sessions.
  public func select(session: SessionID) {
    guard let host = selection?.host else { return }
    select(host: host, session: session)
  }

  public func close() {
    cancelAgentDiscovery()
    current?.stop()
    current = nil
    navigationRevision += 1
    selection = nil
  }

  /// Stops following the account: the socket goes.
  public func stop() {
    cancelAgentDiscovery()
    cancelSocketReads()
    eventTask?.cancel()
    lossTask?.cancel()
    reconnectTask?.cancel()
    eventTask = nil
    lossTask = nil
    reconnectTask = nil
    started = false
    suspended = false
    link = .idle
    Task { [feed] in await feed.disconnect() }
  }
}

/// Where a new chat starts on its Mac.
public enum NewChatPlace: Equatable, Hashable, Sendable {
  /// The Mac's home folder: where a chat goes unless it is told otherwise.
  case home
  /// The folder of another of the Mac's chats.
  case beside(SessionID)
}
