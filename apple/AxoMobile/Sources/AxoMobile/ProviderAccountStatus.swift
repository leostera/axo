import AxoMobileModel
import SwiftUI

/// Public account labels and redacted hints only; no transient sign-in form state.
struct ProviderAccountStatus: View {
  let provider: CloudProvider

  var body: some View {
    LabeledContent("Status", value: provider.connected ? "Connected" : "Not connected")
    if provider.connected {
      authentication
      if let account = provider.accountLabel { Text(account).foregroundStyle(.secondary) }
      if let hint = provider.keyHint { Text(hint).font(.footnote.monospaced()).foregroundStyle(.secondary) }
      expiry
    }
  }

  @ViewBuilder private var authentication: some View {
    if provider.authKind == .appOAuth {
      Text("Connected via ChatGPT App").foregroundStyle(.secondary)
      Text("Disconnecting here only removes Cloud Ask Axo access. Your ChatGPT App stays connected in Settings → Apps.")
        .font(.footnote).foregroundStyle(.secondary)
    } else {
      Text(provider.authKind == .apiKey ? "API key" : "Signed in").foregroundStyle(.secondary)
    }
  }

  @ViewBuilder private var expiry: some View {
    if let expiry = provider.expiresAt {
      TimelineView(.periodic(from: .now, by: 60)) { timeline in
        let date = Date(timeIntervalSince1970: expiry / 1000)
        if date <= timeline.date { Text("Sign-in expired").foregroundStyle(.orange) }
        else { Text("Expires \(date.formatted())").font(.footnote).foregroundStyle(.secondary) }
      }
    }
  }
}
