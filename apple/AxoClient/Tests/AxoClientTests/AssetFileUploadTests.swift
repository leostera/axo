import AxoClient
import Foundation
import XCTest

private let partBytes = 32 * 1024 * 1024
private let threshold = 100 * 1024 * 1024

/// Sparse file with a marker at each part boundary. Digests independently calculated for
/// these fixtures, so an incorrect seek or hashing only the first chunk cannot pass.
private func fixture(size: Int) throws -> URL {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try Data().write(to: url)
  let handle = try FileHandle(forWritingTo: url)
  defer { try? handle.close() }
  try handle.truncate(atOffset: UInt64(size))
  for (index, offset) in stride(from: 0, to: size, by: partBytes).enumerated() {
    try handle.seek(toOffset: UInt64(offset))
    try handle.write(contentsOf: Data([UInt8(index + 1)]))
  }
  return url
}

private actor UploadServer: HTTPDataLoading {
  let size: Int
  let startRefusal: Int?
  let completionMismatch: Bool
  var interrupt: Bool
  var steps: [String] = []
  var hex: String { size == threshold ? "5c17a8818b602f62a490c95295b876ad44e06fc54cf88ef4a9fcb5820e859f30"
    : "8f068c0707031482d14249d753fed441ddb2bdf8b5d1139c6136ddf704ec3e8c" }

  init(size: Int = threshold + 1, interrupt: Bool = false, startRefusal: Int? = nil, completionMismatch: Bool = false) {
    self.size = size
    self.interrupt = interrupt
    self.startRefusal = startRefusal
    self.completionMismatch = completionMismatch
  }

  func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    let url = try XCTUnwrap(request.url)
    let prefix = "/api/v1/account/assets/\(hex)"
    XCTAssertTrue(url.path.hasPrefix(prefix))
    let step = "\(request.httpMethod ?? "") \(url.path.dropFirst(prefix.count))"
    steps.append(step)
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(SessionToken.fixture().value)")
    var status = 200, json: [String: Any] = [:]
    switch step {
    case "PUT ", "POST /uploads":
      XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/octet-stream")
      XCTAssertEqual(request.value(forHTTPHeaderField: "X-Axo-Asset-Name"), "clip.mov")
      if step == "PUT " {
        XCTAssertNil(request.httpBody)
        XCTAssertNotNil(request.httpBodyStream, "the single PUT streams the file too")
        json = asset()
      } else if let startRefusal {
        status = startRefusal
        json = ["error": "start refused"]
      } else {
        XCTAssertEqual(try JSONDecoder().decode([String: Int].self, from: XCTUnwrap(request.httpBody)), ["size": size])
        status = 201
        json = ["uploadId": "abc", "partBytes": partBytes, "parts": 4]
      }
    case "GET /uploads/abc":
      json = ["uploadId": "abc", "size": size, "parts": 4, "partBytes": partBytes, "received": [1]]
    case "POST /uploads/abc/complete":
      status = completionMismatch ? 400 : 200
      json = completionMismatch ? ["error": "mismatch"] : asset()
    default:
      let n = try XCTUnwrap(Int(url.lastPathComponent))
      XCTAssertEqual(step, "PUT /uploads/abc/parts/\(n)")
      XCTAssertEqual(request.httpBody?.first, UInt8(n))
      XCTAssertEqual(request.httpBody?.count, n == 4 ? size - 3 * partBytes : partBytes)
      if n == 2, interrupt { interrupt = false; throw URLError(.networkConnectionLost) }
      json = ["part": n]
    }
    return (try JSONSerialization.data(withJSONObject: json),
      try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)))
  }

  private func asset() -> [String: Any] {
    ["asset": "sha256:\(hex)", "size": size, "name": "clip.mov", "mimeType": "application/octet-stream"]
  }
}

final class AssetFileUploadTests: XCTestCase {
  private func upload(_ file: AssetFileUpload, to server: UploadServer) async throws -> Attachment {
    let client = AssetsClient(tokens: StaticSessionToken(.fixture()), loader: server)
    return try await client.upload(file, name: "clip.mov", mimeType: "video/quicktime")
  }

  func testExactly100MiBStreamsOnePUT() async throws {
    let url = try fixture(size: threshold)
    defer { try? FileManager.default.removeItem(at: url) }
    let server = UploadServer(size: threshold)
    let kept = try await upload(AssetFileUpload(url: url), to: server)
    XCTAssertEqual(kept.size, threshold)
    let steps = await server.steps
    XCTAssertEqual(steps, ["PUT "])
  }

  func testOneMoreByteUsesPartsAndResumesFromServerAfterDroppedPart() async throws {
    let url = try fixture(size: threshold + 1)
    defer { try? FileManager.default.removeItem(at: url) }
    let server = UploadServer(interrupt: true), file = AssetFileUpload(url: url)
    do { _ = try await upload(file, to: server); XCTFail("dropped part must fail this attempt") }
    catch RelayError.unreachable { }
    let kept = try await upload(file, to: server)
    XCTAssertEqual(kept.size, threshold + 1)
    let steps = await server.steps
    XCTAssertEqual(steps, ["POST /uploads", "PUT /uploads/abc/parts/1", "PUT /uploads/abc/parts/2", "GET /uploads/abc",
      "PUT /uploads/abc/parts/2", "PUT /uploads/abc/parts/3", "PUT /uploads/abc/parts/4", "POST /uploads/abc/complete"])
  }

  func testReservationRefusalsAndDigestMismatchReachTheCaller() async throws {
    let url = try fixture(size: threshold + 1)
    defer { try? FileManager.default.removeItem(at: url) }
    for status in [409, 413, 400] {
      let server = UploadServer(startRefusal: status == 400 ? nil : status, completionMismatch: status == 400)
      do { _ = try await upload(AssetFileUpload(url: url), to: server); XCTFail("refused") }
      catch let refusal as AccountRequestRefusal {
        XCTAssertEqual(refusal.status, status)
        XCTAssertEqual(refusal.message, status == 400 ? "mismatch" : "start refused")
      }
    }
  }
}
