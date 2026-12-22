import AppKit
import AxoProtocol
import AxoSearch
import Carbon.HIToolbox
import SwiftUI

/// One row of the Sessions panel.
enum QuickOpenItem: Identifiable, Equatable {
  /// Attach Ghostty to an open Session.
  case session(TerminalSession)
  /// Start a Session in the home folder, named after what was typed, if anything.
  case newSession(name: String?)

  var id: String {
    switch self {
    case .session(let session): "session:\(session.id.rawValue)"
    case .newSession: "new"
    }
  }

  var title: String {
    switch self {
    case .session(let session): session.displayName
    case .newSession(let name?): "New Session “\(name)”"
    case .newSession(nil): "New Session"
    }
  }

  var subtitle: String {
    switch self {
    case .session(let session): session.folderName
    case .newSession: "in your home folder"
    }
  }

  var icon: QuickOpenIcon { QuickOpenIcon(self) }

  /// Open Sessions most recent first, narrowed by `query`, then a new Session named after it.
  /// With nothing found, the new Session is the only row, so Return starts it.
  static func results(for sessions: [TerminalSession], query: String) -> [QuickOpenItem] {
    let name = TypedSessionName.from(query)
    let found =
      name == nil
      ? sessions
      : SearchIndex(sessions, document: \.searchDocument).search(SearchQuery(query)).map(\.item)
    return found.map(QuickOpenItem.session) + [.newSession(name: name)]
  }
}

/// The leading icon for a QuickOpen row: trimmed session emoji, then agent brand logo, then muted
/// chat bubble; new Session uses the compose icon, matching Web & iOS.
enum QuickOpenIcon: Equatable {
  static let fallbackSystemImage = "bubble.left"
  static let newSessionSystemImage = "square.and.pencil"

  case emoji(String)
  case agent(CodingAgent)
  case fallback
  case newSession

  init(_ item: QuickOpenItem) {
    switch item {
    case .session(let session):
      if let emoji = session.emoji?.trimmingCharacters(in: .whitespacesAndNewlines), !emoji.isEmpty {
        self = .emoji(emoji)
      } else if let agent = session.agent {
        self = .agent(agent)
      } else {
        self = .fallback
      }
    case .newSession:
      self = .newSession
    }
  }
}

extension TerminalSession {
  fileprivate var searchDocument: SearchDocument {
    SearchDocument(
      title: displayName, subtitle: folder, keywords: [id.rawValue, emoji ?? "", "session"])
  }
}

/// A Session name typed by the person, as axod accepts it: trimmed, no control characters, at
/// most 80 UTF-16 units. Nil when nothing remains.
enum TypedSessionName {
  static func from(_ text: String) -> String? {
    let cleaned = String(
      String.UnicodeScalarView(text.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) })
    ).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty else { return nil }
    var name = ""
    for character in cleaned where name.utf16.count + String(character).utf16.count <= 80 {
      name.append(character)
    }
    return name.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

/// Spotlight for Sessions: centered on the main screen over every app, recent Sessions first.
/// Type to narrow them; Return opens the selection in Ghostty, or starts a new Session named
/// after the text when nothing matches. ⌥Space anywhere, a Dock click and the menu show it.
@MainActor
final class QuickOpen: NSObject, NSWindowDelegate {
  static let shared = QuickOpen()
  static let size = NSSize(width: 680, height: 460)
  private var panel: NSPanel?
  private var hotKey: EventHotKeyRef?
  private var handler: EventHandlerRef?
  private weak var sessions: SessionsModel?

  /// Registers ⌥Space system-wide. Carbon hot keys need no Accessibility permission.
  func install(sessions: SessionsModel) {
    self.sessions = sessions
    guard hotKey == nil else { return }
    var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(
      GetApplicationEventTarget(),
      { _, _, _ in
        DispatchQueue.main.async { MainActor.assumeIsolated { QuickOpen.shared.toggle() } }
        return noErr
      }, 1, &spec, nil, &handler)
    let id = EventHotKeyID(signature: OSType(0x4158_4F51), id: 1)  // "AXOQ"
    RegisterEventHotKey(
      UInt32(kVK_Space), UInt32(optionKey), id, GetApplicationEventTarget(), 0, &hotKey)
  }

  func toggle() {
    if let panel, panel.isVisible { close() } else { show() }
  }

  func show() {
    guard let sessions else { return }
    close()
    let panel = SpotlightPanel(
      contentRect: NSRect(origin: .zero, size: Self.size),
      styleMask: [.borderless, .nonactivatingPanel, .fullSizeContentView],
      backing: .buffered, defer: false)
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.delegate = self
    panel.contentView = NSHostingView(
      rootView: QuickOpenView(
        sessions: sessions,
        choose: { [weak self] item in self?.perform(item) },
        cancel: { [weak self] in self?.close() }))
    panel.setFrameOrigin(Self.origin(for: Self.size, on: (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame))
    self.panel = panel
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    panel.invalidateShadow()
  }

  /// Centered horizontally, and a little above center like Spotlight.
  static func origin(for size: NSSize, on screen: NSRect?) -> NSPoint {
    guard let screen else { return .zero }
    return NSPoint(
      x: (screen.midX - size.width / 2).rounded(),
      y: (screen.midY - size.height / 2 + screen.height * 0.08).rounded())
  }

  func close() {
    panel?.delegate = nil
    panel?.orderOut(nil)
    panel = nil
  }

  /// Like Spotlight, it goes away as soon as you click elsewhere.
  func windowDidResignKey(_ notification: Notification) {
    close()
  }

  private func perform(_ item: QuickOpenItem) {
    close()
    guard let sessions else { return }
    switch item {
    case .session(let session): sessions.openInTerminal(session.id)
    case .newSession(let name): sessions.startSession(named: name)
    }
  }
}

/// A borderless panel still takes the keyboard.
private final class SpotlightPanel: NSPanel {
  override var canBecomeKey: Bool { true }
}

struct QuickOpenView: View {
  var sessions: SessionsModel
  let choose: (QuickOpenItem) -> Void
  let cancel: () -> Void
  @State private var query = ""
  @State private var selection = 0
  @FocusState private var focused: Bool

