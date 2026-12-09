import AppKit
import AxoProtocol
import Observation
import SwiftUI

/// Asks the app to show the Sessions window: a Dock click, another Axo handing over, setup.
@MainActor
@Observable
final class SessionsWindowRequests {
  static let shared = SessionsWindowRequests()
  static let windowID = "sessions"
  private(set) var revision = 0
  func request() { revision += 1 }
}

/// This Mac's open Sessions. Opening one attaches Ghostty to it; nothing renders here.
struct SessionsWindow: View {
  var sessions: SessionsModel
  var elicitations: ElicitationsModel

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text("Sessions").font(.headline)
        Spacer()
        Button {
          chooseFolder()
        } label: {
          Label("New Session…", systemImage: "plus")
        }
        .keyboardShortcut("n", modifiers: .command)
      }
      .padding(12)
      Divider()
      if sessions.sessions.isEmpty {
        ContentUnavailableView {
          Label("No open Sessions", systemImage: "terminal")
        } description: {
          Text("Run `axo` in Ghostty to start one here.")
        }
        .frame(maxHeight: .infinity)
      } else {
        List(sessions.sessions) { session in
          SessionRow(session: session, asking: elicitations.asking.contains(session.id))
            .contentShape(Rectangle())
            .onTapGesture(count: 2) { sessions.openInTerminal(session.id) }
            .contextMenu {
              Button("Open in Ghostty") { sessions.openInTerminal(session.id) }
              Button("Copy Attach Command") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString("axo attach \(session.id.rawValue)", forType: .string)
              }
            }
        }
        .listStyle(.inset)
      }
      if let message = footer {
        Divider()
        Text(message).font(.caption).foregroundStyle(.secondary).padding(8)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .frame(minWidth: 380, minHeight: 280)
  }

  private var footer: String? {
    if let error = sessions.errorMessage { return error }
    switch sessions.catalogConnection {
    case .live: return nil
    case .connecting: return "Connecting to axod…"
    case .reconnecting(let reason): return "Reconnecting to axod: \(reason)"
    }
  }

  private func chooseFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.prompt = "Start Session"
    guard panel.runModal() == .OK, let folder = panel.url else { return }
    sessions.startSession(inFolder: folder)
  }
}

private struct SessionRow: View {
  var session: TerminalSession
  var asking: Bool

  var body: some View {
    HStack(spacing: 8) {
      Text(session.emoji ?? "•").frame(width: 20)
      VStack(alignment: .leading, spacing: 1) {
        Text(session.displayName).lineLimit(1)
        Text(session.folderName).font(.caption).foregroundStyle(.secondary).lineLimit(1)
      }
      Spacer()
      if asking {
        Image(systemName: "bell.badge.fill").foregroundStyle(.orange)
          .accessibilityLabel("Waiting for you")
      }
      Circle().fill(color).frame(width: 7, height: 7).accessibilityLabel(statusLabel)
    }
    .padding(.vertical, 2)
  }

  private var color: Color {
    switch session.status {
    case .working: .blue
    case .needsAttention: .orange
    case .unavailable: .red
    case .starting: .gray
    case .ready, .none: .green
    }
  }

  private var statusLabel: String {
    switch session.status {
    case .working: "Working"
    case .needsAttention: "Needs attention"
    case .unavailable: "Unavailable"
    case .starting: "Starting"
    case .ready, .none: "Ready"
    }
  }
}
