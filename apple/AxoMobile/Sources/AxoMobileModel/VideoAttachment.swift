import Foundation

/// A movie container that a shared conversation can play: its file extension and MIME type.
///
/// The account still stores videos as `application/octet-stream`, which installed Mac daemons
/// accept; the filename's extension is what marks a video for sharing, and the cloud checks
/// the bytes before publishing one.
public struct VideoFormat: Equatable, Sendable {
  public let fileExtension: String
  public let mimeType: String

  public static let mp4 = VideoFormat(fileExtension: "mp4", mimeType: "video/mp4")
  public static let m4v = VideoFormat(fileExtension: "m4v", mimeType: "video/mp4")
  public static let quickTime = VideoFormat(fileExtension: "mov", mimeType: "video/quicktime")
  public static let webM = VideoFormat(fileExtension: "webm", mimeType: "video/webm")

  /// The shareable format for a filename extension, case-insensitively; nil for anything else.
  public static func forExtension(_ fileExtension: String) -> VideoFormat? {
    switch fileExtension.lowercased() {
    case "mp4": .mp4
    case "m4v": .m4v
    case "mov": .quickTime
    case "webm": .webM
    default: nil
    }
  }

  /// The shareable format of a file, from its name.
  public static func forFilename(_ name: String) -> VideoFormat? {
    let dot = name.lastIndex(of: ".")
    guard let dot, dot != name.startIndex else { return nil }
    return forExtension(String(name[name.index(after: dot)...]))
  }

  /// `base` with this format's extension: what a picked video is named so it stays a video.
  public func filename(_ base: String) -> String { "\(base).\(fileExtension)" }
}
