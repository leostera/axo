import AxoMobileModel
import SwiftUI
import UIKit

struct ProviderSettingsCard: View {
  let provider: CloudProvider
  @State private var connection: CloudProviderConnection
  @State private var apiKey = ""
  @State private var cfAccountId = ""
  @State private var cfGatewayId = "default"
  @State private var code = ""
  let model: CloudProvidersModel
  @State private var adding = false
  @State private var label = ""
  @State private var copiedCode = false

  init(provider: CloudProvider, model: CloudProvidersModel) {
    self.provider = provider; self.model = model
    _connection = State(initialValue: CloudProviderConnection(provider: provider.id, service: model.service,
      onSnapshot: { model.adopt($0) }, onFailure: { model.report($0) }))
  }

  var body: some View {
    Form {
      Section {
        Label(provider.label, systemImage: "powerplug").font(.title2.bold())
        Text("Use your \(provider.label) accounts in Cloud Ask Axo. Each account has its own models and default thinking.")
          .foregroundStyle(.secondary)
        Text("\(provider.accounts.count) accounts").font(.caption).foregroundStyle(.secondary)
      }
      Section("Accounts") {
        ForEach(provider.accounts) { account in
          ProviderAccountStatus(account: account, model: model)
        }
        if !adding {
          Button("Add account", systemImage: "plus") { adding = true }
        }
      }
      if adding {
        Section("Add account") {
          if case .login = connection.form {} else {
            TextField("Account name (Personal, Work…)", text: $label)
              .disabled(connection.isBusy)
          }
          form
          if let notice = connection.notice {
            Text(notice).foregroundStyle(connection.hasError ? .orange : .secondary)
              .accessibilityIdentifier("provider-\(provider.id.rawValue)-notice")
          }
          Button("Cancel adding account", role: .cancel) { connection.cancel(); adding = false; label = "" }
        }
      }
      if let snapshot = model.snapshot {
        Section { ProviderCooldowns(snapshot: snapshot, model: model, provider: provider.id) }
      }
      Section {
        Text("Credentials stay with your Axo account, never in a chat or device storage. Accounts on your computers are managed separately.")
          .font(.footnote).foregroundStyle(.secondary)
      }
    }
    .scrollContentBackground(.hidden).background(ChatColors.background)
    .navigationTitle(provider.label).navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("provider-page-\(provider.id.rawValue)")
    .onChange(of: provider.accounts.map(\.accountId)) { _, _ in
      if connection.form == .none { adding = false; label = "" }
    }
    .onChange(of: connection.form) { _, _ in apiKey = ""; cfAccountId = ""; cfGatewayId = "default"; code = ""; copiedCode = false }
    .onDisappear { apiKey = ""; cfAccountId = ""; cfGatewayId = "default"; code = ""; connection.cancel() }
  }

  @ViewBuilder private var form: some View {
    switch connection.form {
    case .none: connectionActions
    case .apiKey: apiKeyForm
    case .login(let login): loginForm(login)
    }
  }

  @ViewBuilder private var connectionActions: some View {
    if provider.supportsDeviceLogin || provider.supportsOAuthCodeLogin {
      Button(connection.isBusy ? "Starting…" : provider.supportsDeviceLogin ? "Sign in with device code" : "Sign in with OAuth") {
        Task { await connection.start(label: label) }
      }.disabled(connection.isBusy)
    }
    if provider.supportsApiKey {
      Button(provider.id == .cloudflare ? "Use API token" : "Use API key") { connection.showAPIKey() }.disabled(connection.isBusy)
    }
  }

  private var apiKeyForm: some View {
    Group {
      SecureField(provider.id == .cloudflare ? "Cloudflare API token" : "API key", text: $apiKey)
        .textInputAutocapitalization(.never).autocorrectionDisabled().disabled(connection.isBusy)
        .accessibilityIdentifier("provider-api-key")
      if provider.id == .cloudflare {
        TextField("Account ID (32-char hex, optional if 1 account)", text: $cfAccountId)
          .textInputAutocapitalization(.never).autocorrectionDisabled().disabled(connection.isBusy)
        TextField("Gateway ID (default)", text: $cfGatewayId)
          .textInputAutocapitalization(.never).autocorrectionDisabled().disabled(connection.isBusy)
        Text("Create a Cloudflare API token with Account → AI Gateway → Run permission.")
          .font(.footnote).foregroundStyle(.secondary)
      }
      Text("Sent securely to your Axo account. Not saved on this device or added to a chat.")
        .font(.footnote).foregroundStyle(.secondary)
      Button(connection.isBusy ? "Connecting…" : "Connect") {
        let credential = apiKey; apiKey = ""
        let accountId = provider.id == .cloudflare ? cfAccountId : nil
        let gatewayId = provider.id == .cloudflare ? cfGatewayId : nil
        Task { await connection.connectAPIKey(credential, label: label, cloudflareAccountId: accountId, cloudflareGatewayId: gatewayId) }
      }.disabled(connection.isBusy || (try? CloudProvidersClient.credential(apiKey, key: true)) == nil)
      Button("Cancel", role: .cancel) { apiKey = ""; cfAccountId = ""; cfGatewayId = "default"; connection.cancel() }
    }
  }

  @ViewBuilder private func loginForm(_ login: CloudProviderLogin) -> some View {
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
