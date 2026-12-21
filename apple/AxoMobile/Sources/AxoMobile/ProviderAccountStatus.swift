import AxoMobileModel
import SwiftUI

/// Every action is tied to this account, never the provider's legacy summary identity.
struct ProviderAccountStatus: View {
  let account: CloudProviderAccount
  let model: CloudProvidersModel
  @State private var connection: CloudProviderConnection
  @State private var renaming = false
  @State private var label: String
  @State private var modelID: String
  @State private var thinking: CloudThinking?
  @State private var confirmingRemove = false

  init(account: CloudProviderAccount, model: CloudProvidersModel) {
    self.account = account; self.model = model
    _connection = State(initialValue: CloudProviderConnection(provider: account.provider, service: model.service,
      onSnapshot: { model.adopt($0) }, onFailure: { model.report($0) }))
    // Drafts follow their own server value, not unrelated snapshot refreshes.
    _label = State(initialValue: account.label)
    _modelID = State(initialValue: account.defaultModel?.model ?? "")
    _thinking = State(initialValue: account.defaultModel?.thinking)
  }

  private var authLabel: String {
    switch account.authKind {
    case .apiKey: "API key"
    case .deviceCode: "Device sign-in"
    case .oauthCode: "OAuth"
    case .appOAuth: "ChatGPT App"
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Label(account.label, systemImage: "person.crop.circle").font(.headline)
        Spacer()
        Image(systemName: account.connected ? "checkmark.circle.fill" : "circle")
          .foregroundStyle(account.connected ? .green : .secondary)
          .accessibilityLabel(account.connected ? "Connected" : "Disconnected")
      }
      Text(authLabel).font(.caption.weight(.medium))
        .padding(.horizontal, 8).padding(.vertical, 4)
        .background(ChatColors.inset, in: Capsule())
      if let hint = account.keyHint { Text(hint).font(.caption.monospaced()).foregroundStyle(.secondary) }
      if let url = account.baseUrl { Text(url.absoluteString).font(.caption).foregroundStyle(.secondary) }
      cooldownBadge
      if let expiry = account.expiresAt {
        TimelineView(.periodic(from: .now, by: 60)) { timeline in
          let date = Date(timeIntervalSince1970: expiry / 1000)
          Text(date <= timeline.date ? "Sign-in expired" : "Expires \(date.formatted())")
            .font(.caption).foregroundStyle(.secondary)
        }
      }
      if account.authKind == .appOAuth {
        Text("Removing here only removes Cloud Ask Axo access. Your ChatGPT App stays connected in Settings → Apps.")
          .font(.footnote).foregroundStyle(.secondary)
      }
      ViewThatFits(in: .horizontal) {
        HStack { actions }
        VStack(alignment: .leading) { actions }
      }
      if renaming {
        TextField("Account name", text: $label).textInputAutocapitalization(.never).autocorrectionDisabled()
        HStack {
          Button("Save name") { Task { await connection.rename(accountId: account.accountId, label: label) } }
            .disabled((try? CloudProvidersClient.accountLabel(label)) == nil)
          Button("Cancel") { renaming = false }
        }
      }
      DisclosureGroup("Account default · \(account.defaultModel?.model ?? "Provider default")") {
        VStack(alignment: .leading, spacing: 12) {
          ProviderModelFields(models: account.models, modelID: $modelID, thinking: $thinking)
            .disabled(!account.connected)
          Button("Save account default") {
            guard let value = CloudAccountDefault(model: modelID, thinking: thinking) else { return }
            Task { await connection.setAccountDefault(accountId: account.accountId, model: value) }
          }.disabled(!account.connected || CloudAccountDefault(model: modelID, thinking: thinking) == nil)
          if account.defaultModel != nil {
            Button("Clear account default") {
              Task { await connection.setAccountDefault(accountId: account.accountId, model: nil) }
            }
          }
        }.padding(.top, 12)
      }
      if let notice = connection.notice {
        Text(notice).font(.footnote).foregroundStyle(connection.hasError ? .orange : .secondary)
      }
    }
    .padding(.vertical, 8).disabled(connection.isBusy)
    .accessibilityIdentifier("provider-account-\(account.accountId.uuidString.lowercased())")
    .confirmationDialog("Remove \(account.label)?", isPresented: $confirmingRemove, titleVisibility: .visible) {
      Button("Remove account", role: .destructive) { Task { await connection.disconnect(accountId: account.accountId) } }
    } message: {
      Text("Cloud Ask Axo can no longer use this account. Its saved credential and routing choices will be removed. Existing chats stay unchanged.\(account.authKind == .appOAuth ? " Your ChatGPT App stays connected in Settings → Apps." : "")")
    }
    .onChange(of: account.label) { _, value in label = value; renaming = false }
    .onChange(of: account.defaultModel) { _, value in modelID = value?.model ?? ""; thinking = value?.thinking }
    .onDisappear { connection.cancel() }
  }

  @ViewBuilder private var actions: some View {
    Button("Test") { Task { await connection.test(accountId: account.accountId) } }
    Button("Rename") { label = account.label; renaming.toggle() }
    Button("Remove", role: .destructive) { confirmingRemove = true }
  }

  private var cooldownBadge: some View {
    TimelineView(.periodic(from: .now, by: 1)) { timeline in
      let cooldowns = model.snapshot?.cooldowns.filter {
        $0.target?.accountId == account.accountId && $0.expiresAt > timeline.date.timeIntervalSince1970 * 1000
      } ?? []
      if !cooldowns.isEmpty {
        Label("\(cooldowns.count) models cooling down", systemImage: "clock")
          .font(.caption).foregroundStyle(.orange)
      }
    }
  }
}
