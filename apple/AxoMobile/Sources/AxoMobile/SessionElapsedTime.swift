import AxoMobileModel
import AxoProtocol
import SwiftUI

/// Only this small subtree ticks; status clocks never invalidate a menu, project rail or feed.
struct SessionElapsedTime: View {
  let session: RemoteSession
  var fallback: Date?

  var body: some View {
    let statusSince = SessionStatusDuration.since(session)
    if let since = statusSince ?? fallback {
      TimelineView(.periodic(from: .now, by: 30)) { context in
        Text(statusSince == nil
          ? ChatMenu.age(of: since, now: context.date)
          : SessionStatusDuration.text(since: since, now: context.date))
          .font(.caption.monospacedDigit()).foregroundStyle(.secondary).fixedSize()
          .help(SessionStatusDuration.description(since: since, now: context.date,
            working: session.status == .working || session.status == .starting))
          .accessibilityIdentifier(session.status == .working ? "session-working-duration" : "session-idle-duration")
      }
    }
  }
}
