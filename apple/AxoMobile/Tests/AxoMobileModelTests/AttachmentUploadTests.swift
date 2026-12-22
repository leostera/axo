import AxoClient
import AxoProtocol
import XCTest

@testable import AxoMobileModel

private actor Uploads {
  var failures: Int
  let error: Error
  private(set) var inputs: [(Data, String, String)] = []

  init(failures: Int, error: Error = RelayError.unreachable("temporary network loss")) {
    self.failures = failures
    self.error = error
  }

  private(set) var paths: [URL] = []

  func upload(_ file: ProtectedDraftFile, name: String, mimeType: String) throws -> Attachment {
    paths.append(file.url)
    let data = try Data(contentsOf: file.url)
    inputs.append((data, name, mimeType))
    if failures > 0 {
      failures -= 1
      throw error
    }
    return Attachment(asset: "sha256:" + String(repeating: "ab", count: 32), name: name, mimeType: mimeType, size: data.count)
  }

  var count: Int { inputs.count }
}

@MainActor
final class AttachmentUploadTests: XCTestCase {
  private let picture: (data: Data, name: String, mimeType: String, thumbnail: Data?) =
    (Data("same picture bytes".utf8), "photo.png", "image/png", Data("small thumbnail".utf8))

  private func world(_ uploads: Uploads) async throws -> PhoneWorld {
    let world = PhoneWorld([Mac("A", online: true)], uploadAsset: { data, name, mime in
      try await uploads.upload(data, name: name, mimeType: mime)
    })
    world.workbench.uploadRetryDelays = [.milliseconds(1), .milliseconds(1)]
    try await world.start()
    return world
  }

