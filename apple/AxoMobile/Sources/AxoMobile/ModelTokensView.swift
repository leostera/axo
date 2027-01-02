import AxoMobileModel
import SwiftUI
import UIKit

/// Settings › Model tokens: scoped API keys for the Axo Cloud model gateway.
struct ModelTokensView: View {
  @Bindable var model: ModelTokensModel
  let gatewayOrigin: URL
  @State private var confirming: ModelToken?
  @State private var copiedToken = false
  @State private var copiedField: String?

  private var gatewayURL: String {
    gatewayOrigin.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/inference/v1"
  }

  private var providerURL: String {
    gatewayOrigin.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/inference/providers/<provider>/v1"
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 6) {
          Text("Model tokens").font(.title2.bold()).accessibilityAddTraits(.isHeader)
          Text("Scoped API keys for the Axo Cloud model gateway. Use them from Pi, CLI tools, or any OpenAI-compatible client.")
            .font(.subheadline).foregroundStyle(.secondary)
        }
        gatewayCard
        if let created = model.created { createdCard(created) }
        createCard
        if let error = model.error {
          VStack(alignment: .leading, spacing: 8) {
            Text(error).font(.footnote).foregroundStyle(.red)
              .accessibilityIdentifier("model-tokens-error")
            Button("Try again") { Task { await model.refresh() } }
              .disabled(model.loading || model.busy)
          }
        }
        tokensSection
      }
      .padding(16)
      .frame(maxWidth: 640)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(ChatColors.background)
    .navigationTitle("Model tokens")
    .navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("model-tokens-page")
    .task { if !model.loaded { await model.refresh() } }
    .refreshable { await model.refresh() }
    .onChange(of: model.created) { _, next in copiedToken = false; if next == nil { copiedField = nil } }
    .onDisappear { model.dismissCreated() }
    .confirmationDialog(
      confirming.map { "Revoke “\($0.name)”?" } ?? "Revoke token?",
      isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
      titleVisibility: .visible
    ) {
      if let token = confirming {
        Button("Revoke", role: .destructive) {
          confirming = nil
          Task { await model.revoke(token) }
        }
      }
      Button("Cancel", role: .cancel) { confirming = nil }
    } message: {
      Text("Clients using this token stop working immediately. This cannot be undone.")
    }
  }

  private var gatewayCard: some View {
    SettingsCard {
      VStack(alignment: .leading, spacing: 12) {
        Label("Gateway URL", systemImage: "link").font(.headline)
        urlRow(label: "Aggregate", value: gatewayURL, identifier: "model-token-gateway")
        Divider()
        urlRow(label: "Provider-pinned", value: providerURL, identifier: "model-token-provider-url")
        Text("Use the token as the Bearer key. Requests go to an OpenAI-compatible /chat/completions endpoint.")
          .font(.footnote).foregroundStyle(.secondary)
      }
      .padding(16)
    }
  }

  private func urlRow(label: String, value: String, identifier: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(label).font(.caption).foregroundStyle(.secondary)
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(value).font(.footnote.monospaced())
          .accessibilityIdentifier(identifier)
        Spacer(minLength: 4)
        Button(copiedField == identifier ? "Copied" : "Copy") {
          UIPasteboard.general.string = value
          copiedField = identifier
        }
        .font(.footnote)
        .accessibilityLabel("Copy \(label.lowercased()) URL")
      }
    }
  }

  private var createCard: some View {
    SettingsCard {
      VStack(alignment: .leading, spacing: 12) {
        Label("Create a token", systemImage: "key").font(.headline)
        TextField("Token name (for example, Pi on MacBook)", text: $model.nameDraft)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .disabled(model.busy)
          .accessibilityIdentifier("model-token-name")
          .onSubmit { Task { await model.create() } }
        Button(model.creating ? "Creating…" : "Create token") {
          Task { await model.create() }
        }
        .buttonStyle(.borderedProminent)
        .disabled(model.busy || model.nameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        .accessibilityIdentifier("model-token-create")
      }
      .padding(16)
    }
  }

  private func createdCard(_ created: CreatedModelToken) -> some View {
    SettingsCard {
      VStack(alignment: .leading, spacing: 12) {
        Label("Copy your new token now", systemImage: "exclamationmark.triangle").font(.headline)
          .foregroundStyle(.orange)
        Text("This token is shown once and cannot be recovered later. Store it somewhere safe.")
          .font(.footnote).foregroundStyle(.secondary)
        Text(created.token)
          .font(.footnote.monospaced())
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(ChatColors.inset, in: RoundedRectangle(cornerRadius: 10))
          .accessibilityIdentifier("model-token-secret")
        HStack {
          Button(copiedToken ? "Copied" : "Copy token") {
            UIPasteboard.general.string = created.token
            copiedToken = true
          }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("model-token-copy")
          Button("Done") { model.dismissCreated() }
            .accessibilityIdentifier("model-token-done")
        }
      }
      .padding(16)
    }
  }

  private var tokensSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("Your tokens").font(.headline)
        Spacer()
        if model.loading { ProgressView() }
      }
      if model.tokens.isEmpty {
        Text(model.loading ? "Loading tokens…" : "No model tokens yet.")
          .font(.footnote).foregroundStyle(.secondary)
          .padding(.vertical, 8)
          .accessibilityIdentifier("model-tokens-empty")
      } else {
        SettingsCard {
          VStack(spacing: 0) {
            ForEach(model.tokens) { token in
              tokenRow(token)
              if token.id != model.tokens.last?.id { Divider().padding(.leading, 16) }
            }
          }
        }
      }
    }
  }

  private func tokenRow(_ token: ModelToken) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .firstTextBaseline) {
        Text(token.name).font(.body.weight(.medium))
        Spacer(minLength: 8)
        Button(role: .destructive) {
          confirming = token
        } label: {
          Text(model.revoking == token.id ? "Revoking…" : "Revoke")
            .font(.footnote)
        }
        .disabled(model.busy)
        .accessibilityLabel("Revoke \(token.name)")
        .accessibilityIdentifier("model-token-revoke-\(token.name)")
      }
      Text(token.prefix).font(.footnote.monospaced()).foregroundStyle(.secondary)
      Text(detail(token)).font(.caption).foregroundStyle(.secondary)
    }
    .padding(.horizontal, 16).padding(.vertical, 12)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("model-token-row")
  }

  private func detail(_ token: ModelToken) -> String {
    let created = token.createdDate.map { "Created " + $0.formatted(.relative(presentation: .named)) } ?? "Created"
    let used = token.lastUsedDate.map { "last used " + $0.formatted(.relative(presentation: .named)) } ?? "never used"
    return "\(created) · \(used)"
  }
}
