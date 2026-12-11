import AxoProtocol
import CoreSpotlight
import Foundation
import XCTest

@testable import AxoMac

final class SpotlightSessionsTests: XCTestCase {
  func testSessionItemIncludesAxoTitleAliasesOwnershipRecencyAndRankingHint() {
    let session = TerminalSession(
      id: SessionID(rawValue: "11111111-1111-1111-1111-111111111111")!,
      folder: "/Users/leostera/Developer/gitlab.cfdata.org/lostera/dots/main",
      shells: [],
      name: "keystonedb: site + npm",
      emoji: "🪨",
      lastMessageAt: 1_760_000_500,
      createdAt: 1_760_000_000,
      status: .working
    )

    let item = SpotlightSessions.makeItem(for: session)
    let attrs = item.attributeSet

    XCTAssertEqual(item.uniqueIdentifier, "session:11111111-1111-1111-1111-111111111111")
    XCTAssertEqual(item.domainIdentifier, SpotlightSessions.domain)
    XCTAssertEqual(attrs.title, "🪨 keystonedb: site + npm")
    XCTAssertEqual(attrs.displayName, "🪨 keystonedb: site + npm")
    XCTAssertEqual(
      attrs.alternateNames,
      [
        "axo keystonedb: site + npm",
        "keystonedb: site + npm",
        "axo main",
        "main",
        "axo dots",
        "dots",
      ])
    XCTAssertEqual(attrs.userCreated, true)
    XCTAssertEqual(attrs.userOwned, true)
    XCTAssertEqual(attrs.userCurated, true)
    XCTAssertEqual(attrs.rankingHint, 100)
    XCTAssertEqual(attrs.lastUsedDate, Date(timeIntervalSince1970: 1_760_000_500))
    XCTAssertEqual(attrs.contentModificationDate, Date(timeIntervalSince1970: 1_760_000_500))
  }

  func testRankingHintPrioritizesActiveSessionsOverIdleAndNewEntry() {
    let working = TerminalSession(
      id: SessionID(rawValue: "11111111-1111-1111-1111-111111111111")!,
      folder: "/tmp/a",
      shells: [],
      name: "working",
      status: .working
    )
    let recentReady = TerminalSession(
      id: SessionID(rawValue: "22222222-2222-2222-2222-222222222222")!,
      folder: "/tmp/b",
      shells: [],
      name: "ready",
      lastMessageAt: 1_760_000_100,
      status: .ready
    )
    let quietReady = TerminalSession(
      id: SessionID(rawValue: "33333333-3333-3333-3333-333333333333")!,
      folder: "/tmp/c",
      shells: [],
      name: "quiet",
      createdAt: 1_760_000_000,
      status: .ready
    )

    let workingRank = SpotlightSessions.makeItem(for: working).attributeSet.rankingHint!.intValue
    let recentRank = SpotlightSessions.makeItem(for: recentReady).attributeSet.rankingHint!.intValue
    let quietRank = SpotlightSessions.makeItem(for: quietReady).attributeSet.rankingHint!.intValue
    let newRank = SpotlightSessions.makeNewSessionItem().attributeSet.rankingHint!.intValue

    XCTAssertGreaterThan(workingRank, recentRank)
    XCTAssertGreaterThan(recentRank, quietRank)
    XCTAssertGreaterThan(quietRank, newRank)
  }

  func testOpenActivityLinksToSearchableItemAndRoundTripsSessionID() {
    let id = SessionID(rawValue: "44444444-4444-4444-4444-444444444444")!
    let session = TerminalSession(
      id: id,
      folder: "/tmp/keystone",
      shells: [],
      name: "keystonedb",
      createdAt: 1_760_000_000,
      status: .ready
    )
    let now = Date(timeIntervalSince1970: 1_760_001_000)

    let donated = SpotlightSessions.makeOpenActivity(for: session, now: now)
    XCTAssertEqual(donated.activityType, SpotlightSessions.openSessionActivityType)
    XCTAssertEqual(donated.persistentIdentifier, "session:\(id.rawValue)")
    XCTAssertTrue(donated.isEligibleForSearch)
    XCTAssertEqual(donated.contentAttributeSet?.relatedUniqueIdentifier, "session:\(id.rawValue)")
    XCTAssertEqual(donated.contentAttributeSet?.lastUsedDate, now)
    XCTAssertEqual(SpotlightSessions.sessionID(from: donated), id)

    let spotlight = NSUserActivity(activityType: CSSearchableItemActionType)
    spotlight.userInfo = [CSSearchableItemActivityIdentifier: "session:\(id.rawValue)"]
    XCTAssertEqual(SpotlightSessions.sessionID(from: spotlight), id)

    let newItem = NSUserActivity(activityType: CSSearchableItemActionType)
    newItem.userInfo = [CSSearchableItemActivityIdentifier: "new"]
    XCTAssertNil(SpotlightSessions.sessionID(from: newItem))
    XCTAssertTrue(SpotlightSessions.isNewSessionActivity(newItem))
  }
}
