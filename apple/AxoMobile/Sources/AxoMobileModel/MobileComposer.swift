import AxoClient
import AxoProtocol
import Foundation
import Observation

extension AccountFeed {
  /// A feed without account queue support must leave the draft untouched.
  public func queue(_ request: AccountQueueRequest) async throws -> AccountQueueSnapshot {
    throw AxoClientError.serverRejected(code: -32601, message: "The account queue is unavailable.")
  }
}

@MainActor
@Observable
public final class MobileComposer {
  private var skills: [PhoneWorkbench.Selection: String] = [:]
  /// A destination may not exist yet during the first account/host listing.
  public var unaddressedDraft = ""
  /// Carry first-responder intent when a provisional conversation binds its real session.
  public var editorFocused = false
  var stagedSubmission: ComposerSubmission?
  /// Project schema adaptation belongs to the workspace; composer precedence is independently testable.
  public var projectDefaultModel: (AccountProject, Bool) -> DraftProjectModelDefault? = { _, _ in nil }
  private struct ModelScope: Hashable {
    let host: RemoteHostRef
    let agent: CodingAgent
  }
  private var manualModels: Set<ModelScope> = []

  func hasManualModel(on host: RemoteHostRef, agent: CodingAgent) -> Bool {
    manualModels.contains(ModelScope(host: host, agent: agent))
  }

  func markManualModel(on host: RemoteHostRef, agent: CodingAgent) {
    manualModels.insert(ModelScope(host: host, agent: agent))
  }
  private var active: FollowUpQueue?
  private let preference: String?
  public var queueWhenBusy: Bool {
    didSet { if let preference { UserDefaults.standard.set(queueWhenBusy, forKey: preference) } }
  }

  public init(accountID: UUID? = nil) {
    preference = accountID.map { "axo.queueWhenBusy." + $0.uuidString.lowercased() }
    queueWhenBusy = preference.map { UserDefaults.standard.bool(forKey: $0) } ?? false
  }

  public func skill(for destination: PhoneWorkbench.Selection) -> String? { skills[destination] }

  public func choose(_ skill: String?, for destination: PhoneWorkbench.Selection, text: String) {
    skills[destination] = skill.flatMap { SkillMentions.mentions($0, in: text) ? $0 : nil }
  }

  func draftChanged(_ text: String, for destination: PhoneWorkbench.Selection) {
    if let skill = skills[destination], !SkillMentions.mentions(skill, in: text) { skills[destination] = nil }
  }

  func queue(for destination: PhoneWorkbench.Selection?) -> FollowUpQueue? {
    guard let destination, let active,
      active.host == destination.host, active.session == destination.session else { return nil }
    return active
  }

  /// Fuzzy-search models across ID, name, provider label and provider, ranked best-first.
  public static func matchingModels(_ models: [PiModel], query: String) -> [PiModel] {
    let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
    guard !words.isEmpty else { return models }
    var ranked: [(model: PiModel, score: Double, index: Int)] = []
    ranked.reserveCapacity(models.count)
    for (index, model) in models.enumerated() {
      let id = model.id.lowercased()
      let name = model.name.lowercased()
      let providerLabel = (model.providerLabel ?? DraftModelChoice.providerName(model.provider)).lowercased()
      let provider = model.provider.lowercased()
      let fields = [id, name, providerLabel, provider]
      let crossFields = [
        providerLabel.isEmpty ? "" : "\(providerLabel) \(id)",
        provider.isEmpty ? "" : "\(provider) \(id)",
        providerLabel.isEmpty || name == id ? "" : "\(providerLabel) \(name)",
      ]
      var total = 0.0
      var matched = true
      for word in words {
        guard let score = fuzzyMatchToken(word, fields: fields, crossFields: crossFields) else {
          matched = false
          break
        }
        total += score
      }
      if matched { ranked.append((model, total, index)) }
    }
    ranked.sort { lhs, rhs in
      if lhs.score != rhs.score { return lhs.score < rhs.score }
      return lhs.index < rhs.index
    }
    return ranked.map(\.model)
  }

  private static func isWordBoundary(_ scalar: Character) -> Bool {
    scalar.isWhitespace || "-_./:@·".contains(scalar)
  }

