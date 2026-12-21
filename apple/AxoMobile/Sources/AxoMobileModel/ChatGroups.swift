import AxoProtocol
import Foundation
import Observation

/// Active/Earlier are directory filters and the Watch's compact grouping. The iOS sidebar uses
/// SidebarSection instead: status is a marker within Sessions, not a separate navigation group.
/// Pins, seen marks and sorting preferences stay on this device.
public enum ChatGroup: Int, CaseIterable, Comparable, Sendable {
  /// Pinned chats, in the order they were pinned.
  case pinned
  /// Chats working, waiting on the person or active in the last few minutes.
  case active
  /// Everything else.
  case earlier

  public static func < (left: ChatGroup, right: ChatGroup) -> Bool { left.rawValue < right.rawValue }

  public var title: String {
    switch self {
    case .pinned: "Pinned"
    case .active: "Active"
    case .earlier: "Earlier"
    }
  }
}

public struct ChatGroupSection: Identifiable, Equatable, Sendable {
  public let group: ChatGroup
  public let chats: [ChatMenuEntry]
  public var id: ChatGroup { group }
}

/// Sidebar grouping is deliberately independent from Active/Earlier directory filters.
public enum SidebarGroup: String, Sendable {
  case pinned, sessions
  public var title: String { self == .pinned ? "Pinned" : "Sessions" }
}
public struct SidebarSection: Identifiable, Equatable, Sendable {
  public let group: SidebarGroup
  public let chats: [ChatMenuEntry]
  public var id: SidebarGroup { group }
}

// MARK: - Pins

/// Chats pinned to the top of the list, by Session id. A pin outlives its chat's absence, because
/// absence is often temporary (a Mac offline, a chat reopened); a pin whose chat is not listed does
/// nothing, and once there are `capacity` pins the oldest go.
public struct ChatPins: Equatable, Sendable {
  public static let capacity = 256
  /// Oldest pin first, without duplicates, at most `capacity`.
  public private(set) var ids: [SessionID] = []

  public init(_ ids: [SessionID] = []) {
    for id in ids where !self.ids.contains(id) { self.ids.append(id) }
    trim()
  }

  /// Pins as stored; entries that are not Session ids are dropped.
  public init(storedValue: [String]?) {
    self.init((storedValue ?? []).compactMap(SessionID.init(rawValue:)))
  }

  public var storedValue: [String] { ids.map(\.rawValue) }

  public func contains(_ id: SessionID) -> Bool { ids.contains(id) }

  /// Pins `id`, or unpins it if it is pinned.
  public mutating func toggle(_ id: SessionID) {
    if let index = ids.firstIndex(of: id) {
      ids.remove(at: index)
    } else {
      ids.append(id)
      trim()
    }
  }

  private mutating func trim() {
    if ids.count > Self.capacity { ids.removeFirst(ids.count - Self.capacity) }
  }
}

// MARK: - Seen

/// When this phone last saw each chat, so the list can tell which have activity nobody looked at.
/// A chat never marked counts as seen at `baseline`, when this phone started keeping track.
public struct ChatSeen: Equatable, Sendable {
  public static let capacity = 1024
  /// Unix seconds. Moves on when every chat is marked seen at once.
  public private(set) var baseline: Int64
  public private(set) var seenAt: [SessionID: Int64]

  public init(baseline: Int64, seenAt: [SessionID: Int64] = [:]) {
    self.baseline = baseline
    self.seenAt = seenAt
    trim()
  }

  public init(baseline: Int64, storedValue: [String: Any]?) {
    var marks: [SessionID: Int64] = [:]
    for (key, value) in storedValue ?? [:] {
      guard let id = SessionID(rawValue: key), let seconds = (value as? NSNumber)?.int64Value else { continue }
      marks[id] = seconds
    }
    self.init(baseline: baseline, seenAt: marks)
  }

  public var storedValue: [String: Int64] {
    Dictionary(uniqueKeysWithValues: seenAt.map { ($0.key.rawValue, $0.value) })
  }

  public func isUnseen(_ session: RemoteSession) -> Bool {
    ChatGrouping.lastActivity(of: session) > (seenAt[session.sessionId] ?? baseline)
  }

