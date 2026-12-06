import AVFoundation
import AxoClient
import AxoMobileModel
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Separate compact previews; controls live on each preview, never in a filename/size row.
struct AttachmentStrip: View {
  let files: [PhoneWorkbench.DraftAttachment]
  let detach: (UUID) -> Void
  let retry: (UUID) -> Void
  @State private var selected: UUID?

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(files) { file in
          AttachmentTile(file: file, selected: selected == file.id,
            select: { selected = selected == file.id ? nil : file.id },
            detach: { detach(file.id) }, retry: { retry(file.id) })
        }
      }
      .padding(.horizontal, 16).padding(.vertical, 8)
    }
    .onChange(of: files.map(\.id)) { _, ids in
      if let selected, !ids.contains(selected) { self.selected = nil }
    }
  }
}

private struct AttachmentTile: View {
  let file: PhoneWorkbench.DraftAttachment
  let selected: Bool
  let select: () -> Void
  let detach: () -> Void
  let retry: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var ready: Bool { if case .ready = file.state { true } else { false } }
  private var status: String {
    switch file.state {
    case .uploading: "Uploading"
    case .ready: "Ready"
    case .failed(let reason): "Upload failed. \(reason)"
    }
  }

  var body: some View {
    ZStack(alignment: .topTrailing) {
      Button(action: select) {
        thumbnail
          .saturation(ready ? 1 : 0)
          .opacity(ready ? 1 : 0.45)
          .frame(width: 80, height: 80)
          .background(.quaternary)
          .clipShape(RoundedRectangle(cornerRadius: 14))
          .overlay {
            RoundedRectangle(cornerRadius: 14)
              .strokeBorder(Color.primary.opacity(selected ? 0.3 : 0.12), lineWidth: 0.5)
          }
      }
      .buttonStyle(.plain)
      .accessibilityLabel(file.name)
      .accessibilityValue(status)
      .accessibilityHint("Tap to show the remove button")
      .accessibilityIdentifier("attachment-preview")
      .accessibilityAction(named: "Remove attachment", detach)
      .overlay {
        switch file.state {
        case .uploading:
          ProgressView().tint(.primary).padding(10)
            .background(.regularMaterial, in: Circle())
            .accessibilityLabel("Uploading \(file.name)")
            .accessibilityIdentifier("attachment-uploading")
            .allowsHitTesting(false)
        case .failed:
          if file.canRetry {
            Button(action: retry) {
              Image(systemName: "arrow.clockwise").font(.body.weight(.semibold))
                .frame(width: 44, height: 44).background(.regularMaterial, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Retry \(file.name)")
            .accessibilityIdentifier("attachment-retry")
          } else {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
              .accessibilityLabel(status)
              .allowsHitTesting(false)
          }
        case .ready: EmptyView()
        }
      }
      if selected {
        Button(action: detach) {
          Image(systemName: "xmark").font(.system(size: 10, weight: .bold))
            .foregroundStyle(.white).frame(width: 22, height: 22).background(.black.opacity(0.8), in: Circle())
            .frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .offset(x: 8, y: -8)
        .accessibilityLabel("Remove \(file.name)")
        .accessibilityIdentifier("attachment-remove")
      }
    }
    .frame(width: 80, height: 80)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: ready)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("attachment")
  }

  @ViewBuilder private var thumbnail: some View {
    if let thumbnail = file.thumbnail, let image = UIImage(data: thumbnail) {
      Image(uiImage: image).resizable().scaledToFill()
    } else {
      Image(systemName: placeholderSymbol)
        .font(.system(size: 28)).foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  /// Videos are stored with the generic type; their name says what they are.
  private var placeholderSymbol: String {
    if file.mimeType.hasPrefix("image/") { return "photo" }
    return VideoFormat.forFilename(file.name) == nil ? "doc" : "video"
  }
}

/// Turns what the person picked into files to upload: photos as JPEG when the camera kept them as
/// HEIC (models read JPEG, not HEIC), videos and files as they are, each with a thumbnail if it is
/// a picture or a video.
enum AttachmentImport {
  typealias File = (data: Data, name: String, mimeType: String, thumbnail: Data?)

  static func photos(_ items: [PhotosPickerItem]) async -> [File] {
    var files: [File] = []
    for (index, item) in items.enumerated() {
      if let movie = item.supportedContentTypes.first(where: { $0.conforms(to: .movie) }) {
        guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
        files.append(await video(data, type: movie, base: "video-\(index + 1)"))
        continue
      }
      guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
      let type = item.supportedContentTypes.first ?? .jpeg
      let base = "photo-\(index + 1)"
      files.append(picture(data, type: type, base: base))
    }
    return files
  }

  /// A video as it was recorded. Photos keeps MOV or MP4; the extension is what lets a share
  /// play it, so anything else keeps its own extension and is shared as a download-only file.
  private static func video(_ data: Data, type: UTType, base: String) async -> File {
    let fileExtension = type.preferredFilenameExtension ?? "mov"
    let format = VideoFormat.forExtension(fileExtension)
    let name = format?.filename(base) ?? "\(base).\(fileExtension)"
    let mimeType = format?.mimeType ?? type.preferredMIMEType ?? "application/octet-stream"
    return (data, name, mimeType, await poster(data, fileExtension: fileExtension))
  }

  /// The first frame, small. AVFoundation reads a movie from a file, so the bytes go to a
  /// protected temporary file that is removed straight after.
  private static func poster(_ data: Data, fileExtension: String) async -> Data? {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString).appendingPathExtension(fileExtension)
    guard (try? data.write(to: url, options: [.atomic, .completeFileProtection])) != nil else { return nil }
    defer { try? FileManager.default.removeItem(at: url) }
    let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 240, height: 240)
    guard let frame = try? await generator.image(at: .zero) else { return nil }
    return thumbnailData(UIImage(cgImage: frame.image))
  }

  /// A photo just taken, as JPEG.
  static func camera(_ image: UIImage) -> File {
    let jpeg = image.jpegData(compressionQuality: 0.85) ?? Data()
    return (jpeg, "photo.jpg", "image/jpeg", thumbnailData(image))
  }

  /// The pictures on the clipboard, each as the first image type its item has: a screenshot is a
  /// PNG, a picture copied from Photos or Safari is whatever it was.
  static func pasted(_ items: [[String: Any]]) -> [File] {
    items.enumerated().compactMap { index, item in
      let pictures = item.compactMap { key, value -> (UTType, Data)? in
        guard let type = UTType(key), type.conforms(to: .image) else { return nil }
        if let data = value as? Data { return (type, data) }
        if let image = value as? UIImage, let png = image.pngData() { return (.png, png) }
        return nil
      }
      // PNG, JPEG, GIF and WebP before a type a model cannot read.
      let readable: [UTType] = [.png, .jpeg, .gif, .webP]
      guard let (type, data) = pictures.min(by: { (readable.firstIndex(of: $0.0) ?? 9) < (readable.firstIndex(of: $1.0) ?? 9) })
      else { return nil }
      return picture(data, type: type, base: "pasted-\(index + 1)")
    }
  }

  static func files(_ urls: [URL]) async -> [File] {
    var files: [File] = []
    for url in urls {
      let scoped = url.startAccessingSecurityScopedResource()
      let data = try? Data(contentsOf: url)
      if scoped { url.stopAccessingSecurityScopedResource() }
      guard let data else { continue }
      let type = UTType(filenameExtension: url.pathExtension) ?? .data
      if type.conforms(to: .image) {
        files.append(picture(data, type: type, base: url.deletingPathExtension().lastPathComponent))
      } else if type.conforms(to: .movie) {
        let mimeType = VideoFormat.forExtension(url.pathExtension)?.mimeType ?? type.preferredMIMEType ?? "application/octet-stream"
        files.append((data, url.lastPathComponent, mimeType, await poster(data, fileExtension: url.pathExtension)))
      } else {
        files.append((data, url.lastPathComponent, type.preferredMIMEType ?? "application/octet-stream", nil))
      }
    }
    return files
  }

  /// A picture as a model can read it: PNG, JPEG, GIF and WebP as they are, anything else
  /// (HEIC, TIFF…) as JPEG.
  private static func picture(_ data: Data, type: UTType, base: String) -> File {
    let image = UIImage(data: data)
    let thumbnail = image.flatMap(thumbnailData)
    let readable: [UTType: String] = [.png: "png", .jpeg: "jpg", .gif: "gif", .webP: "webp"]
    if let ext = readable[type], let mime = type.preferredMIMEType {
      return (data, "\(base).\(ext)", mime, thumbnail)
    }
    if let image, let jpeg = image.jpegData(compressionQuality: 0.85) {
      return (jpeg, "\(base).jpg", "image/jpeg", thumbnail)
    }
    return (data, "\(base).\(type.preferredFilenameExtension ?? "bin")", type.preferredMIMEType ?? "application/octet-stream", nil)
  }

  private static func thumbnailData(_ image: UIImage) -> Data? {
    let side: CGFloat = 120
    let scale = side / max(image.size.width, image.size.height, 1)
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    return UIGraphicsImageRenderer(size: size).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
      .jpegData(compressionQuality: 0.7)
  }
}