  private static func normalizeSeparators(_ value: String) -> String {
    value.replacingOccurrences(of: ".", with: "-").replacingOccurrences(of: "_", with: "-")
  }

  private static func scoreFuzzyPositions(_ text: [Character], _ positions: [Int]) -> Double {
    var score = 0.0
    var last = -1
    var consecutive = 0
    for pos in positions {
      if last == pos - 1 {
        consecutive += 1
        score -= Double(consecutive * 5)
      } else {
        consecutive = 0
        if last >= 0 { score += Double((pos - last - 1) * 2) }
      }
      if pos == 0 || isWordBoundary(text[pos - 1]) { score -= 10 }
      score += Double(pos) * 0.1
      last = pos
    }
    return score
  }

  private static func fuzzyMatchText(_ query: [Character], _ text: [Character]) -> Double? {
    if query.isEmpty { return 0 }
    if query.count > text.count { return nil }

    var greedy: [Int] = []
    greedy.reserveCapacity(query.count)
    var cursor = 0
    for ch in query {
      guard let found = text[cursor...].firstIndex(of: ch) else { return nil }
      greedy.append(found)
      cursor = found + 1
    }
    var best = scoreFuzzyPositions(text, greedy)

    // Also try subsequence alignments starting at any word-boundary match of query[0].
    for start in 0 ..< text.count where text[start] == query[0] {
      if start > 0 && !isWordBoundary(text[start - 1]) { continue }
      var positions = [start]
      positions.reserveCapacity(query.count)
      var nextCursor = start + 1
      var ok = true
      for q in 1 ..< query.count {
        guard nextCursor < text.count, let found = text[nextCursor...].firstIndex(of: query[q]) else {
          ok = false
          break
        }
        positions.append(found)
        nextCursor = found + 1
      }
      if !ok { break }
      best = min(best, scoreFuzzyPositions(text, positions))
    }

    // Contiguous substring occurrences always beat scattered subsequences.
    let limit = text.count - query.count
    if limit >= 0 {
      for start in 0 ... limit where text[start] == query[0] {
        var same = true
        for k in 1 ..< query.count where text[start + k] != query[k] {
          same = false
          break
        }
        if same {
          let contiguous = Array(start ..< (start + query.count))
          best = min(best, scoreFuzzyPositions(text, contiguous) - 12)
        }
      }
    }

    // Reject accidental scattered single-letter coincidences (e.g. "opus" across "anthr[o][p]ic/cla[u]de-[s]onnet").
    if query.count >= 3 && best > 4 { return nil }
    if query == text { best -= 100 }
    return best
  }

  private static func swappedAlphaNumeric(_ token: String) -> String? {
    let chars = Array(token)
    guard !chars.isEmpty else { return nil }
    let firstIsLetter = chars[0].isASCII && chars[0].isLetter
    let firstIsDigit = chars[0].isASCII && chars[0].isNumber
    guard firstIsLetter || firstIsDigit else { return nil }
    var split = 0
    while split < chars.count && (firstIsLetter ? (chars[split].isASCII && chars[split].isLetter) : (chars[split].isASCII && chars[split].isNumber)) {
      split += 1
    }
    guard split > 0, split < chars.count else { return nil }
    for ch in chars[split...] {
      let valid = firstIsLetter ? (ch.isASCII && ch.isNumber) : (ch.isASCII && ch.isLetter)
      if !valid { return nil }
    }
    return String(chars[split...]) + String(chars[..<split])
  }

  private static func fuzzyMatchToken(_ token: String, fields: [String], crossFields: [String]) -> Double? {
    let tokenChars = Array(token)
    let normalizedToken = normalizeSeparators(token)
    let normalizedTokenChars = Array(normalizedToken)
    let swappedChars = swappedAlphaNumeric(token).map(Array.init)

    func scoreCandidate(_ candidate: String, penalty: Double) -> Double? {
      var best: Double?
      if let direct = fuzzyMatchText(tokenChars, Array(candidate)) {
        best = direct + penalty
      }
      let normCandidate = normalizeSeparators(candidate)
      if normalizedToken != token || normCandidate != candidate {
        if let sep = fuzzyMatchText(normalizedTokenChars, Array(normCandidate)) {
          let adjusted = sep + penalty + 1
          best = best.map { min($0, adjusted) } ?? adjusted
        }
      }
      if best == nil, let swappedChars {
        if let swap = fuzzyMatchText(swappedChars, Array(normCandidate)) {
          best = swap + penalty + 5
        }
      }
      return best
    }

    var best: Double?
    for field in fields where !field.isEmpty {
      if let score = scoreCandidate(field, penalty: 0) {
        best = best.map { min($0, score) } ?? score
      }
    }
    if best == nil {
      for joined in crossFields where !joined.isEmpty {
        if let score = scoreCandidate(joined, penalty: 4) {
          best = best.map { min($0, score) } ?? score
        }
      }
    }
    return best
  }

