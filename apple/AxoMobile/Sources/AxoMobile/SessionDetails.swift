import AxoMobileModel
import AxoProtocol
import SwiftUI

/// Context is wrapped in navigation, while the compact conversation header keeps its own layout.
struct SessionDetails: View {
  let session: RemoteSession
  var wrap = false

  var body: some View {
    if wrap {
      let description = SessionDescription(purpose: session.purpose, statusText: session.statusText)
      if !description.fullText.isEmpty {
        Text(description.text)
          .font(.caption).foregroundStyle(.secondary).lineLimit(nil)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityLabel(description.fullText)
          .accessibilityIdentifier("session-description")
      }
    } else if session.purpose != nil || session.statusText != nil {
      VStack(alignment: .leading, spacing: 1) {
        if let purpose = session.purpose {
          Text(purpose).accessibilityLabel("Purpose: \(purpose)")
            .accessibilityIdentifier("session-purpose")
        }
        if let status = session.statusText {
          Text(status).accessibilityLabel("Progress: \(status)")
            .accessibilityIdentifier("session-status-text")
        }
      }
      .font(.caption).foregroundStyle(.secondary).lineLimit(1)
    }
  }
}
