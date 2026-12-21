import AxoMobileModel
import SwiftUI

struct ProviderDefaultSettings: View {
  let snapshot: CloudProvidersSnapshot
  let model: CloudProvidersModel
  @State private var pinned: Bool
  @State private var selection: CloudRouteDraft
  @State private var routing: CloudRoutingDraft

  init(snapshot: CloudProvidersSnapshot, model: CloudProvidersModel) {
    self.snapshot = snapshot; self.model = model
    if case .pinned(let target) = snapshot.defaultSelection {
      _pinned = State(initialValue: true)
      _selection = State(initialValue: CloudRouteDraft(target: target))
    } else {
      _pinned = State(initialValue: false)
      _selection = State(initialValue: CloudRouteDraft(target: snapshot.accounts.filter(\.connected).compactMap(\.firstTarget).first))
    }
    _routing = State(initialValue: CloudRoutingDraft(policy: snapshot.fallbackPolicy))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Label("Routing & Fallback Policy", systemImage: "arrow.triangle.branch").font(.title3.bold())
      Text("Auto starts with your configured primary. A pinned model starts with that account instead. When fallback is enabled, both try your fallback models in order if the first route is unavailable.")
        .font(.footnote).foregroundStyle(.secondary)
      SettingsCard {
        VStack(alignment: .leading, spacing: 16) {
          Text("New conversations").font(.headline)
          Picker("Default selection", selection: $pinned) {
            Text("Auto").tag(false)
            Text("Pinned model").tag(true)
          }.pickerStyle(.segmented)
          if pinned { ProviderTargetFields(snapshot: snapshot, draft: $selection).id(selection.id) }
          Button("Save default") {
            let value: CloudDefaultSelection? = pinned ? selection.target(in: snapshot).map(CloudDefaultSelection.pinned) : .auto
            Task { await model.saveDefault(value) }
          }.disabled(pinned && selection.target(in: snapshot) == nil)
          if snapshot.defaultSelection != nil {
            Button("Clear default") { Task { await model.saveDefault(nil) } }
          }
          Text(currentDefault).font(.footnote).foregroundStyle(.secondary)
          Text("Existing conversations stay unchanged.").font(.footnote).foregroundStyle(.secondary)
        }.padding(16)
      }
      SettingsCard {
        VStack(alignment: .leading, spacing: 16) {
          Text("Auto policy").font(.headline)
          Toggle("Enable automatic fallback", isOn: $routing.enabled)
          ProviderThinkingField(thinking: $routing.thinking)
          Text("Thinking above applies when a route has no thinking override.")
            .font(.footnote).foregroundStyle(.secondary)
          Text("Primary").font(.headline)
          ProviderTargetFields(snapshot: snapshot, draft: $routing.primary).id(routing.primary.id)
          if routing.primary.accountId == nil {
            Text("No primary configured. No account is selected implicitly.").font(.footnote).foregroundStyle(.secondary)
          }
          HStack {
            if routing.primary.accountId != nil {
              Button("Remove primary") { routing.primary = CloudRouteDraft() }
            }
            Button("Move down") { routing.promoteFirstFallback() }.disabled(routing.fallbacks.isEmpty)
          }
          ForEach($routing.fallbacks) { $draft in
            Divider()
            VStack(alignment: .leading, spacing: 12) {
              Text("Fallback \((routing.fallbacks.firstIndex { $0.id == draft.id } ?? 0) + 1)").font(.headline)
              ProviderTargetFields(snapshot: snapshot, draft: $draft)
              ViewThatFits(in: .horizontal) {
                HStack { routeActions(draft.id) }
                VStack(alignment: .leading) { routeActions(draft.id) }
              }
            }
          }
          Button("Add fallback", systemImage: "plus") { routing.addFallback(in: snapshot) }
            .disabled(routing.fallbacks.count >= 64 || !snapshot.accounts.contains { $0.connected && $0.firstTarget != nil })
          TextField("Cooldown (seconds, optional)", text: $routing.cooldownSeconds)
            .keyboardType(.decimalPad)
          Text("Leave empty for the provider default. Choose 1–86400 seconds.")
            .font(.footnote).foregroundStyle(.secondary)
          if routing.policy(in: snapshot) == nil {
            Text("Choose a connected account and valid model for each route, without duplicates, and a valid cooldown.")
              .font(.footnote).foregroundStyle(.orange)
          }
          Button("Save routing policy") {
            guard let policy = routing.policy(in: snapshot) else { return }
            Task { await model.savePolicy(policy) }
          }.disabled(routing.policy(in: snapshot) == nil)
        }.padding(16)
      }
    }
    .disabled(model.isSaving)
    .accessibilityIdentifier("provider-routing")
    .onChange(of: snapshot.defaultSelection) { _, value in
      if case .pinned(let target) = value { pinned = true; selection = CloudRouteDraft(target: target) }
      else {
        pinned = false
        selection = CloudRouteDraft(target: snapshot.accounts.filter(\.connected).compactMap(\.firstTarget).first)
      }
    }
    .onChange(of: snapshot.fallbackPolicy) { _, value in routing = CloudRoutingDraft(policy: value) }
  }

  @ViewBuilder private func routeActions(_ id: UUID) -> some View {
    Button("Move up") { routing.moveUp(id) }
    Button("Move down") { routing.moveDown(id) }.disabled(routing.fallbacks.last?.id == id)
    Button("Remove", role: .destructive) { routing.fallbacks.removeAll { $0.id == id } }
  }

  private var currentDefault: String {
    switch snapshot.defaultSelection {
    case .auto: "Current default: Auto"
    case .pinned(let target):
      "Current default: \(snapshot.accounts.first { $0.accountId == target.accountId }?.label ?? "Unavailable account") · \(target.model)"
    case nil: "No cloud default selected."
    }
  }
}

