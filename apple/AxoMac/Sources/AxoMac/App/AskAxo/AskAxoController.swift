import AppKit
import SwiftUI

/// Owns the single unified Ask Axo window and coordinates global voice dictation
/// (hold-to-talk and open-mic) with the window lifecycle.
@MainActor
final class AskAxoController: NSObject, NSWindowDelegate {
  let dictation: AssistantDictation
  private var window: NSWindow?

  var isWindowOpen: Bool { window != nil }
  var isOpenMicActive: Bool { dictation.isOpenMicActive }

  init(dictation: AssistantDictation? = nil) {
    self.dictation = dictation ?? AssistantDictation()
  }

  func show() {
    if let window {
      dictation.bridge.focusAssistant()
      window.deminiaturize(nil)
      window.makeKeyAndOrderFront(nil)
      NSApp.activate()
      return
    }
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 540, height: 660),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = "Ask Axo"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 390, height: 420)
    window.delegate = self
    window.center()
    window.contentView = NSHostingView(rootView: AskAxoView(dictation: dictation))

    let accessory = NSTitlebarAccessoryViewController()
    accessory.layoutAttribute = .right
    let controls = NSHostingView(
      rootView: AskAxoTitlebarControls(
        dictation: dictation,
        openInBrowser: { NSWorkspace.shared.open(AskAxoView.browserURL) }
      )
    )
    controls.frame.size = NSSize(width: 72, height: 28)
    accessory.view = controls
    window.addTitlebarAccessoryViewController(accessory)

    self.window = window
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
  }

  func beginHoldDictation() {
    // Start capturing immediately; don't wait for a cold WebKit launch before catching the first words.
    dictation.beginHold()
    show()
  }

  func endHoldDictation() {
    dictation.endHold()
  }

  func toggleOpenMic() {
    let wasActive = dictation.isOpenMicActive
    dictation.toggleOpenMic()
    if !wasActive && dictation.isOpenMicActive {
      show()
    }
  }

  func sendOpenMic() {
    dictation.sendOpenMic()
  }

  func cancelDictation() {
    dictation.cancelCapture()
  }

  func windowWillClose(_ notification: Notification) {
    guard let closing = notification.object as? NSWindow, closing === window else { return }
    dictation.reset()
    window = nil
    closing.contentView = nil
  }
}

/// Titlebar controls for Ask Axo: dedicated Open Mic toggle + Open in Browser.
private struct AskAxoTitlebarControls: View {
  let dictation: AssistantDictation
  let openInBrowser: () -> Void

  var body: some View {
    HStack(spacing: 4) {
      Button {
        dictation.toggleOpenMic()
      } label: {
        Image(systemName: dictation.isOpenMicActive ? "mic.fill" : "mic")
          .foregroundStyle(dictation.isOpenMicActive ? Color.pink : Color.secondary)
          .frame(width: 28, height: 24)
          .background(
            dictation.isOpenMicActive ? Color.pink.opacity(0.16) : Color.clear,
            in: RoundedRectangle(cornerRadius: 6)
          )
      }
      .buttonStyle(.plain)
      .disabled(dictation.state == .sending || dictation.state == .finalizing || dictation.isHolding)
      .help(dictation.isOpenMicActive ? "Stop Open Mic and Send" : "Toggle Open Mic (Double-tap ⌥)")
      .accessibilityLabel(dictation.isOpenMicActive ? "Stop Open Mic" : "Start Open Mic")

      Button(action: openInBrowser) {
        Image(systemName: "safari")
          .foregroundStyle(.secondary)
          .frame(width: 28, height: 24)
      }
      .buttonStyle(.plain)
      .help("Open in Browser")
      .accessibilityLabel("Open in Browser")
    }
    .padding(.trailing, 8)
  }
}
