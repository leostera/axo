import AxoProtocol
import XCTest

@testable import AxoMobileModel

/// The chat list's Pinned, Active and Earlier groups, as the Mac's sidebar and the web app have them.
final class ChatGroupsTests: XCTestCase {
  private let now: Int64 = 1_800_000_000
  private let hostID = UUID()

  private func entry(_ id: UInt32, name: String? = nil, ago: Int64, status: String = "ready", createdAgo: Int64? = nil,
                     on machine: UUID? = nil, online: Bool = true)
    -> ChatMenuEntry
  {
    let hostID = machine ?? self.hostID
    let created = now - (createdAgo ?? ago)
    let session = try! JSONDecoder().decode(RemoteSession.self, from: Data("""
      {"hostId":"\(hostID.uuidString)","sessionId":"\(SessionID.fixture(id))","name":"\(name ?? "S\(id)")",
      "hasAgent":true,"status":"\(status)","shells":[],"layout":null,"updatedAt":"2026-01-01T00:00:00Z",
      "lastMessageAt":\(now - ago),"createdAt":\(created)}
      """.utf8))
    let host = RemoteHost(ClientHost(hostId: hostID, hostGeneration: UUID(), label: "Studio", online: online), sessions: [session])
    return ChatMenuEntry(host: host, session: session)
  }

  private func names(_ sections: [ChatGroupSection]) -> [String: [String]] {
    Dictionary(uniqueKeysWithValues: sections.map { ($0.group.title, $0.chats.map(\.session.displayName)) })
  }

  func testFoldingKeepsOnlyTheSelectedRowInItsOriginalGroup() {
    let entries = [entry(1, ago: 1_000), entry(2, ago: 2_000), entry(3, ago: 3_000)]
    XCTAssertEqual(ChatGrouping.visible(entries, folded: true, keeping: entries[1].key), [entries[1]])
    XCTAssertTrue(ChatGrouping.visible(entries, folded: true).isEmpty)
  }

  func testLimitsCannotHideTheSelectedRowOrDuplicateIt() {
    let entries = [entry(1, ago: 1_000), entry(2, ago: 2_000), entry(3, ago: 3_000)]
    XCTAssertEqual(ChatGrouping.visible(entries, limit: 1, keeping: entries[2].key), [entries[0], entries[2]])
    XCTAssertEqual(ChatGrouping.visible(entries, limit: 2, keeping: entries[0].key), Array(entries.prefix(2)))
    XCTAssertEqual(ChatGrouping.visible(entries, keeping: entries[2].key), entries)
    XCTAssertEqual(ChatGrouping.visible(entries, limit: 0, keeping: entries[2].key), [entries[2]])
  }

  func testSelectionIsScopedToItsHostAndAbsentSelectionAddsNothing() {
    let first = entry(1, ago: 1_000)
    let otherHost = RemoteHost(hostId: UUID(), hostGeneration: UUID(), label: "Other",
      status: .online, sessions: [])
    let other = ChatMenuEntry(host: otherHost, session: first.session)
    XCTAssertTrue(ChatGrouping.visible([other], folded: true, keeping: first.key).isEmpty)
    XCTAssertEqual(ChatGrouping.visible([first, other], folded: true, keeping: other.key), [other])
    XCTAssertTrue(ChatGrouping.visible([], folded: true, keeping: first.key).isEmpty)
  }

  func testTheDefaultsAreTheMacs() {
    let settings = ChatGroupingSettings()
    XCTAssertEqual(settings.activeWindowMinutes, 3)
    XCTAssertEqual(settings.regroupIntervalSeconds, 30)
    XCTAssertEqual(settings.unseenMarker, .dotAndBold)
    XCTAssertEqual(settings.pinnedOrder, .pinned)
    XCTAssertEqual(settings.activeOrder, .name)
    XCTAssertEqual(settings.earlierOrder, .activity)
    XCTAssertTrue(settings.showsGroupTitles)
    XCTAssertFalse(settings.earlierCollapsed)
    XCTAssertNil(settings.earlierLimit)
  }

