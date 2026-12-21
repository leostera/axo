@testable import AxoMobileModel
import AxoProtocol
import XCTest

final class ApprovalCopyTests: XCTestCase {
  func testDecisionLeadsAndEveryRestrictionRemainsAvailable() {
    let copy = ApprovalCopy("Deploy tested relay only? No mailbox, billing, or app changes.")
    XCTAssertEqual(copy.headline, "Deploy tested relay only?")
    XCTAssertEqual(copy.detail, "No mailbox, billing, or app changes.")
  }

  func testLongScopeIsPreservedInFullWithoutSummarizing() {
    let message = "Approve? " + String(repeating: "Do not change billing. ", count: 20)
    let copy = ApprovalCopy(message)
    XCTAssertEqual(copy.headline + " " + (copy.detail ?? ""), message.trimmingCharacters(in: .whitespacesAndNewlines))
  }

  func testExplicitTitleKeepsTheEntireScopeAndEmptyTitleFallsBack() {
    let message = "Deploy? Only the tested relay.\nNo billing changes."
    let copy = ApprovalCopy(message, title: "Release relay")
    XCTAssertEqual(copy.headline, "Release relay")
    XCTAssertEqual(copy.detail, message)
    XCTAssertEqual(ApprovalCopy(message, title: ""), ApprovalCopy(message))
  }

  func testNewlineSplitsSupportingDetailAndTrailingDelimiterHasNoDetail() {
    XCTAssertEqual(ApprovalCopy("Review this\nOnly this build").headline, "Review this")
    XCTAssertEqual(ApprovalCopy("Review this\nOnly this build").detail, "Only this build")
    XCTAssertNil(ApprovalCopy("Approve? \n ").detail)
    XCTAssertEqual(ApprovalCopy("").headline, "")
    XCTAssertNil(ApprovalCopy("").detail)
  }

  private func request(_ id: String = "a", kind: Elicitation.Kind = .confirm,
    asker: Elicitation.Asker = .agent, title: String? = nil, created: Int64 = 1, expires: Int64 = 10
  ) -> AskedQuestion {
    AskedQuestion(hostID: UUID(), elicitation: Elicitation(id: id, sessionId: 1, kind: kind,
      askedBy: asker, message: "Review?", title: title, createdAt: created, expiresAt: expires))
  }

  func testInboxFiltersExpiredRequestsAndOrdersOldestFirstWithStableIDTies() {
    let questions = [request("z", created: 3), request("b", created: 2),
      request("a", created: 2), request("expired", expires: 5), request("older", created: 0)]
    XCTAssertEqual(RequestPresentation.pending(questions, now: 5).map(\.id), ["older", "a", "b", "z"])
    XCTAssertTrue(RequestPresentation.pending(questions, now: 10).isEmpty)
    XCTAssertTrue(RequestPresentation.pending([], now: 0).isEmpty)
  }

  func testRequestHeadingsMatchEachWebCardAndInlineApprovalContext() {
    XCTAssertEqual(RequestPresentation.heading(for: request().elicitation), "The agent asks you")
    XCTAssertEqual(RequestPresentation.heading(for: request(asker: .computerUse).elicitation),
      "Axo asks before acting on your Mac")
    XCTAssertEqual(RequestPresentation.heading(for: request().elicitation, inline: true), "Approval required")
    XCTAssertEqual(RequestPresentation.heading(for: request(asker: .computerUse).elicitation, inline: true),
      "Mac action · approval required")
    for (kind, title) in [(Elicitation.Kind.input, "Axo asks you to sign in on your Mac"),
      (.form, "The agent requests details"), (.url, "External action required")] {
      XCTAssertEqual(RequestPresentation.heading(for: request(kind: kind).elicitation), title)
    }
    XCTAssertEqual(RequestPresentation.heading(for: request(kind: .form, title: "Preferences").elicitation), "Preferences")
    XCTAssertEqual(RequestPresentation.heading(for: request(kind: .url, title: "").elicitation), "External action required")
    XCTAssertEqual(RequestPresentation.origin(host: "Studio", conversation: "Ship app"), "Studio · Ship app")
    XCTAssertEqual(RequestPresentation.origin(host: nil, conversation: nil), "Mac · New chat")
  }

  func testURLCardsShowOnlyTheVerifiedOriginWithoutPathQueryOrCredentials() throws {
    for (raw, origin) in [
      ("https://example.com/private/path?token=secret#fragment", "https://example.com"),
      ("https://example.com:8443/path", "https://example.com:8443"),
      ("https://example.com:443/path", "https://example.com"),
      ("https://user:password@EXAMPLE.com/path", "https://example.com"),
    ] {
      let url = try XCTUnwrap(Elicitation.UrlRequest(url: raw).httpsURL)
      XCTAssertEqual(RequestPresentation.urlOrigin(url), origin)
    }
    XCTAssertNil(Elicitation.UrlRequest(url: "javascript:alert(1)").httpsURL)
    XCTAssertNil(Elicitation.UrlRequest(url: "http://example.com").httpsURL)
  }

  func testNoDelimiterPreservesFullQuestion() {
    let copy = ApprovalCopy("Publish the tested build")
    XCTAssertEqual(copy.headline, "Publish the tested build")
    XCTAssertNil(copy.detail)
  }
}
