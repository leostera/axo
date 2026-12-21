import AxoProtocol
import SwiftUI

/// Agent-provided context, not lifecycle status. Empty metadata takes no room in compact rows.
struct SessionDetails: View {
  let session: RemoteSession

  var body: some View {
    if session.purpose != nil || session.statusText != nil {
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
