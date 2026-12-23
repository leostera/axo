import AxoMobileModel
import SwiftUI

/// Expansion lives on the retained feed row, so UIKit sizes it synchronously and holds its anchor.
struct SystemEventPill: View {
  let event: SystemEvent
  let message: ChatMessage
  let open: Bool
  let toggle: () -> Void
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    let palette = SystemEventPalette(event: event, dark: scheme == .dark)
    let shape = RoundedRectangle(cornerRadius: open ? 14 : 999)
    HStack(spacing: 0) {
      Spacer(minLength: 0)
      VStack(alignment: .leading, spacing: 0) {
        Button(action: toggle) {
          HStack(spacing: 7) {
            Group {
              if let emoji = event.iconEmoji { Text(emoji) }
              else { Image(systemName: event.icon) }
            }
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(palette.accent)
            .frame(width: 22, height: 22)
            .background(palette.accent.opacity(0.12), in: Circle())
            Text(event.title).font(.caption.weight(.semibold)).lineLimit(1).layoutPriority(1)
            if let detail = event.detail, !detail.isEmpty {
              if compactTag(detail) {
                Text(detail).font(.caption2).lineLimit(1)
                  .foregroundStyle(palette.title.opacity(0.72))
                  .padding(.horizontal, 6).padding(.vertical, 2)
                  .background(palette.accent.opacity(0.08), in: Capsule())
              } else {
                Text("·").foregroundStyle(palette.accent.opacity(0.65))
                Text(detail).font(.caption).lineLimit(1).foregroundStyle(palette.title.opacity(0.72))
              }
            }
            Image(systemName: open ? "chevron.down" : "chevron.right")
              .font(.system(size: 10, weight: .semibold)).foregroundStyle(palette.accent.opacity(0.65))
          }
          .padding(.horizontal, 10).frame(minHeight: 38)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(palette.title)
        .accessibilityLabel(event.detail.map { "\(event.title) — \($0)" } ?? event.title)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .accessibilityHint("Show or hide event details")
        .accessibilityIdentifier("system-event-toggle-\(message.id)")
        if open {
          Divider().overlay(palette.border)
          SystemEventBody(event: event, message: message)
            .padding(13).frame(maxWidth: .infinity, alignment: .leading)
            .background(scheme == .dark ? Color(red: 18 / 255, green: 18 / 255, blue: 22 / 255) : Color.white)
        }
      }
      .frame(maxWidth: open ? .infinity : nil)
      .background(palette.background, in: shape)
      .clipShape(shape)
      .tint(palette.accent)
      .overlay(shape.stroke(palette.border, lineWidth: 1))
      Spacer(minLength: 0)
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("system-event-\(event.category.rawValue)-\(message.id)")
  }

  private func compactTag(_ detail: String) -> Bool {
    detail.utf16.count <= 36 && (!detail.contains(where: \.isWhitespace)
      || (event.category == .mail && detail.contains("@") && !detail.contains(" · ")))
  }
}

private struct SystemEventBody: View {
  let event: SystemEvent
  let message: ChatMessage
  @State private var copied = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 6) {
        ForEach(event.metadata, id: \.label) { item in
          GridRow(alignment: .top) {
            Text(item.label).foregroundStyle(.secondary)
            Text(item.value).font(item.mono ? .system(.caption, design: .monospaced) : .caption)
              .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          }
        }
        if let time = message.timestamp, !event.metadata.contains(where: { $0.label == "Timestamp" }) {
          GridRow { Text("Time").foregroundStyle(.secondary); MessageTimestamp(milliseconds: time) }
        }
      }.font(.caption)
      if !event.bodyText.isEmpty {
        ChatMarkdown(blocks: MarkdownBlocks.parse(event.bodyText), isThinking: false)
      }
      if let json = event.jsonText {
        ScrollView([.horizontal, .vertical]) {
          Text(json).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 320)
        .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityLabel("Event payload").accessibilityIdentifier("system-event-payload-\(message.id)")
      }
      if !message.images.isEmpty { ChatImagesView(images: message.images, alignment: .leading) }
      HStack {
        if event.wrappedByLocalProgram { Text("Delivered via local program").font(.caption2).foregroundStyle(.secondary) }
        Spacer(minLength: 0)
        if let url = event.url {
          Link(destination: url) { Label("Open", systemImage: "arrow.up.right") }
            .accessibilityIdentifier("system-event-open-\(message.id)")
        }
        Button(action: copy) { Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc") }
          .accessibilityIdentifier("system-event-copy-\(message.id)")
      }
      .font(.caption).buttonStyle(.bordered)
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("system-event-body-\(message.id)")
  }

  private func copy() {
    UIPasteboard.general.string = event.rawText
    copied = true
  }
}