  /// Cloud first, then reachable computers. Offline destinations remain visible but disabled.
  public static func hostChoices(_ hosts: [RemoteHost]) -> [RemoteHost] {
    hosts.sorted {
      if $0.isCloud != $1.isCloud { return $0.isCloud }
      if $0.status != $1.status { return $0.status == .online }
      return $0.label.localizedStandardCompare($1.label) == .orderedAscending
    }
  }

  public static func projectChoices(_ projects: [AccountProject], query: String, activeID: UUID?) -> [AccountProject] {
    projects.filter { !$0.archived && (query.isEmpty || $0.name.localizedCaseInsensitiveContains(query)) }
      .sorted {
        let first = $0.pinned || $0.id == activeID
        let second = $1.pinned || $1.id == activeID
        if first != second { return first }
        return $0.name.localizedStandardCompare($1.name) == .orderedAscending
      }
  }

  func open(_ destination: PhoneWorkbench.Selection, using feed: any AccountFeed) -> FollowUpQueue? {
    if let existing = queue(for: destination) { return existing }
    guard let session = destination.session else { active = nil; return nil }
    let queue = FollowUpQueue(host: destination.host, session: session, feed: feed)
    active = queue
    return queue
  }

  func queueChanged(_ change: AccountQueueChange, using feed: any AccountFeed) async {
    guard let active, active.host == change.hostId, active.session == change.sessionId else { return }
    await active.changed(to: change.revision)
  }
}

/// One queue for the open host and session. A late reply can only update its own queue.
@MainActor
@Observable
public final class FollowUpQueue {
  public let host: UUID
  public let session: SessionID
  private let feed: any AccountFeed
  public private(set) var snapshot: AccountQueueSnapshot?
  public private(set) var failure: String?
  public private(set) var saving = false
  private var revision = 0
  private var read = 0

  init(host: UUID, session: SessionID, feed: any AccountFeed) {
    self.host = host
    self.session = session
    self.feed = feed
  }

  private func accept(_ next: AccountQueueSnapshot) {
    guard next.revision >= revision else { return }
    revision = next.revision
    snapshot = next
  }

  func changed(to revision: Int) async {
    guard revision > self.revision else { return }
    self.revision = revision
    await refresh()
  }

  public func refresh() async {
    read += 1
    let token = read
    do {
      let next = try await feed.queue(.init(hostId: host, sessionId: session))
      accept(next)
      if token == read && !saving { failure = nil }
    } catch AxoClientError.serverRejected(-32601, _) {
      // Older relays can still display and send regular messages.
    } catch {
      guard !Task.isCancelled, token == read, !saving else { return }
      failure = "Couldn’t load queued messages."
    }
  }

  public var current: Bool { snapshot?.revision == revision }

  @discardableResult
  public func change(_ action: AccountQueueRequest.Action, id: String, revision: Int) async -> Bool {
    guard !saving, current, self.revision == revision else {
      failure = "The queue changed. Check it and try again."
      return false
    }
    saving = true
    failure = nil
    defer { saving = false }
    do {
      let result = try await feed.queue(.init(hostId: host, sessionId: session, id: id, revision: revision, action: action))
      accept(result)
      return true
    } catch {
      await refresh()
      if case .enqueue = action, snapshot?.items.contains(where: { $0.id == id }) == true { return true }
      if case AxoClientError.serverRejected(-32009, _) = error {
        failure = "The queue changed. Check it and try again."
      } else {
        failure = "Couldn’t confirm the change. Check the queue and conversation before retrying."
      }
      return false
    }
  }