struct ProviderTargetFields: View {
  let snapshot: CloudProvidersSnapshot
  @Binding var draft: CloudRouteDraft
  private var accounts: [CloudProviderAccount] { snapshot.accounts.filter(\.connected) }
  private var account: CloudProviderAccount? { accounts.first { $0.accountId == draft.accountId } }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Picker("Account", selection: $draft.accountId) {
        Text("Choose account").tag(nil as UUID?)
        if let id = draft.accountId, account == nil { Text("Account unavailable").tag(Optional(id)) }
        ForEach(accounts) { account in
          Text("\(snapshot.providers.first { $0.id == account.provider }?.label ?? account.provider.rawValue) · \(account.label)")
            .tag(Optional(account.accountId))
        }
      }.onChange(of: draft.accountId) { _, _ in draft.selectAccount(in: snapshot) }
      ProviderModelFields(models: account?.models ?? [], modelID: $draft.model, thinking: $draft.thinking)
        .disabled(account == nil)
    }
  }
}

struct ProviderModelFields: View {
  let models: [CloudProvider.Model]
  @Binding var modelID: String
  @Binding var thinking: CloudThinking?
  @State private var custom = false

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Picker("Model", selection: $modelID) {
        Text("Choose model").tag("")
        ForEach(models) { Text($0.label).tag($0.id) }
        if !modelID.isEmpty, !models.contains(where: { $0.id == modelID }) {
          Text(modelID).tag(modelID)
        }
      }
      Toggle("Custom model", isOn: $custom)
      if custom {
        TextField("Custom model ID", text: $modelID)
          .textInputAutocapitalization(.never).autocorrectionDisabled()
      }
      ProviderThinkingField(thinking: $thinking)
    }
    .onAppear { custom = !modelID.isEmpty && !models.contains { $0.id == modelID } }
    .onChange(of: models) { _, _ in custom = !modelID.isEmpty && !models.contains { $0.id == modelID } }
    .onChange(of: modelID) { _, value in custom = !value.isEmpty && !models.contains { $0.id == value } }
  }
}

struct ProviderThinkingField: View {
  @Binding var thinking: CloudThinking?
  var body: some View {
    Picker("Thinking", selection: $thinking) {
      Text("Provider default").tag(nil as CloudThinking?)
      ForEach(CloudThinking.allCases) { Text($0.title).tag(Optional($0)) }
    }
  }
}
