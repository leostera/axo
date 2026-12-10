import AppKit
import AxoProtocol
import AxoSearch
import Carbon.HIToolbox
import SwiftUI

/// One thing Quick Open can do.
enum QuickOpenItem: Identifiable, Equatable {
  /// Attach Ghostty to an open Session.
  case session(TerminalSession)
  /// Start a Session in a folder this Mac already works in.
  case newSession(folder: String)
  /// Start a Session in a folder the person picks.
  case chooseFolder

  var id: String {
    switch self {
    case .session(let session): "session:\(session.id.rawValue)"
    case .newSession(let folder): "folder:\(folder)"
    case .chooseFolder: "choose"
    }
  }

  var document: SearchDocument {
    switch self {
    case .session(let session):
      SearchDocument(
        title: session.displayName, subtitle: session.folder,
        keywords: [session.id.rawValue, session.emoji ?? "", "session"])
    case .newSession(let folder):
      SearchDocument(
        title: "New Session in \((folder as NSString).lastPathComponent)", subtitle: folder,
        keywords: ["new", "start", "create"])
    case .chooseFolder:
      SearchDocument(title: "New Session in Folder…", keywords: ["new", "start", "create", "folder"])
    }
  }

  /// Open Sessions most recent first, then one new-Session entry per folder they work in.
  static func all(for sessions: [TerminalSession]) -> [QuickOpenItem] {
    var folders: [String] = []
    for session in sessions where !folders.contains(session.folder) { folders.append(session.folder) }
    return sessions.map(QuickOpenItem.session) + folders.map { .newSession(folder: $0) } + [.chooseFolder]
  }
}

/// A Spotlight-like panel over every Axo window and app: type to find a Session or a folder.
@MainActor
final class QuickOpen {
  static let shared = QuickOpen()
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
    let panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: 620, height: 380),
      styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel],
      backing: .buffered, defer: false)
    panel.titleVisibility = .hidden
    panel.titlebarAppearsTransparent = true
    panel.isMovableByWindowBackground = true
    panel.level = .floating
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.contentView = NSHostingView(
      rootView: QuickOpenView(
        items: QuickOpenItem.all(for: sessions.sessions),
        choose: { [weak self] item in self?.perform(item) },
        cancel: { [weak self] in self?.close() }))
    if let screen = NSScreen.main {
      let frame = screen.visibleFrame
      panel.setFrameOrigin(NSPoint(x: frame.midX - 310, y: frame.maxY - frame.height * 0.28 - 380))
    }
    self.panel?.orderOut(nil)
    self.panel = panel
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
  }

  func close() {
    panel?.orderOut(nil)
    panel = nil
  }

  private func perform(_ item: QuickOpenItem) {
    close()
    guard let sessions else { return }
    switch item {
    case .session(let session):
      sessions.openInTerminal(session.id)
    case .newSession(let folder):
      sessions.startSession(inFolder: URL(fileURLWithPath: folder))
    case .chooseFolder:
      let open = NSOpenPanel()
      open.canChooseDirectories = true
      open.canChooseFiles = false
      open.prompt = "Start Session"
      NSApp.activate(ignoringOtherApps: true)
      if open.runModal() == .OK, let folder = open.url { sessions.startSession(inFolder: folder) }
    }
  }
}

struct QuickOpenView: View {
  let items: [QuickOpenItem]
  let choose: (QuickOpenItem) -> Void
  let cancel: () -> Void
  @State private var query = ""
  @State private var selection = 0
  @FocusState private var focused: Bool

  private var results: [QuickOpenItem] {
    SearchIndex(items, document: \.document).search(SearchQuery(query)).map(\.item)
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
        TextField("Find a Session or start one…", text: $query)
          .textFieldStyle(.plain)
          .font(.title3)
          .focused($focused)
          .onSubmit(submit)
      }
      .padding(14)
      Divider()
      ScrollViewReader { proxy in
        List(Array(results.enumerated()), id: \.element.id) { index, item in
          QuickOpenRow(item: item, selected: index == selection)
            .id(index)
            .contentShape(Rectangle())
            .onTapGesture { choose(item) }
            .listRowBackground(index == selection ? Color.accentColor.opacity(0.18) : Color.clear)
        }
        .listStyle(.plain)
        .onChange(of: selection) { _, index in proxy.scrollTo(index) }
      }
      Divider()
      Text("↩ open in Ghostty   esc close")
        .font(.caption).foregroundStyle(.secondary).padding(6)
    }
    .background(.regularMaterial)
    .onAppear { focused = true }
    .onChange(of: query) { selection = 0 }
    .onKeyPress(.downArrow) { move(1) }
    .onKeyPress(.upArrow) { move(-1) }
    .onKeyPress(.escape) {
      cancel()
      return .handled
    }
  }

  private func move(_ delta: Int) -> KeyPress.Result {
    let count = results.count
    guard count > 0 else { return .handled }
    selection = (selection + delta + count) % count
    return .handled
  }

  private func submit() {
    let results = self.results
    guard results.indices.contains(selection) else { return }
    choose(results[selection])
  }
}

private struct QuickOpenRow: View {
  let item: QuickOpenItem
  let selected: Bool

  var body: some View {
    HStack(spacing: 10) {
      icon.frame(width: 22)
      VStack(alignment: .leading, spacing: 1) {
        Text(item.document.title).lineLimit(1)
        if !item.document.subtitle.isEmpty {
          Text(item.document.subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            .truncationMode(.head)
        }
      }
    }
    .padding(.vertical, 3)
  }

  @ViewBuilder private var icon: some View {
    switch item {
    case .session(let session):
      if let emoji = session.emoji { Text(emoji) } else { Image(systemName: "bubble.left") }
    case .newSession: Image(systemName: "plus.circle")
    case .chooseFolder: Image(systemName: "folder.badge.plus")
    }
  }
}