  /// Marks `session` seen at `now`, or at its last activity if later (a Mac's clock may run
  /// ahead). Returns whether anything changed.
  @discardableResult
  public mutating func markSeen(_ session: RemoteSession, now: Int64) -> Bool {
    markSeenChanges(session, now: now) != nil
  }

  /// Trimming can make an old chat unread again. Counters must update that row too.
  mutating func markSeenChanges(_ session: RemoteSession, now: Int64) -> Set<SessionID>? {
    let mark = max(now, ChatGrouping.lastActivity(of: session))
    guard isUnseen(session) || seenAt[session.sessionId] == nil else { return nil }
    guard (seenAt[session.sessionId] ?? .min) < mark else { return nil }
    seenAt[session.sessionId] = mark
    return trim().union([session.sessionId])
  }

  /// Marks every chat seen at `now`: the baseline moves to it, so chats on Macs not listed now
  /// are seen too, and only marks after it are kept. One of `sessions` active later (a Mac's clock
  /// may run ahead) is marked at its last activity. Returns whether anything changed.
  @discardableResult
  public mutating func markAllSeen(_ sessions: [RemoteSession], now: Int64) -> Bool {
    let before = self
    baseline = max(baseline, now)
    seenAt = seenAt.filter { $0.value > baseline }
    for session in sessions {
      let activity = ChatGrouping.lastActivity(of: session)
      if activity > (seenAt[session.sessionId] ?? baseline) { seenAt[session.sessionId] = activity }
    }
    trim()
    return self != before
  }

  @discardableResult
  private mutating func trim() -> Set<SessionID> {
    guard seenAt.count > Self.capacity else { return [] }
    let removed = seenAt.sorted(by: { $0.value < $1.value }).prefix(seenAt.count - Self.capacity).map(\.key)
    for id in removed { seenAt[id] = nil }
    return Set(removed)
  }
}

// MARK: - Settings

/// How rows are ordered within a group.
public enum ChatRowOrder: String, Codable, CaseIterable, Identifiable, Sendable {
  case pinned, name, created, activity
  public var id: String { rawValue }
  public var title: String {
    switch self {
    case .pinned: "Order pinned"
    case .name: "Name (A to Z)"
    case .created: "Newest first"
    case .activity: "Latest activity"
    }
  }
  public static let forPinned: [ChatRowOrder] = [.pinned, .name, .activity]
  public static let forGroups: [ChatRowOrder] = [.name, .created, .activity]
}

/// How unseen activity shows in a row.
public enum ChatUnseenMarker: String, Codable, CaseIterable, Identifiable, Sendable {
  case dotAndBold, dot, bold, none
  public var id: String { rawValue }
  public var title: String {
    switch self {
    case .dotAndBold: "Dot and bold name"
    case .dot: "Dot"
    case .bold: "Bold name"
    case .none: "Nothing"
    }
  }
  public var showsDot: Bool { self == .dotAndBold || self == .dot }
  public var showsBold: Bool { self == .dotAndBold || self == .bold }
}

/// Settings › Chats, saved on this device. The sidebar limits Earlier to the available space.
public struct ChatGroupingSettings: Codable, Equatable, Sendable {
  public static let activeWindowChoices = [1, 3, 5, 10, 15, 30, 60]
  public static let regroupIntervalChoices = [10, 30, 60, 300]
  public static let maxEarlier = 50
  public static let earlierLimitChoices: [Int?] = [5, 10, 20, maxEarlier]

  public var activeWindowMinutes = 3
  public var regroupIntervalSeconds = 30
  public var unseenMarker = ChatUnseenMarker.dotAndBold
  public var pinnedOrder = ChatRowOrder.pinned
  public var activeOrder = ChatRowOrder.name
  public var earlierOrder = ChatRowOrder.activity
  public var showsGroupTitles = true
  /// Whether Earlier starts folded away under its title.
  public var earlierCollapsed = false
  /// Old history folding must not hide current work after the sidebar cutover.
  public var sessionsCollapsed = false
  /// Older settings stored nil for "All". Use the sidebar maximum for that setting.
  public var earlierLimit: Int?

  public init() {}

