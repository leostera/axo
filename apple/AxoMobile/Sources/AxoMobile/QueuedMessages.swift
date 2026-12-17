import AxoClient
import AxoMobileModel
import SwiftUI
import UniformTypeIdentifiers

/// The account queue stays above the composer while the conversation scrolls. Dragging
/// carries only a position, valid for this shelf and this exact revision, never the prompt.
private struct QueueDrag: Codable, Transferable {
  let shelf: UUID
  let revision: Int
  let index: Int

  static var transferRepresentation: some TransferRepresentation {
    CodableRepresentation(contentType: .json)
  }
}

struct QueuedMessages: View {
  let queue: FollowUpQueue
  let preferences: MobileComposer
  let enabled: Bool
  @State private var shelf = UUID()
  @State private var height: CGFloat = 44

  var body: some View {
    if let failure = queue.failure {
      HStack {
        Text(failure).foregroundStyle(.secondary)
        Spacer()
        Button("Refresh") { Task { await queue.refresh() } }
          .disabled(!enabled || queue.saving)
      }
      .font(.footnote).padding(.horizontal, 20)
    }
    if let snapshot = queue.snapshot, !snapshot.items.isEmpty {
      ScrollView {
        VStack(spacing: 0) {
          ForEach(snapshot.items) { item in
            if item.id != snapshot.items.first?.id { Divider().padding(.leading, 36) }
            QueueRow(item: item, snapshot: snapshot, shelf: shelf, preferences: preferences) { action in
              Task { await queue.change(action, id: item.id, revision: snapshot.revision) }
            } drop: { source in
              guard enabled, !queue.saving, queue.current, source.shelf == shelf,
                source.revision == snapshot.revision, queue.snapshot?.revision == snapshot.revision,
                snapshot.items.indices.contains(source.index) else { return false }
              let id = snapshot.items[source.index].id
              guard let action = FollowUpQueue.move(id, onto: item.id, in: snapshot.items) else { return false }
              Task { await queue.change(action, id: id, revision: snapshot.revision) }
              return true
            }
          }
        }
        .disabled(!enabled || queue.saving || !queue.current)
        .onGeometryChange(for: CGFloat.self) { min(166, $0.size.height) } action: { height = $0 }
      }
      .scrollBounceBehavior(.basedOnSize)
      .frame(height: height)
      .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 17, style: .continuous))
      .padding(.horizontal, 18)
      .accessibilityIdentifier("message-queue")
    }
  }
}

private struct QueueRow: View {
  let item: AccountQueueItem
  let snapshot: AccountQueueSnapshot
  let shelf: UUID
  let preferences: MobileComposer
  let change: (AccountQueueRequest.Action) -> Void
  let drop: (QueueDrag) -> Bool
  @State private var expanded = false
  @State private var edit: String?
  @State private var targeted = false
  @State private var dismissing = false

  private var sending: Bool { snapshot.items.contains { $0.state == .sending } }
  private var text: String { item.text.isEmpty ? names : item.text }
  private var names: String { item.attachments.map(\.name).joined(separator: ", ") }

  var body: some View {
    Group {
      if item.editing {
        editor
      } else {
        HStack(spacing: 0) {
          handle
          Button { expanded.toggle() } label: {
            VStack(alignment: .leading, spacing: 2) {
              Text(text).font(.subheadline).lineLimit(expanded ? nil : 1)
              if !item.text.isEmpty && !names.isEmpty {
                Label(names, systemImage: "paperclip").font(.caption).lineLimit(expanded ? nil : 1)
              }
              if item.state == .uncertain || item.state == .failed {
                Text(item.state == .uncertain ? "Unconfirmed" : "Delivery failed").font(.caption).foregroundStyle(.orange)
              }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
          }
          .accessibilityLabel("Queued, \(text)")
          .accessibilityIdentifier("queuedPrompt")
          actions
        }
      }
    }
    .buttonStyle(.plain)
    .background(targeted ? Color.accentColor.opacity(0.12) : .clear)
    .dropDestination(for: QueueDrag.self) { items, _ in
      guard items.count == 1, let drag = items.first else { return false }
      return drop(drag)
    } isTargeted: { targeted = $0 }
    .onChange(of: item.editing) { _, _ in edit = nil }
    .confirmationDialog("This message may already have arrived. Dismiss it from the queue?", isPresented: $dismissing, titleVisibility: .visible) {
      Button("Dismiss", role: .destructive) { change(.delete) }
      Button("Cancel", role: .cancel) {}
    }
  }

  @ViewBuilder private var handle: some View {
    if item.mutable, snapshot.items.count > 1, let index = snapshot.items.firstIndex(where: { $0.id == item.id }) {
      Image(systemName: "line.3.horizontal").font(.footnote).foregroundStyle(.secondary)
        .frame(width: 36, height: 44).contentShape(Rectangle())
        .draggable(QueueDrag(shelf: shelf, revision: snapshot.revision, index: index)) {
          Text(text).lineLimit(2).frame(maxWidth: 240).padding(10).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
        }
        .accessibilityLabel("Drag to reorder")
    } else {
      Image(systemName: "text.append").font(.footnote).foregroundStyle(.secondary).frame(width: 36)
    }
  }

  @ViewBuilder private var actions: some View {
    if item.state == .sending {
      ProgressView().controlSize(.small).padding(.horizontal, 14).accessibilityLabel("Sending")
    } else {
      if item.state == .uncertain || item.state == .failed {
        Button("Retry") { change(.retry) }.font(.caption).disabled(sending)
          .accessibilityHint("Retry with the same message ID")
      }
      if item.mutable {
        Button { change(.steer) } label: { symbol("arrow.turn.down.right") }
          .accessibilityLabel("Steer").disabled(sending)
      }
      Button {
        if item.state == .uncertain { dismissing = true } else { change(.delete) }
      } label: { symbol("trash") }
        .accessibilityLabel(item.state == .uncertain ? "Dismiss" : "Delete queued message")
      if item.mutable {
        Menu {
          Button("Edit message", systemImage: "pencil") { change(.edit) }
          Button(preferences.queueWhenBusy ? "Turn off queuing" : "Queue when busy", systemImage: "text.append") {
            preferences.queueWhenBusy.toggle()
          }
        } label: { symbol("ellipsis") }
        .accessibilityLabel("Queued message actions")
      }
    }
  }

  private func symbol(_ name: String) -> some View {
    Image(systemName: name).font(.subheadline).foregroundStyle(.secondary)
      .frame(width: 38, height: 44).contentShape(Rectangle())
  }

  private var editor: some View {
    let value = edit ?? item.text
    return VStack(alignment: .leading, spacing: 4) {
      TextField("Edit queued message", text: Binding(get: { value }, set: { edit = $0 }), axis: .vertical)
        .lineLimit(1...4).textFieldStyle(.roundedBorder).font(.subheadline)
        .accessibilityLabel("Edit queued message")
      HStack {
        if !names.isEmpty { Label(names, systemImage: "paperclip").foregroundStyle(.secondary).lineLimit(1) }
        Spacer()
        Button("Cancel") { change(.cancel) }.padding(.horizontal, 8)
        Button("Save") { change(.save(value.trimmingCharacters(in: .whitespacesAndNewlines))) }
          .fontWeight(.semibold).foregroundStyle(Color.accentColor)
          .disabled(!FollowUpQueue.validEdit(value, item: item))
      }.font(.footnote).frame(minHeight: 32)
    }.padding(10)
  }
}
