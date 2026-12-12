import AppKit
import AxoProtocol
import SwiftUI

/// One picker per app and one native conversation per session. Closing a window
/// detaches its reader but never closes the daemon's session.
@MainActor
final class BubbleWindows: NSObject, NSWindowDelegate {
  private let sessions: SessionsModel
  private var picker: NSPanel?
  private var chats: [SessionID: (window: NSWindow, chat: BubbleChat)] = [:]
  private var creating: Task<Void, Never>?

  init(sessions: SessionsModel) { self.sessions = sessions }

  func show(at point: CGPoint) {
    if let picker {
      picker.makeKeyAndOrderFront(nil)
      NSApp.activate()
      return
    }
    let panel = NSPanel(
      contentRect: Self.pickerFrame(at: point, in: NSScreen.screens.first { $0.frame.contains(point) }?.visibleFrame
        ?? NSScreen.main?.visibleFrame ?? .zero),
      styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
    panel.title = "Axo Bubble"
    panel.titleVisibility = .hidden
    panel.titlebarAppearsTransparent = true
    panel.isMovableByWindowBackground = true
    panel.isReleasedWhenClosed = false
    panel.level = .floating
    panel.hidesOnDeactivate = false
    panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
    panel.delegate = self
    let view = BubblePicker(sessions: sessions, select: { [weak self] id, draft in
      self?.open(id, draft: draft)
    }, create: { [weak self] draft, failure in
      self?.start(draft: draft, failure: failure)
    }, dismiss: { [weak panel] in panel?.close() })
    panel.contentView = NSHostingView(rootView: view)
    picker = panel
    panel.makeKeyAndOrderFront(nil)
    NSApp.activate()
  }

  static func pickerFrame(at point: CGPoint, in area: CGRect) -> CGRect {
    let width = min(420, area.width), height = min(390, area.height)
    let left = point.x - width - 52
    let x = left >= area.minX ? left : point.x + 52
    return CGRect(x: max(area.minX, min(area.maxX - width, x)),
                  y: max(area.minY, min(area.maxY - height, point.y - height / 2)), width: width, height: height)
  }

  private func start(draft: String, failure: @escaping (String) -> Void) {
    guard creating == nil else { return }
    creating = Task { [weak self] in
      guard let self else { return }
      do {
        let id = try await sessions.createChat()
        guard !Task.isCancelled else { return }
        creating = nil
        open(id, draft: draft)
      } catch {
        guard !Task.isCancelled else { return }
        creating = nil
        failure(error.localizedDescription)
      }
    }
  }

  private func open(_ id: SessionID, draft: String) {
    guard let session = sessions.session(for: id), let client = sessions.catalogClient else { return }
    picker?.close()
    if let existing = chats[id] {
      existing.window.deminiaturize(nil)
      existing.window.makeKeyAndOrderFront(nil)
      NSApp.activate()
      return
    }
    let chat = BubbleChat(session: session, client: client)
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 540, height: 660),
      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = session.displayName
    window.titlebarAppearsTransparent = true
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 390, height: 420)
    window.delegate = self
    window.contentView = NSHostingView(rootView: BubbleConversation(
      sessions: sessions, id: id, chat: chat, draft: draft,
      rename: { [weak window] name in window?.title = name }))
    chats[id] = (window, chat)
    chat.start()
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
  }

  func windowWillClose(_ notification: Notification) {
    guard let window = notification.object as? NSWindow else { return }
    if window === picker {
      creating?.cancel()
      creating = nil
      picker = nil
      window.contentView = nil
    } else if let id = chats.first(where: { $0.value.window === window })?.key {
      chats.removeValue(forKey: id)?.chat.stop()
    }
  }
}