  func testStoredSettingsLoadWhateverIsMissingOrOutOfRange() {
    let stored = Data(#"{"activeWindowMinutes":0,"activeOrder":"pinned","earlierLimit":10,"unseenMarker":"sparkles","future":1}"#.utf8)
    let settings = ChatGroupingSettings(storedValue: stored)
    XCTAssertEqual(settings.activeWindowMinutes, 1, "clamped")
    XCTAssertEqual(settings.activeOrder, .name, "pin order is only for Pinned")
    XCTAssertEqual(settings.unseenMarker, .dotAndBold, "an unknown marker takes the default")
    XCTAssertEqual(settings.earlierLimit, 10)
    XCTAssertEqual(ChatGroupingSettings(storedValue: Data("nonsense".utf8)), ChatGroupingSettings())
    XCTAssertEqual(ChatGroupingSettings(storedValue: settings.storedValue), settings, "round trips")
  }

  func testEarlierUsesTheAvailableHeightAndReservesShowAllOnlyOnOverflow() {
    var settings = ChatGroupingSettings()
    XCTAssertEqual(settings.earlierCap, 50)
    XCTAssertEqual(settings.earlierRowLimit(slots: nil, count: 900), 50)
    XCTAssertEqual(settings.earlierRowLimit(slots: 5, count: 5), 5)
    XCTAssertEqual(settings.earlierRowLimit(slots: 5, count: 6), 4)
    XCTAssertEqual(settings.earlierRowLimit(slots: 1, count: 2), 0)
    XCTAssertEqual(settings.earlierRowLimit(slots: -1, count: 20), 0)
    settings.earlierCap = 10
    XCTAssertEqual(settings.earlierRowLimit(slots: 10, count: 11), 9)
    XCTAssertEqual(settings.earlierRowLimit(slots: 11, count: 11), 10)
    XCTAssertEqual(settings.earlierRowLimit(slots: 90, count: 100), 10)
    let legacy = ChatGroupingSettings(storedValue: Data(#"{"earlierLimit":1000,"pinnedOrder":"created"}"#.utf8))
    XCTAssertEqual(legacy.earlierLimit, 50)
    XCTAssertEqual(legacy.pinnedOrder, .pinned)
  }

  @MainActor
  func testRegroupingCadenceAndFoldPreferencesSurviveHidingGroupTitles() throws {
    let suite = "ChatGroupSettings-\(UUID())"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let prefs = ChatListPreferences(defaults: defaults)
    prefs.settings.regroupIntervalSeconds = 300
    prefs.settings.earlierCap = 20
    prefs.settings.earlierCollapsed = true
    XCTAssertTrue(prefs.settings.earlierFolded(override: nil))
    XCTAssertFalse(prefs.settings.earlierFolded(override: false))
    prefs.settings.showsGroupTitles = false
    let restored = ChatListPreferences(defaults: defaults)
    XCTAssertEqual(restored.settings.regroupIntervalSeconds, 300)
    XCTAssertEqual(restored.settings.earlierCap, 20)
    XCTAssertFalse(restored.settings.earlierFolded(override: nil))
    XCTAssertFalse(restored.settings.earlierFolded(override: true))
    restored.settings.showsGroupTitles = true
    XCTAssertTrue(restored.settings.earlierFolded(override: nil))
  }

  func testPinnedThenActiveAToZThenEarlierByLatestActivity() {
    let entries = [
      entry(1, name: "zeta", ago: 30),
      entry(2, name: "alpha", ago: 60),
      entry(3, name: "old", ago: 86_400),
      entry(4, name: "older", ago: 7 * 86_400),
      entry(5, name: "busy", ago: 86_400, status: "working"),
      entry(6, name: "asking", ago: 86_400, status: "needsAttention"),
      entry(7, name: "pinned old", ago: 30 * 86_400),
    ]
    let pins = ChatPins([7])
    // Everything was seen after its last message, so only time and status decide.
    let seen = ChatSeen(baseline: now)
    let sections = ChatGrouping.sections(entries, pins: pins, seen: seen, now: now)
    XCTAssertEqual(sections.map(\.group), [.pinned, .active, .earlier])
    XCTAssertEqual(names(sections)["Pinned"], ["pinned old"])
    XCTAssertEqual(names(sections)["Active"], ["alpha", "asking", "busy", "zeta"])
    XCTAssertEqual(names(sections)["Earlier"], ["old", "older"])
  }

  func testUnreadChatsStayInEarlierAndReadingDoesNotRegroupThem() {
    let old = entry(1, name: "news", ago: 3_600)
    var seen = ChatSeen(baseline: now - 7_200)
    XCTAssertTrue(seen.isUnseen(old.session))
    let settings = ChatGroupingSettings(storedValue: Data(#"{"unseenStayActive":true}"#.utf8))
    XCTAssertEqual(ChatGrouping.group(of: old, pins: ChatPins(), seen: seen, now: now, settings: settings), .earlier)
    XCTAssertFalse(String(decoding: settings.storedValue!, as: UTF8.self).contains("unseenStayActive"))
    XCTAssertTrue(seen.markSeen(old.session, now: now))
    XCTAssertFalse(seen.markSeen(old.session, now: now + 1), "already seen")
    XCTAssertEqual(ChatGrouping.group(of: old, pins: ChatPins(), seen: seen, now: now), .earlier)
  }

  func testRequestsAreHostScopedAndOfflineStatusCannotKeepStaleWorkActive() {
    let asked = entry(1, name: "asked", ago: 600)
    let sameID = entry(1, name: "unrelated", ago: 600, on: UUID())
    let working = entry(2, name: "working", ago: 600, status: "working")
    let offline = entry(2, name: "working", ago: 600, status: "working", online: false)
    let stale = entry(3, name: "stale", ago: 600, status: "needsAttention", online: false)
    let recent = entry(4, name: "recent", ago: 10, online: false)
    let seen = ChatSeen(baseline: now)
    let held = ChatGrouping.sections([working], pins: ChatPins(), seen: seen, now: now)
    let live = ChatGrouping.sections([asked, sameID, offline, stale, recent], pins: ChatPins(), seen: seen,
      now: now, asking: [asked.key], keepingActive: offline.key)
    XCTAssertEqual(names(live)["Active"], ["asked", "recent"])
    XCTAssertEqual(Set(names(live)["Earlier"] ?? []), ["working", "unrelated", "stale"])
    XCTAssertEqual(names(ChatGrouping.holding(held, live: live)), names(live))
    XCTAssertEqual(ChatGrouping.group(of: offline, pins: ChatPins(), seen: seen, now: now, asking: [offline.key]), .active)
  }

  func testFocusRetainsActiveWithoutPromotingEarlierOrCrossingHosts() {
    let recent = entry(1, name: "recent", ago: 30)
    let old = entry(2, name: "old", ago: 3600)
    let seen = ChatSeen(baseline: now)
    var focus = ChatActivityFocus()
    focus.update(viewed: recent.key, isActive: true)
    focus.update(viewed: recent.key, isActive: false)
    XCTAssertEqual(ChatGrouping.group(of: recent, pins: ChatPins(), seen: seen, now: now + 7200,
      keepingActive: focus.keepingActive), .active)
    focus.update(viewed: old.key, isActive: false)
    XCTAssertNil(focus.keepingActive)
    XCTAssertEqual(ChatGrouping.group(of: old, pins: ChatPins(), seen: seen, now: now,
      keepingActive: focus.keepingActive), .earlier)
    focus.update(viewed: old.key, isActive: true)
    XCTAssertEqual(focus.keepingActive, old.key, "Genuine new activity can latch a viewed Earlier chat")
    let otherHost = ChatMenuEntry.Key(host: UUID(), session: old.session.sessionId)
    focus.update(viewed: otherHost, isActive: false)
    XCTAssertNil(focus.keepingActive, "The same Session ID on another host is a different chat")
    focus.update(viewed: recent.key, isActive: true)
    focus.update(viewed: nil, isActive: false)
    focus.update(viewed: recent.key, isActive: false)
    XCTAssertNil(focus.keepingActive, "Backgrounding ends the viewing interval")
  }

  func testPinsAreCappedOldestFirstAndKeptForChatsNotListed() {
    var pins = ChatPins((1...UInt32(ChatPins.capacity)).map { SessionID.fixture($0) })
    pins.toggle(.fixture(9_999))
    XCTAssertEqual(pins.ids.count, ChatPins.capacity)
    XCTAssertFalse(pins.contains(.fixture(1)), "the oldest pin goes")
    XCTAssertTrue(pins.contains(.fixture(9_999)))
    pins.toggle(.fixture(9_999))
    XCTAssertFalse(pins.contains(.fixture(9_999)))
    XCTAssertEqual(ChatPins(storedValue: ["nope", SessionID.fixture(3).rawValue]).ids, [.fixture(3)])
    // A pin for a chat not listed does nothing, and stays.
    let sections = ChatGrouping.sections([entry(5, ago: 30)], pins: ChatPins([.fixture(77), .fixture(5)]),
      seen: ChatSeen(baseline: now), now: now)
    XCTAssertEqual(sections.map(\.group), [.pinned])
  }

  @MainActor
  func testEditedSessionInheritsTheSamePinPositionAndExistingPinsAreDeduplicated() throws {
    let suite = "ChatReplacement-\(UUID())"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let prefs = ChatListPreferences(defaults: defaults)
    for id in [1, 2, 3, 4] as [SessionID] { prefs.togglePin(id) }
    prefs.replacePin(2, with: 5)
    XCTAssertEqual(prefs.pins.ids, [1, 5, 3, 4])
    prefs.replacePin(5, with: 4)
    XCTAssertEqual(prefs.pins.ids, [1, 4, 3])
    prefs.replacePin(3, with: 1)
    prefs.replacePin(1, with: 1)
    prefs.replacePin(6, with: 7)
    XCTAssertEqual(ChatListPreferences(defaults: defaults).pins.ids, [1, 4])
  }

  func testMarkAllReadSeesEveryChatAndKeepsOnlyLaterMarks() {
    let seenLongAgo = entry(1, name: "seen long ago", ago: 1_800)
    let neverSeen = entry(2, name: "never seen", ago: 300)
    // Its Mac's clock runs ahead.
    let ahead = entry(3, name: "ahead", ago: -600)
    var seen = ChatSeen(baseline: now - 3_600, seenAt: [seenLongAgo.session.sessionId: now - 2_400])
    let all = [seenLongAgo, neverSeen, ahead].map(\.session)
    XCTAssertEqual(all.filter(seen.isUnseen).count, 3)
    XCTAssertTrue(seen.markAllSeen(all, now: now))
    XCTAssertEqual(all.filter(seen.isUnseen).count, 0)
    XCTAssertEqual(seen.baseline, now, "the baseline moves on, so chats not listed now are seen too")
    XCTAssertEqual(Array(seen.seenAt.keys), [ahead.session.sessionId], "only marks after the baseline are kept")
    XCTAssertFalse(seen.markAllSeen(all, now: now), "nothing changes")
  }

  @MainActor
  func testMarkAllReadIsSaved() {
    let defaults = UserDefaults(suiteName: "mark-all-read-\(UUID())")!
    let start = Date(timeIntervalSince1970: TimeInterval(now - 3_600))
    let prefs = ChatListPreferences(defaults: defaults, now: start)
    let chat = entry(1, name: "news", ago: 60)
    XCTAssertTrue(prefs.seen.isUnseen(chat.session))
    prefs.markAllSeen([chat.session], now: Date(timeIntervalSince1970: TimeInterval(now)))
    XCTAssertFalse(ChatListPreferences(defaults: defaults).seen.isUnseen(chat.session), "read again, it is still seen")
  }

  func testTheHeldListKeepsRowsInPlaceButPinsApplyAtOnce() {
    let seen = ChatSeen(baseline: now)
    let a = entry(1, name: "a", ago: 30)
    let b = entry(2, name: "b", ago: 86_400)
    let held = ChatGrouping.sections([a, b], pins: ChatPins(), seen: seen, now: now)
    // b gets a message: live, it is Active; held, it stays in Earlier. A new chat leads Active.
    let bNow = entry(2, name: "b", ago: 5)
    let c = entry(3, name: "c", ago: 1)
    let live = ChatGrouping.sections([a, bNow, c], pins: ChatPins(), seen: ChatSeen(baseline: now + 10), now: now)
    XCTAssertEqual(names(ChatGrouping.holding(held, live: live)), ["Active": ["c", "a"], "Earlier": ["b"]])
    XCTAssertEqual(ChatGrouping.holding(held, live: live).last?.chats.first?.session, bNow.session, "with live data")
    let pinned = ChatGrouping.sections([a, bNow, c], pins: ChatPins([2]), seen: seen, now: now)
    XCTAssertEqual(names(ChatGrouping.holding(held, live: pinned)), ["Pinned": ["b"], "Active": ["c", "a"]])
  }

  @MainActor
  func testPreferencesAreKeptUnderTheMacsKeys() throws {
    let defaults = try XCTUnwrap(UserDefaults(suiteName: "ChatGroupsTests-\(UUID())"))
    let prefs = ChatListPreferences(defaults: defaults, now: Date(timeIntervalSince1970: TimeInterval(now)))
    prefs.togglePin(.fixture(4))
    prefs.settings.earlierCollapsed = true
    prefs.markSeen(entry(4, ago: -60).session, now: Date(timeIntervalSince1970: TimeInterval(now)))
    XCTAssertEqual(defaults.stringArray(forKey: "sidebar.pinnedSessions.v1"), [SessionID.fixture(4).rawValue])
    XCTAssertEqual(defaults.object(forKey: "sidebar.seenSessionsBaseline.v1") as? Int64, now)
    XCTAssertEqual(defaults.dictionary(forKey: "sidebar.seenSessions.v1")?[SessionID.fixture(4).rawValue] as? Int64, now + 60)
    let again = ChatListPreferences(defaults: defaults)
    XCTAssertTrue(again.pins.contains(.fixture(4)))
    XCTAssertTrue(again.settings.earlierCollapsed)
    XCTAssertEqual(again.seen.baseline, now)
  }
}