  /// A queued item with no movable neighbor cannot be dragged past an edit or a send.
  public static func draggable(_ index: Int, in items: [AccountQueueItem]) -> Bool {
    guard items.indices.contains(index), items[index].mutable else { return false }
    return (index > 0 && items[index - 1].mutable) || (index + 1 < items.count && items[index + 1].mutable)
  }

  /// A drop on a lower row places the dragged item after it. Held items cannot be crossed.
  public static func move(_ id: String, onto target: String, in items: [AccountQueueItem]) -> AccountQueueRequest.Action? {
    guard let start = items.firstIndex(where: { $0.id == id }), let end = items.firstIndex(where: { $0.id == target }),
      start != end, items[min(start, end)...max(start, end)].allSatisfy(\.mutable)
    else { return nil }
    let before = start < end ? end + 1 : end
    return .move(beforeId: before < items.count ? items[before].id : nil)
  }

  public static func validEdit(_ text: String, item: AccountQueueItem) -> Bool {
    let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return (!value.isEmpty || !item.attachments.isEmpty)
      && SkillMentions.prompt(value, skill: item.skill).utf8.count <= 16_000
  }
}

/// User content and execution choices are frozen at the tap. Only the recovery address and
/// project-wrapped first-message text are established when creation binds a real session.
@MainActor
final class ComposerSubmission {
  let source: PhoneWorkbench.Selection
  let host: RemoteHostRef
  let navigation: Int
  let credential: UUID
  let accountID: UUID?
  let text: String
  let files: [PhoneWorkbench.DraftAttachment]
  let skill: String?
  let model: DraftModelChoice?
  let agent: CodingAgent
  let project: AccountProject?
  var destination: PhoneWorkbench.Selection
  var recoveryText: String

  init(source: PhoneWorkbench.Selection, host: RemoteHostRef, navigation: Int, credential: UUID, accountID: UUID?,
    text: String, files: [PhoneWorkbench.DraftAttachment], skill: String?, model: DraftModelChoice?,
    agent: CodingAgent, project: AccountProject?) {
    self.source = source
    self.host = host
    self.navigation = navigation
    self.credential = credential
    self.accountID = accountID
    self.text = text
    self.files = files
    self.skill = skill
    self.model = model
    self.agent = agent
    self.project = project
    destination = source
    recoveryText = text
  }
}

extension PhoneWorkbench {
  public func adoptUnaddressedDraft() {
    guard let selection, draft(for: selection).isEmpty, !composer.unaddressedDraft.isEmpty else { return }
    setDraft(composer.unaddressedDraft, for: selection)
    composer.unaddressedDraft = ""
  }

  public var showsNewSessionShelf: Bool { isDrafting && !isAssistant }

  /// Filing changes intent, never creates or sends. Preserve text, uploads, skills and dictation.
  @discardableResult
  public func chooseDraftProject(_ id: UUID?, voice: VoicePrompt? = nil) -> Bool {
    guard showsNewSessionShelf, !isSending, let source = selection, source.projectID != id else { return false }
    if let id, projects.project(id)?.archived != false { return false }
    let destination = Selection(host: source.host, session: nil, projectID: id)
    // Do not overwrite another saved draft when switching back into its project.
    guard draft(for: destination).isEmpty, attachments(for: destination).isEmpty else {
      current?.report("This project already has a draft. Open it before moving this message.")
      return false
    }
    voice?.retargetNewChat(from: source, to: destination)
    transferBranchDraft(from: source, to: destination)
    select(host: source.host, session: nil, projectID: id)
    return true
  }

  public func draftProjectModel(for destination: Selection) -> DraftProjectModelDefault? {
    guard destination.session == nil, destination.assistant != true,
      let project = projects.draftProject(for: destination),
      let host = hosts.host(destination.host),
      !composer.hasManualModel(on: host.reference, agent: newChatAgent) else { return nil }
    return composer.projectDefaultModel(project, destination.coordinator == true)
  }

  /// An explicit harness choice must not be silently replaced by a project's harness on Send.
  public func chooseDraftAgent(_ agent: CodingAgent, voice: VoicePrompt? = nil) {
    guard showsNewSessionShelf, !isSending, let current else { return }
    chooseAgent(agent, voice: voice)
    composer.markManualModel(on: current.reference, agent: agent)
  }