  /// Settings as stored; anything missing or out of range takes its default, so a newer or older
  /// Axo's settings always load.
  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let defaults = Self()
    func value<T: Decodable>(_ key: CodingKeys, _ fallback: T) -> T {
      ((try? container.decodeIfPresent(T.self, forKey: key)) ?? nil) ?? fallback
    }
    activeWindowMinutes = min(max(value(.activeWindowMinutes, defaults.activeWindowMinutes), 1), 24 * 60)
    regroupIntervalSeconds = min(max(value(.regroupIntervalSeconds, defaults.regroupIntervalSeconds), 5), 3_600)
    unseenMarker = value(.unseenMarker, defaults.unseenMarker)
    let pinned = value(.pinnedOrder, defaults.pinnedOrder)
    pinnedOrder = ChatRowOrder.forPinned.contains(pinned) ? pinned : defaults.pinnedOrder
    let active = value(.activeOrder, defaults.activeOrder)
    activeOrder = Self.groupOrderOrDefault(active, defaults.activeOrder)
    earlierOrder = Self.groupOrderOrDefault(value(.earlierOrder, defaults.earlierOrder), defaults.earlierOrder)
    showsGroupTitles = value(.showsGroupTitles, defaults.showsGroupTitles)
    earlierCollapsed = value(.earlierCollapsed, defaults.earlierCollapsed)
    sessionsCollapsed = value(.sessionsCollapsed, defaults.sessionsCollapsed)
    let limit: Int? = value(.earlierLimit, nil)
    earlierLimit = limit.flatMap { $0 > 0 ? min($0, Self.maxEarlier) : nil }
  }

  private static func groupOrderOrDefault(_ order: ChatRowOrder, _ fallback: ChatRowOrder) -> ChatRowOrder {
    ChatRowOrder.forGroups.contains(order) ? order : fallback
  }

  public init(storedValue: Data?) {
    self = storedValue.flatMap { try? JSONDecoder().decode(Self.self, from: $0) } ?? Self()
  }

  public var storedValue: Data? { try? JSONEncoder().encode(self) }

  public var activeWindow: Int64 { Int64(activeWindowMinutes) * 60 }

  public var earlierCap: Int {
    get { min(Self.maxEarlier, max(1, earlierLimit ?? Self.maxEarlier)) }
    set { earlierLimit = min(Self.maxEarlier, max(1, newValue)) }
  }

  /// Hiding the header also hides its disclosure control. Always reveal the rows in that case.
  public func earlierFolded(override: Bool?) -> Bool {
    showsGroupTitles && (override ?? earlierCollapsed)
  }

  /// Reserve a row for Show all only when something would be hidden.
  public func earlierRowLimit(slots: Int?, count: Int) -> Int {
    guard let slots else { return earlierCap }
    let available = max(0, slots)
    let overflow = count > min(available, earlierCap)
    return min(earlierCap, max(0, available - (overflow ? 1 : 0)))
  }
}

// MARK: - Grouping

public struct ChatActivityFocus: Equatable {
  public private(set) var viewed: ChatMenuEntry.Key?
  public private(set) var keepingActive: ChatMenuEntry.Key?

  public init() {}

  public mutating func update(viewed next: ChatMenuEntry.Key?, isActive: Bool) {
    if viewed != next { keepingActive = nil }
    viewed = next
    if isActive { keepingActive = next }
  }
}

public enum ChatGrouping {
  /// Input is the directory's bounded default-order window, not the complete account listing.
  public static func sidebarSections(_ entries: [ChatMenuEntry], pins: ChatPins,
    settings: ChatGroupingSettings = .init(),
    activity: (ChatMenuEntry) -> MobileSessionActivity = { MobileSessionActivity(entry: $0, pending: false, running: false) }
  ) -> [SidebarSection] {
    let pinned = entries.filter { pins.contains($0.session.sessionId) }
    let sessions = entries.filter { !pins.contains($0.session.sessionId) }
    var result: [SidebarSection] = []
    if !pinned.isEmpty {
      result.append(SidebarSection(group: .pinned, chats: ordered(pinned, by: settings.pinnedOrder, pins: pins)))
    }
    if !sessions.isEmpty {
      let sorted = settings.earlierOrder == .activity
        ? ChatMenu.workingFirst(sessions, activity: activity)
        : ordered(sessions, by: settings.earlierOrder, pins: pins)
      result.append(SidebarSection(group: .sessions, chats: sorted))
    }
    return result
  }