  func testTwoTransientFailuresRecoverWithinOneBoundedBatchWithoutSending() async throws {
    let uploads = Uploads(failures: 2)
    let world = try await world(uploads)
    let phone = world.workbench!
    let selection = try XCTUnwrap(phone.selection)
    phone.attach([picture])
    let id = try XCTUnwrap(phone.attachments(for: selection).first?.id)
    try await eventually { phone.canSendDraft }
    let inputs = await uploads.inputs
    XCTAssertEqual(inputs.count, 3)
    let paths = await uploads.paths
    XCTAssertEqual(Set(paths).count, 1, "retry the same staged file")
    XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(paths.first).path))
    XCTAssertTrue(inputs.allSatisfy { $0.0 == picture.data && $0.1 == picture.name && $0.2 == picture.mimeType })
    XCTAssertEqual(phone.attachments(for: selection).first?.id, id)
    XCTAssertFalse(phone.attachments(for: selection).first?.canRetry ?? true)
    XCTAssertTrue(world.creations.prompts.isEmpty, "completing an upload never sends")
  }

  func testExhaustionStopsUntilManualRetryAndRepeatedTapsStartOnlyOneUpload() async throws {
    let uploads = Uploads(failures: 3)
    let world = try await world(uploads)
    let phone = world.workbench!
    let selection = try XCTUnwrap(phone.selection)
    phone.attach([picture])
    try await eventually { phone.attachments(for: selection).first?.canRetry == true }
    let id = try XCTUnwrap(phone.attachments(for: selection).first?.id)
    let attempts = await uploads.count
    XCTAssertEqual(attempts, 3)
    XCTAssertFalse(phone.canSendDraft)
    try await Task.sleep(for: .milliseconds(20))
    let stopped = await uploads.count
    XCTAssertEqual(stopped, 3, "no background retry loop")
    phone.retryUpload(id)
    phone.retryUpload(id)
    phone.retryUpload(id)
    try await eventually { phone.canSendDraft }
    let retried = await uploads.count
    XCTAssertEqual(retried, 4)
    XCTAssertEqual(phone.attachments(for: selection).first?.id, id)
    XCTAssertTrue(world.creations.prompts.isEmpty)
  }

  func testPermanentRefusalsDoNotAutomaticallyRepeat() async throws {
    let uploads = Uploads(failures: 10, error: AccountRequestRefusal(status: 413, message: "Too large"))
    let world = try await world(uploads)
    let phone = world.workbench!
    let selection = try XCTUnwrap(phone.selection)
    phone.attach([picture])
    try await eventually { phone.attachments(for: selection).first?.canRetry == true }
    let count = await uploads.count
    XCTAssertEqual(count, 1)
    XCTAssertEqual(phone.attachments(for: selection).first?.state, .failed("Too large"))
  }

  func testRemovingDuringBackoffCancelsFurtherAttempts() async throws {
    let uploads = Uploads(failures: 10)
    let world = try await world(uploads)
    let phone = world.workbench!
    phone.uploadRetryDelays = [.milliseconds(50), .milliseconds(50)]
    let selection = try XCTUnwrap(phone.selection)
    phone.attach([picture])
    let id = try XCTUnwrap(phone.attachments(for: selection).first?.id)
    for _ in 0..<100 {
      if await uploads.count > 0 { break }
      try await Task.sleep(for: .milliseconds(1))
    }
    let started = await uploads.count
    XCTAssertEqual(started, 1)
    let paths = await uploads.paths
    let staged = try XCTUnwrap(paths.first)
    XCTAssertTrue(FileManager.default.fileExists(atPath: staged.path))
    phone.detach(id)
    XCTAssertFalse(FileManager.default.fileExists(atPath: staged.path))
    try await Task.sleep(for: .milliseconds(120))
    let count = await uploads.count
    XCTAssertEqual(count, 1)
    XCTAssertTrue(phone.attachments(for: selection).isEmpty)
  }

  func testAnUncooperativeLateUploadCannotResurrectARemovedAttachment() async throws {
    let gate = AsyncGate()
    let world = PhoneWorld([Mac("A", online: true)], uploadAsset: { file, name, mime in
      await gate.wait()
      return Attachment(asset: "sha256:" + String(repeating: "ab", count: 32), name: name, mimeType: mime, size: file.size)
    })
    try await world.start()
    let phone = world.workbench!
    let selection = try XCTUnwrap(phone.selection)
    phone.attach([picture])
    let id = try XCTUnwrap(phone.attachments(for: selection).first?.id)
    await Task.yield()
    phone.detach(id)
    await gate.open()
    await Task.yield()
    XCTAssertTrue(phone.attachments(for: selection).isEmpty)
  }

  func testAnUploadingDraftCanMoveHostsWithoutStrandingItsSpinner() async throws {
    let a = Mac("A", online: true), b = Mac("B", online: true)
    let gate = AsyncGate()
    let world = PhoneWorld([a, b], uploadAsset: { file, name, mime in
      await gate.wait()
      return Attachment(asset: "sha256:" + String(repeating: "ab", count: 32), name: name, mimeType: mime, size: file.size)
    })
    try await world.start()
    let phone = world.workbench!
    phone.select(host: a.id, session: nil)
    let original = try XCTUnwrap(phone.selection)
    phone.attach([picture])
    let id = try XCTUnwrap(phone.attachments(for: original).first?.id)
    phone.chooseHost(b.id)
    let moved = try XCTUnwrap(phone.selection)
    XCTAssertEqual(phone.attachments(for: moved).first?.id, id)
    await gate.open()
    try await eventually { phone.canSendDraft }
    XCTAssertTrue(phone.attachments(for: original).isEmpty)
    XCTAssertEqual(phone.attachments(for: moved).first?.id, id)
    XCTAssertTrue(world.creations.prompts.isEmpty)
  }

  func testOversizeFilesCannotRetryAndNeverStartAnUpload() async throws {
    let uploads = Uploads(failures: 0)
    let world = try await world(uploads)
    let phone = world.workbench!
    let selection = try XCTUnwrap(phone.selection)
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data().write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    let handle = try FileHandle(forWritingTo: url)
    try handle.truncate(atOffset: UInt64(Attachment.maxBytes + 1))
    try handle.close()
    phone.attach([(.copy(from: url), "huge.bin", "application/octet-stream", nil)])
    let file = try XCTUnwrap(phone.attachments(for: selection).first)
    XCTAssertFalse(file.canRetry)
    XCTAssertEqual(file.state, .failed("Files can be at most 5 GiB."))
    phone.retryUpload(file.id)
    let count = await uploads.count
    XCTAssertEqual(count, 0)
  }

  func testPickedVideosUploadWithTheirNameOnTheExistingGenericAssetWire() async throws {
    let uploads = Uploads(failures: 0)
    let world = try await world(uploads)
    let phone = world.workbench!
    let selection = try XCTUnwrap(phone.selection)
    let format = try XCTUnwrap(VideoFormat.forExtension("MOV"))
    let movie = Data("movie bytes".utf8)
    phone.attach([(movie, format.filename("video-1"), format.mimeType, Data("poster".utf8))])
    try await eventually { phone.canSendDraft }
    let inputs = await uploads.inputs
    XCTAssertEqual(inputs.count, 1)
    XCTAssertEqual(inputs.first?.0, movie)
    XCTAssertEqual(inputs.first?.1, "video-1.mov")
    // Installed Mac daemons only know the generic type; the name keeps it a shareable video.
    XCTAssertEqual(inputs.first?.2, "application/octet-stream")
    let draft = try XCTUnwrap(phone.attachments(for: selection).first)
    XCTAssertEqual(VideoFormat.forFilename(draft.name), .quickTime)
    XCTAssertEqual(draft.thumbnail, Data("poster".utf8))
  }

  func testOnlyShareableMovieContainersAreVideoFormats() {
    XCTAssertEqual(VideoFormat.forExtension("mp4"), .mp4)
    XCTAssertEqual(VideoFormat.forExtension("M4V")?.mimeType, "video/mp4")
    XCTAssertEqual(VideoFormat.forExtension("mov")?.mimeType, "video/quicktime")
    XCTAssertEqual(VideoFormat.forExtension("webm")?.mimeType, "video/webm")
    for other in ["mkv", "avi", "qt", "heic", "png", "", "mp4.exe"] {
      XCTAssertNil(VideoFormat.forExtension(other), other)
    }
    XCTAssertEqual(VideoFormat.forFilename("Trip.Clip.MP4"), .mp4)
    XCTAssertNil(VideoFormat.forFilename(".mov"))
    XCTAssertNil(VideoFormat.forFilename("clip.mov.txt"))
    XCTAssertNil(VideoFormat.forFilename("mov"))
    XCTAssertEqual(VideoFormat.webM.filename("screen"), "screen.webm")
  }

  func testTransportInterruptionOffersRetryInsteadOfLeavingAnEndlessSpinner() async throws {
    let uploads = Uploads(failures: 1, error: CancellationError())
    let world = try await world(uploads)
    let phone = world.workbench!
    let selection = try XCTUnwrap(phone.selection)
    phone.attach([picture])
    try await eventually { phone.attachments(for: selection).first?.canRetry == true }
    XCTAssertEqual(phone.attachments(for: selection).first?.state, .failed("Upload interrupted. Tap to retry."))
  }
}