  /// Run before showing draft controls and again synchronously at Send admission.
  public func applyDraftProjectAgent(voice: VoicePrompt? = nil) {
    guard !isSending, let destination = selection, let defaults = draftProjectModel(for: destination),
      newChatAgent != defaults.agent else { return }
    chooseAgent(defaults.agent, voice: voice)
  }

  public var followUps: FollowUpQueue? { composer.queue(for: selection) }

  public func refreshQueue() async {
    guard link == .connected, let selection else { return }
    await composer.open(selection, using: feed)?.refresh()
  }

  public var defaultDelivery: PromptDelivery {
    guard composer.queueWhenBusy, let session = selection?.session, let current else { return .interrupt }
    let status = current.selectedSession?.status
    let busy = status == .working || status == .needsAttention || current.chat(session).feed.working
      || followUps?.snapshot?.items.isEmpty == false
    return busy ? .followUp : .interrupt
  }

  /// Suggestions for an uncreated chat come from a recent Pi on this exact host.
  /// Always re-read the actual destination's commands before delivering.
  public var skillSource: SessionID? {
    guard let current, let selection, current.reference.hostId == selection.host else { return nil }
    if let session = selection.session {
      let agent = current.selectedSession?.agent
      return agent == nil || agent == .pi ? session : nil
    }
    guard newChatAgent == .pi else { return nil }
    return current.sessions.filter {
      ($0.agent == .pi || ($0.agent == nil && $0.pi != nil)) &&
        ($0.status == .ready || $0.status == .working || $0.status == .needsAttention)
    }.max { ($0.lastMessageAt ?? 0) < ($1.lastMessageAt ?? 0) }?.sessionId
  }

  func deliverDraft(
    _ text: String, attachments: [Attachment], delivery: PromptDelivery,
    to selection: Selection, skill: String?, with workbench: HostWorkbenchModel
  ) async -> HostWorkbenchModel.PromptOutcome {
    let visit = navigationRevision, credential = agentDiscoveryRevision
    guard let session = selection.session else { return .notSent }
    func onDestination() -> Bool {
      !Task.isCancelled && navigationRevision == visit && agentDiscoveryRevision == credential
        && self.selection == selection && current === workbench
        && workbench.selectedSessionID == session && workbench.reference.hostId == selection.host
    }
    guard onDestination() else { return .notSent }
    let prompt = SkillMentions.prompt(text, skill: skill)
    if skill != nil || delivery == .followUp, prompt.utf8.count > 16_000 {
      workbench.report("This message is too long. Shorten it and try again.")
      return .notSent
    }
    if let skill {
      do {
        var commands = [PiCommand]()
        for delay in [0, 200, 500, 1000, 1500] {
          if delay > 0 { try await Task.sleep(for: .milliseconds(delay)) }
          guard onDestination(), skillSource == session else { return .notSent }
          commands = try await workbench.freshSkillCommands(in: session)
          if !commands.isEmpty || workbench.selectedSession?.status != .starting { break }
        }
        guard onDestination() else { return .notSent }
        guard SkillMentions.matching(commands, query: skill).contains(where: { SkillMentions.skillName($0) == skill }) else {
          workbench.report("Pi doesn’t list $\(skill) here. Pick another skill or remove it to send as text.")
          return .notSent
        }
      } catch {
        if onDestination() { workbench.report("Couldn’t verify $\(skill). Your message wasn’t sent.") }
        return .notSent
      }
    }
    if delivery == .followUp {
      guard let queue = composer.open(selection, using: feed) else { return .notSent }
      if !queue.current { await queue.refresh() }
      guard onDestination() else { return .notSent }
      guard queue.current, let snapshot = queue.snapshot else {
        workbench.report("The message queue is unavailable. Your draft is saved.")
        return .notSent
      }
      let id = UUID().uuidString.lowercased()
      let accepted = await queue.change(.enqueue(text: text, skill: skill, attachments: attachments), id: id, revision: snapshot.revision)
      return accepted ? .accepted : .notSent
    }
    return await workbench.sendPrompt(prompt, attachments: attachments, delivery: delivery)
  }
}