  /// Hold only the sessions section; pin changes always take effect immediately.
  public static func holdingSidebar(_ held: [SidebarSection]?, live: [SidebarSection]) -> [SidebarSection] {
    guard let previous = held?.first(where: { $0.group == .sessions }),
      let current = live.first(where: { $0.group == .sessions }) else { return live }
    let chats = ChatMenu.holding(previous.chats.map(\.key), live: current.chats)
    return live.map { $0.group == .sessions ? SidebarSection(group: .sessions, chats: chats) : $0 }
  }

  /// Folding and limits hide other chats, never the selected destination. Preserve list order.
  public static func visible(
    _ entries: [ChatMenuEntry], folded: Bool = false, limit: Int? = nil, keeping selected: ChatMenuEntry.Key? = nil
  ) -> [ChatMenuEntry] {
    let count = folded ? 0 : max(0, limit ?? entries.count)
    return entries.enumerated().compactMap { index, entry in
      index < count || entry.key == selected ? entry : nil
    }
  }

  /// When a chat was last active, in Unix seconds, as `ChatMenu.activity` reads it.
  public static func lastActivity(of session: RemoteSession) -> Int64 {
    Int64(ChatMenu.activity(session).timeIntervalSince1970)
  }

  /// The group a chat belongs in: Pinned if pinned; Active while its agent works or waits for the
  /// person or for a while after its last activity; otherwise Earlier. Unread markers
  /// do not change a chat's group.
  public static func group(
    of entry: ChatMenuEntry, pins: ChatPins, seen: ChatSeen, now: Int64,
    settings: ChatGroupingSettings = .init(), asking: Set<ChatMenuEntry.Key> = [], keepingActive: ChatMenuEntry.Key? = nil
  ) -> ChatGroup {
    let session = entry.session
    if pins.contains(session.sessionId) { return .pinned }
    if asking.contains(entry.key) { return .active }
    // An offline machine can retain a stale working status until it next connects.
    if entry.host.status == .online &&
      (keepingActive == entry.key || session.status == .working || session.status == .needsAttention) {
      return .active
    }
    if now - lastActivity(of: session) < settings.activeWindow { return .active }
    return .earlier
  }

  /// The chats in their groups, top to bottom; a group without chats is left out.
  public static func sections(
    _ entries: [ChatMenuEntry], pins: ChatPins, seen: ChatSeen, now: Int64,
    settings: ChatGroupingSettings = .init(), asking: Set<ChatMenuEntry.Key> = [], keepingActive: ChatMenuEntry.Key? = nil
  ) -> [ChatGroupSection] {
    let byGroup = Dictionary(grouping: entries) {
      group(of: $0, pins: pins, seen: seen, now: now, settings: settings, asking: asking, keepingActive: keepingActive)
    }
    return ChatGroup.allCases.compactMap { group in
      guard let members = byGroup[group], !members.isEmpty else { return nil }
      let order: ChatRowOrder =
        switch group {
        case .pinned: settings.pinnedOrder
        case .active: settings.activeOrder
        case .earlier: settings.earlierOrder
        }
      return ChatGroupSection(group: group, chats: ordered(members, by: order, pins: pins))
    }
  }

  /// `live` shown as `held` remembers it, so rows don't move while the person looks at the list:
  /// each held chat keeps its group and place, chats new since go first in their live group, and
  /// gone ones drop out. Pins apply at once.
  public static func holding(_ held: [ChatGroupSection]?, live: [ChatGroupSection]) -> [ChatGroupSection] {
    guard let held else { return live }
    var liveByKey: [ChatMenuEntry.Key: (ChatMenuEntry, ChatGroup)] = [:]
    for section in live { for entry in section.chats { liveByKey[entry.key] = (entry, section.group) } }
    var heldGroup: [ChatMenuEntry.Key: ChatGroup] = [:]
    for section in held { for entry in section.chats { heldGroup[entry.key] = section.group } }
    func placement(_ key: ChatMenuEntry.Key) -> ChatGroup? {
      guard let (entry, liveGroup) = liveByKey[key] else { return nil }
      if liveGroup == .pinned || entry.host.status != .online { return liveGroup }
      guard let group = heldGroup[key], group != .pinned else { return liveGroup }
      return group
    }
    return ChatGroup.allCases.compactMap { group in
      let members: [ChatMenuEntry]
      if group == .pinned {
        members = live.first { $0.group == .pinned }?.chats ?? []
      } else {
        let fresh = live.first { $0.group == group }?.chats.filter {
          heldGroup[$0.key] != group && placement($0.key) == group
        } ?? []
        let kept = held.first { $0.group == group }?.chats.compactMap { entry in
          placement(entry.key) == group ? liveByKey[entry.key]?.0 : nil
        } ?? []
        members = fresh + kept
      }
      return members.isEmpty ? nil : ChatGroupSection(group: group, chats: members)
    }
  }

