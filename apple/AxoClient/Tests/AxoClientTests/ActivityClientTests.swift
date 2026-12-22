import AxoProtocol
import XCTest

@testable import AxoClient

final class ActivityClientTests: XCTestCase {
  private func client(_ loader: ActivityLoader) -> ActivityClient {
    ActivityClient(tokens: StaticSessionToken(.fixture()), loader: loader)
  }

  func testActivityUsesTheAccountRouteWithBearerAndPagination() async throws {
    let loader = ActivityLoader(status: 200, body: #"{"records":[]}"#)
    let records = try await client(loader).log(service: "mcpfs:linear", limit: 20, before: "2026-12-22T10:00:00Z")
    XCTAssertTrue(records.isEmpty)
    let seen = await loader.request
    let request = try XCTUnwrap(seen)
    XCTAssertEqual(request.httpMethod, "GET")
    XCTAssertEqual(request.url?.path, "/api/v1/account/activity")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(SessionToken.fixture().value)")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
    XCTAssertFalse(request.httpShouldHandleCookies)
    XCTAssertNil(request.httpBody)
    let query = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
    XCTAssertEqual(query.first { $0.name == "service" }?.value, "mcpfs:linear")
    XCTAssertEqual(query.first { $0.name == "limit" }?.value, "20")
    XCTAssertEqual(query.first { $0.name == "before" }?.value, "2026-12-22T10:00:00Z")
  }

  func testDefaultActivityReadHasNoServiceFilter() async throws {
    let loader = ActivityLoader(status: 200, body: #"{"records":[]}"#)
    _ = try await client(loader).log()
    let seen = await loader.request
    XCTAssertEqual(seen?.url?.absoluteString, "https://axo.leostera.dev/api/v1/account/activity?limit=50")
  }

  func testIntegrityUsesTheAccountActivitySubroute() async throws {
    let loader = ActivityLoader(status: 200, body: #"{"verified":true,"events":12,"head":"record-head","reason":null}"#)
    let check = try await client(loader).integrity()
    XCTAssertEqual(check, CallLogIntegrity(verified: true, events: 12, head: "record-head"))
    let seen = await loader.request
    XCTAssertEqual(seen?.url?.path, "/api/v1/account/activity/integrity")
    XCTAssertEqual(seen?.httpMethod, "GET")
  }

  func testRefusalsKeepServerWordsAndMissingCredentialsStayDistinct() async {
    do {
      _ = try await client(ActivityLoader(status: 503, body: #"{"error":"Activity is unavailable"}"#)).log()
      XCTFail("Expected refusal")
    } catch {
      XCTAssertEqual(error as? AccountRequestRefusal, AccountRequestRefusal(status: 503, message: "Activity is unavailable"))
    }
    do {
      _ = try await client(ActivityLoader(status: 401, body: "{}")).log()
      XCTFail("Expected sign-in requirement")
    } catch {
      XCTAssertEqual(error as? RelayError, .signInRequired)
    }
    do {
      _ = try await client(ActivityLoader(status: 502, body: "upstream unavailable")).log()
      XCTFail("Expected HTTP failure")
    } catch {
      XCTAssertEqual(error as? RelayError, .httpStatus(502))
    }
  }

  func testMalformedActivityIsNotAnEmptySuccessfulHistory() async {
    do {
      _ = try await client(ActivityLoader(status: 200, body: "{}")).log()
      XCTFail("Missing records must fail")
    } catch {
      guard case .invalidResponse = error as? AxoClientError else { return XCTFail("Unexpected: \(error)") }
    }
  }

  func testCancellationIsNotReportedAsAnUnreachableServer() async {
    do {
      _ = try await client(ActivityLoader(failure: URLError(.cancelled))).log()
      XCTFail("Expected cancellation")
    } catch {
      XCTAssertTrue(error is CancellationError)
    }
  }
}

private actor ActivityLoader: HTTPDataLoading {
  private let status: Int
  private let body: String
  private let failure: URLError?
  private(set) var request: URLRequest?

  init(status: Int, body: String) {
    self.status = status
    self.body = body
    self.failure = nil
  }

  init(failure: URLError) {
    self.status = 0
    self.body = ""
    self.failure = failure
  }

  func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    self.request = request
    if let failure { throw failure }
    let response = try XCTUnwrap(HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: status, httpVersion: nil, headerFields: nil))
    return (Data(body.utf8), response)
  }
}
