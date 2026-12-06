import AxoClient
import Foundation

/// Import failures stay in the draft as non-retryable tiles, without retaining the source.
public enum DraftFile: Sendable {
  case staged(ProtectedDraftFile)
  case failed(size: Int, reason: String)

  public static func stage(_ data: Data) -> Self {
    prepare(size: data.count) { url in
      try data.write(to: url, options: [.atomic, .completeFileProtection])
    }
  }

  /// Copy while the provider's temporary or security-scoped URL is accessible. Create the
  /// destination protected *before* writing any bytes; never inherit the provider's attributes.
  public static func copy(from source: URL) -> Self {
    do {
      let values = try source.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
      guard values.isRegularFile == true, let size = values.fileSize else {
        return .failed(size: 0, reason: "Select a regular file.")
      }
      return prepare(size: size, extension: source.pathExtension) { url in
        try Data().write(to: url, options: .completeFileProtection)
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        let output = try FileHandle(forWritingTo: url)
        defer { try? output.close() }
        var remaining = size
        while remaining > 0 {
          try Task.checkCancellation()
          let count = try autoreleasepool {
            guard let chunk = try input.read(upToCount: min(1024 * 1024, remaining)), !chunk.isEmpty else {
              throw CocoaError(.fileReadCorruptFile)
            }
            try output.write(contentsOf: chunk)
            return chunk.count
          }
          remaining -= count
        }
        if let extra = try input.read(upToCount: 1), !extra.isEmpty { throw CocoaError(.fileReadCorruptFile) }
        try output.close()
      }
    } catch { return .failed(size: 0, reason: error.localizedDescription) }
  }

  private static func prepare(size: Int, extension ext: String = "", write: (URL) throws -> Void) -> Self {
    guard size <= Attachment.maxBytes else { return .failed(size: size, reason: Attachment.sizeLimitMessage) }
    var url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    if !ext.isEmpty { url.appendPathExtension(ext) }
    let file = ProtectedDraftFile(url: url, size: size)
    do {
      try write(url)
      return .staged(file)
    } catch { return .failed(size: size, reason: error.localizedDescription) }
  }
}

/// Only constructed for app-owned temporary paths. Also cleans up unused imports (e.g. no room).
public final class ProtectedDraftFile: Sendable {
  public let upload: AssetFileUpload
  public let size: Int
  public var url: URL { upload.url }
  fileprivate init(url: URL, size: Int) {
    self.upload = AssetFileUpload(url: url)
    self.size = size
  }
  func remove() { try? FileManager.default.removeItem(at: url) }
  deinit { remove() }
}
