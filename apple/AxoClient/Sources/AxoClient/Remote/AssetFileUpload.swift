import CryptoKit
import Foundation

/// One immutable local file, and the reservation used to retry its upload to one account.
/// The caller owns the file and must keep it until success or cancellation.
public actor AssetFileUpload {
  public nonisolated let url: URL
  private var uploadId: String?
  private var digest: String?
  private var active = false

  public init(url: URL) { self.url = url }

  func perform(using client: AssetsClient, name: String, mimeType: String) async throws -> Attachment {
    guard !active else { throw AccountRequestRefusal(status: 409, message: "Upload already in progress.") }
    active = true
    defer { active = false }
    let attributes = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard url.isFileURL, attributes.isRegularFile == true, let size = attributes.fileSize else {
      throw AxoClientError.invalidResponse("attachments must be files")
    }
    guard size <= Attachment.maxBytes else { throw AccountRequestRefusal(status: 413, message: Attachment.sizeLimitMessage) }
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let hex = try digest ?? Self.hash(file, size: size)
    digest = hex
    let request = client.assetRequest(hex: hex, name: name, mimeType: mimeType)
    if size <= Attachment.singlePutBytes {
      let (body, _) = try await client.send(request, fromFile: url)
      return try client.keptAsset(body, hex: hex, size: size)
    }
    let body = try await multipart(file, size: size, request: request, client: client)
    return try client.keptAsset(body, hex: hex, size: size)
  }

  private static func hash(_ file: FileHandle, size: Int) throws -> String {
    var hash = SHA256(), remaining = size
    while remaining > 0 {
      try Task.checkCancellation()
      try autoreleasepool {
        guard let bytes = try file.read(upToCount: min(1024 * 1024, remaining)), !bytes.isEmpty else {
          throw AxoClientError.invalidResponse("attachment changed during upload")
        }
        hash.update(data: bytes)
        remaining -= bytes.count
      }
    }
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private static func isPathComponent(_ id: String) -> Bool {
    !id.isEmpty && id != "." && id != ".." && id.utf8.allSatisfy { byte in
      (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte) || "-._~".utf8.contains(byte)
    }
  }

  private func multipart(_ file: FileHandle, size: Int, request: URLRequest, client: AssetsClient) async throws -> Data {
    let parts = (size + Attachment.uploadPartBytes - 1) / Attachment.uploadPartBytes
    guard let base = request.url else { throw AxoClientError.invalidResponse("invalid asset URL") }
    let uploads = base.appendingPathComponent("uploads")
    var received: Set<Int> = []
    if let uploadId {
      let reservation = uploads.appendingPathComponent(uploadId)
      do {
        let (body, _) = try await client.send(URLRequest(url: reservation))
        struct Status: Decodable { let uploadId: String; let size, parts, partBytes: Int; let received: Set<Int> }
        guard let status = try? JSONDecoder().decode(Status.self, from: body),
          status.uploadId == uploadId, status.size == size, status.parts == parts,
          status.partBytes == Attachment.uploadPartBytes, status.received.allSatisfy((1...parts).contains)
        else { throw AxoClientError.invalidResponse("invalid upload status") }
        received = status.received
      } catch let error as AccountRequestRefusal where error.status == 404 || error.status == 410 {
        self.uploadId = nil // Expired, or complete succeeded but its response was lost. Start deduplicates.
      }
    }
    if uploadId == nil {
      var start = request
      start.url = uploads
      start.httpMethod = "POST"
      start.httpBody = try JSONEncoder().encode(["size": size])
      let (body, response) = try await client.send(start)
      if response.statusCode == 200 { return body }
      struct Started: Decodable { let uploadId: String; let partBytes, parts: Int }
      guard response.statusCode == 201, let started = try? JSONDecoder().decode(Started.self, from: body),
        started.partBytes == Attachment.uploadPartBytes, started.parts == parts,
        Self.isPathComponent(started.uploadId)
      else { throw AxoClientError.invalidResponse("invalid multipart upload reservation") }
      uploadId = started.uploadId
    }
    guard let uploadId else { throw AxoClientError.invalidResponse("missing upload reservation") }
    let reservation = uploads.appendingPathComponent(uploadId)
    for part in 1...parts where !received.contains(part) {
      try Task.checkCancellation()
      let offset = (part - 1) * Attachment.uploadPartBytes
      try file.seek(toOffset: UInt64(offset))
      let length = min(Attachment.uploadPartBytes, size - offset)
      var put = URLRequest(url: reservation.appendingPathComponent("parts/\(part)"))
      put.httpMethod = "PUT"
      guard let bytes = try file.read(upToCount: length), bytes.count == length else {
        throw AxoClientError.invalidResponse("attachment changed during upload")
      }
      put.httpBody = bytes
      _ = try await client.send(put)
    }
    var complete = URLRequest(url: reservation.appendingPathComponent("complete"))
    complete.httpMethod = "POST"
    let (body, _) = try await client.send(complete)
    self.uploadId = nil
    return body
  }
}