  private var results: [QuickOpenItem] {
    QuickOpenItem.results(for: sessions.sessions, query: query)
  }

  var body: some View {
    let results = self.results
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        Image(systemName: "magnifyingglass").font(.title2).foregroundStyle(.secondary)
        TextField("Find a Session, or type to start one", text: $query)
          .textFieldStyle(.plain)
          .font(.system(size: 24))
          .focused($focused)
          .onSubmit { submit(results) }
      }
      .padding(.horizontal, 20)
      .padding(.vertical, 16)
      Divider().padding(.horizontal, 14)
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(spacing: 2) {
            ForEach(Array(results.enumerated()), id: \.element.id) { index, item in
              QuickOpenRow(
                item: item, selected: index == selection,
                asking: asking(item))
                .id(index)
                .contentShape(Rectangle())
                .onTapGesture { choose(item) }
                .contextMenu { contextMenu(for: item) }
            }
          }
          .padding(8)
        }
        .onChange(of: selection) { _, index in proxy.scrollTo(index) }
      }
      if let message = footer {
        Text(message).font(.caption).foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 20).padding(.bottom, 8)
      }
      HStack {
        Text("↩ open   ⌘↩ new Session   esc close")
      }
      .font(.caption).foregroundStyle(.secondary).padding(.bottom, 10)
    }
    .frame(width: QuickOpen.size.width, height: QuickOpen.size.height)
    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 22, style: .continuous)
        .strokeBorder(Color.primary.opacity(0.12), lineWidth: 1))
    .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    .onAppear { focused = true }
    .onChange(of: query) { selection = 0 }
    .onKeyPress(.downArrow) { move(1) }
    .onKeyPress(.upArrow) { move(-1) }
    .onKeyPress(.escape) {
      cancel()
      return .handled
    }
    .onKeyPress(.return, phases: .down) { press in
      guard press.modifiers.contains(.command) else { return .ignored }
      choose(.newSession(name: TypedSessionName.from(query)))
      return .handled
    }
  }

  private var footer: String? {
    if let error = sessions.errorMessage { return error }
    switch sessions.catalogConnection {
    case .live: return nil
    case .connecting: return "Connecting to axod…"
    case .reconnecting(let reason): return "Reconnecting to axod: \(reason)"
    }
  }

  private func asking(_ item: QuickOpenItem) -> Bool {
    if case .session(let session) = item { return sessions.elicitations.asking.contains(session.id) }
    return false
  }

  @ViewBuilder private func contextMenu(for item: QuickOpenItem) -> some View {
    if case .session(let session) = item {
      Button("Open in Ghostty") { choose(item) }
      Button("Copy Attach Command") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("axo attach \(session.id.rawValue)", forType: .string)
      }
    }
  }

  private func move(_ delta: Int) -> KeyPress.Result {
    let count = results.count
    guard count > 0 else { return .handled }
    selection = (selection + delta + count) % count
    return .handled
  }

  private func submit(_ results: [QuickOpenItem]) {
    guard results.indices.contains(selection) else { return }
    choose(results[selection])
  }
}

private struct QuickOpenRow: View {
  let item: QuickOpenItem
  let selected: Bool
  let asking: Bool

  var body: some View {
    HStack(spacing: 12) {
      icon.font(.title2).frame(width: 32)
      VStack(alignment: .leading, spacing: 2) {
        Text(item.title).font(.system(size: 16)).lineLimit(1)
        Text(item.subtitle).font(.callout).foregroundStyle(.secondary).lineLimit(1)
          .truncationMode(.head)
      }
      Spacer()
      if case .session(let session) = item {
        if asking {
          Image(systemName: "bell.badge.fill").foregroundStyle(.orange)
            .accessibilityLabel("Waiting for you")
        }
        Circle().fill(SessionStatusStyle.color(session.status)).frame(width: 8, height: 8)
          .accessibilityLabel(SessionStatusStyle.label(session.status))
      } else {
        Text("⌘↩").font(.caption).foregroundStyle(.secondary)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .fill(selected ? Color.primary.opacity(0.12) : .clear))
  }

  @ViewBuilder private var icon: some View {
    switch item.icon {
    case .emoji(let emoji):
      Text(emoji)
    case .agent(let agent):
      Image(agent.logoName).resizable().scaledToFit().frame(width: 22, height: 22)
    case .fallback:
      Image(systemName: QuickOpenIcon.fallbackSystemImage).foregroundStyle(.secondary)
    case .newSession:
      Image(systemName: QuickOpenIcon.newSessionSystemImage).foregroundStyle(.secondary)
    }
  }
}

/// How a Session's status reads in lists.
enum SessionStatusStyle {
  static func color(_ status: TerminalSessionStatus?) -> Color {
    switch status {
    case .working: .blue
    case .needsAttention: .orange
    case .unavailable: .red
    case .starting: .gray
    case .ready, .none: .green
    }
  }

  static func label(_ status: TerminalSessionStatus?) -> String {
    switch status {
    case .working: "Working"
    case .needsAttention: "Needs attention"
    case .unavailable: "Unavailable"
    case .starting: "Starting"
    case .ready, .none: "Ready"
    }
  }
}