  static func ordered(_ entries: [ChatMenuEntry], by order: ChatRowOrder, pins: ChatPins) -> [ChatMenuEntry] {
    switch order {
    case .pinned:
      let rank = Dictionary(uniqueKeysWithValues: pins.ids.enumerated().map { ($1, $0) })
      return entries.sorted { (rank[$0.session.sessionId] ?? .max) < (rank[$1.session.sessionId] ?? .max) }
    case .name:
      return entries.sorted(by: ChatMenu.compareTitles)
    case .created:
      return entries.sorted { left, right in
        let (leftCreated, rightCreated) = (left.session.createdAt ?? 0, right.session.createdAt ?? 0)
        if leftCreated != rightCreated { return leftCreated > rightCreated }
        return left.session.sessionId.rawValue > right.session.sessionId.rawValue
      }
    case .activity:
      return entries.sorted(by: ChatMenu.isMoreRecent)
    }
  }
}

// MARK: - Preferences

/// This phone's pins, seen marks and grouping settings, saved in its user defaults as they change.
@MainActor
@Observable
public final class ChatListPreferences {
  public enum Key {
    public static let pins = "sidebar.pinnedSessions.v1"
    public static let seen = "sidebar.seenSessions.v1"
    public static let seenBaseline = "sidebar.seenSessionsBaseline.v1"
    public static let grouping = "sidebar.grouping.v1"
  }

  public private(set) var pins: ChatPins
  public private(set) var seen: ChatSeen
  public var settings: ChatGroupingSettings {
    didSet { defaults.set(settings.storedValue, forKey: Key.grouping) }
  }
  @ObservationIgnored private let defaults: UserDefaults
  /// Directory counters follow a single read mark without rescanning every session.
  @ObservationIgnored var seenChanged: ((ChatSeen, Set<SessionID>?) -> Void)?

  public init(defaults: UserDefaults = .standard, now: Date = .now) {
    self.defaults = defaults
    pins = ChatPins(storedValue: defaults.stringArray(forKey: Key.pins))
    let baseline: Int64
    if let stored = defaults.object(forKey: Key.seenBaseline) as? NSNumber {
      baseline = stored.int64Value
    } else {
      baseline = Int64(now.timeIntervalSince1970)
      defaults.set(baseline, forKey: Key.seenBaseline)
    }
    seen = ChatSeen(baseline: baseline, storedValue: defaults.dictionary(forKey: Key.seen))
    settings = ChatGroupingSettings(storedValue: defaults.data(forKey: Key.grouping))
  }

  public func togglePin(_ id: SessionID) {
    pins.toggle(id)
    defaults.set(pins.storedValue, forKey: Key.pins)
  }

  /// Follow an edited session without sending its pin to the end of the list.
  public func replacePin(_ previous: SessionID, with next: SessionID) {
    guard previous != next, pins.contains(previous) else { return }
    pins = ChatPins(pins.ids.map { $0 == previous ? next : $0 })
    defaults.set(pins.storedValue, forKey: Key.pins)
  }

  public func markSeen(_ session: RemoteSession, now: Date = .now) {
    guard let changed = seen.markSeenChanges(session, now: Int64(now.timeIntervalSince1970)) else { return }
    defaults.set(seen.storedValue, forKey: Key.seen)
    seenChanged?(seen, changed)
  }

  /// Marks every chat seen ("Mark all read"); `sessions` are the chats listed now.
  public func markAllSeen(_ sessions: [RemoteSession], now: Date = .now) {
    guard seen.markAllSeen(sessions, now: Int64(now.timeIntervalSince1970)) else { return }
    defaults.set(seen.baseline, forKey: Key.seenBaseline)
    defaults.set(seen.storedValue, forKey: Key.seen)
    seenChanged?(seen, nil)
  }
}
