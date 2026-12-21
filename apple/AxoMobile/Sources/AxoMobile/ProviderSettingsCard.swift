import AxoMobileModel
import SwiftUI
import UIKit

struct ProviderSettingsCard: View {
  let provider: CloudProvider
  @State private var connection: CloudProviderConnection
  @State private var apiKey = ""
  @State private var code = ""
  @State private var confirmingDisconnect = false
  @State private var copiedCode = false

  init(provider: CloudProvider, model: CloudProvidersModel) {
    self.provider = provider
    _connection = State(initialValue: CloudProviderConnection(provider: provider.id, service: model.service,
      onSnapshot: { model.adopt($0) }, onFailure: { model.report($0) }))
  }

  var body: some View {
    Section {
      LabeledContent("Status", value: provider.connected ? "Connected" : "Not connected")
      if provider.connected {
        if provider.authKind == .appOAuth {
          Text("Connected via ChatGPT App").foregroundStyle(.secondary)
          Text("Disconnecting here only removes Cloud Ask Axo access. Your ChatGPT App stays connected in Settings → Apps.")
            .font(.footnote).foregroundStyle(.secondary)
        } else {
          Text(provider.authKind == .apiKey ? "API key" : "Signed in").foregroundStyle(.secondary)
        }
        if let account = provider.accountLabel { Text(account).foregroundStyle(.secondary) }
        if let hint = provider.keyHint { Text(hint).font(.footnote.monospaced()).foregroundStyle(.secondary) }
        if let expiry = provider.expiresAt {
          TimelineView(.periodic(from: .now, by: 60)) { timeline in
            let date = Date(timeIntervalSince1970: expiry / 1000)
            if date <= timeline.date { Text("Sign-in expired").foregroundStyle(.orange) }
            else { Text("Expires \(date.formatted())").font(.footnote).foregroundStyle(.secondary) }
          }
        }
      }
      form
      if let notice = connection.notice {
        Text(notice).foregroundStyle(connection.hasError ? .orange : .secondary)
          .accessibilityIdentifier("provider-\(provider.id.rawValue)-notice")
      }
    } header: {
      Text(provider.label)
    }
    .accessibilityIdentifier("provider-\(provider.id.rawValue)")
    .confirmationDialog("Disconnect \(provider.label)?", isPresented: $confirmingDisconnect, titleVisibility: .visible) {
      Button("Disconnect", role: .destructive) { Task { await connection.disconnect() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(provider.authKind == .appOAuth
        ? "This only removes Cloud Ask Axo access and any cloud default using this provider. Your ChatGPT App stays connected in Settings → Apps."
        : "Its saved credential and any cloud default using this provider will be removed. Existing chats stay unchanged.")
    }
    .onChange(of: connection.form) { _, _ in apiKey = ""; code = ""; copiedCode = false }
    .onDisappear { apiKey = ""; code = ""; connection.cancel() }
  }

  @ViewBuilder private var form: some View {
    switch connection.form {
    case .none:
      if provider.connected {
        Button("Test connection") { Task { await connection.test() } }.disabled(connection.isBusy)
        Button("Disconnect", role: .destructive) { confirmingDisconnect = true }.disabled(connection.isBusy)
      } else {
        if provider.supportsDeviceLogin || provider.supportsOAuthCodeLogin {
          Button(connection.isBusy ? "Starting…" : "Sign in") { Task { await connection.start() } }
            .disabled(connection.isBusy)
        }
        if provider.supportsApiKey {
          Button("Use API key") { connection.showAPIKey() }.disabled(connection.isBusy)
        }
      }
    case .apiKey:
      SecureField("API key", text: $apiKey)
        .textInputAutocapitalization(.never).autocorrectionDisabled().disabled(connection.isBusy)
        .accessibilityIdentifier("provider-api-key")
      Text("Sent securely to your Axo account. Not saved on this device or added to a chat.")
        .font(.footnote).foregroundStyle(.secondary)
      Button(connection.isBusy ? "Connecting…" : "Connect") {
        let credential = apiKey; apiKey = ""
        Task { await connection.connectAPIKey(credential) }
      }.disabled(connection.isBusy || (try? CloudProvidersClient.credential(apiKey, key: true)) == nil)
      Button("Cancel", role: .cancel) { apiKey = ""; connection.cancel() }
    case .login(let login):
      if case .deviceCode(_, let userCode, _, _, _) = login {
        Text("Open the sign-in page and enter this code:").font(.footnote)
        HStack {
          Text(userCode).font(.title3.monospaced()).textSelection(.enabled)
            .accessibilityLabel("Device sign-in code: \(userCode)")
          Spacer()
          Button(copiedCode ? "Copied" : "Copy code") {
            UIPasteboard.general.string = userCode; copiedCode = true
          }
        }
      }
      Link("Open sign-in page", destination: login.url)
      if case .oauthCode = login {
        SecureField("Authorization code (code#state)", text: $code)
          .textInputAutocapitalization(.never).autocorrectionDisabled().disabled(connection.isBusy)
        Text("After approving, paste the entire code from the sign-in page, including #state if shown. Anthropic requires the full code#state string.")
          .font(.footnote).foregroundStyle(.secondary)
        Button(connection.isBusy ? "Connecting…" : "Complete sign-in") {
          let authorization = code; code = ""
          Task { await connection.complete(code: authorization) }
        }.disabled(connection.isBusy || (try? CloudProvidersClient.credential(code, key: false)) == nil)
      } else {
        Text("Waiting for approval… This page connects automatically.").font(.footnote).foregroundStyle(.secondary)
      }
      Text("Expires \(Date(timeIntervalSince1970: login.expiresAt / 1000).formatted(date: .omitted, time: .shortened)).")
        .font(.footnote).foregroundStyle(.secondary)
      Button("Cancel sign-in", role: .cancel) { code = ""; connection.cancel() }
    }
  }
}
