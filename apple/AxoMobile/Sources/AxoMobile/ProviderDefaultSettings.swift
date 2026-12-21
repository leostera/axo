import AxoMobileModel
import SwiftUI

struct ProviderDefaultSettings: View {
  let snapshot: CloudProvidersSnapshot
  let model: CloudProvidersModel
  @State private var provider: CloudProviderID?
  @State private var modelID: String
  @State private var thinking: CloudThinking?
  @State private var custom: Bool

  init(snapshot: CloudProvidersSnapshot, model: CloudProvidersModel) {
    self.snapshot = snapshot; self.model = model
    let saved = snapshot.defaultModel
    _provider = State(initialValue: saved?.provider)
    _modelID = State(initialValue: saved?.model ?? "")
    _thinking = State(initialValue: saved?.thinking)
    _custom = State(initialValue: saved.map { saved in
      !snapshot.providers.contains { $0.id == saved.provider && $0.models.contains { $0.id == saved.model } }
    } ?? false)
  }

  private var connected: [CloudProvider] { snapshot.providers.filter(\.connected) }
  private var selected: CloudProvider? { connected.first { $0.id == provider } }
  private var value: CloudDefaultModel? {
    guard let selected else { return nil }
    return CloudDefaultModel(provider: selected.id, model: modelID, thinking: thinking)
  }

  var body: some View {
    Section {
      if let saved = snapshot.defaultModel {
        Text("Current default: \(saved.provider.rawValue) / \(saved.model)\(saved.thinking.map { " · " + $0.title } ?? "")")
          .font(.footnote).foregroundStyle(.secondary)
      } else { Text("No cloud default selected.").foregroundStyle(.secondary) }
      defaultSelection
      if snapshot.defaultModel != nil {
        Button("Clear default") { Task { await model.saveDefault(nil) } }.disabled(model.isSaving)
      }
    } header: {
      Text("Default Cloud Model")
    } footer: {
      Text("Used for new Cloud Ask Axo conversations. Existing chats and models on your computers stay unchanged.")
    }
    .disabled(model.isSaving)
    .accessibilityIdentifier("provider-default-model")
  }

  @ViewBuilder private var defaultSelection: some View {
    if connected.isEmpty {
      Text("Connect a provider to choose a default.")
    } else {
      Picker("Default provider", selection: $provider) {
        Text("Choose provider").tag(nil as CloudProviderID?)
        ForEach(connected) { Text($0.label).tag(Optional($0.id)) }
      }
      .onChange(of: provider) { _, _ in
        modelID = selected?.models.first?.id ?? ""
        custom = selected?.models.isEmpty ?? true
        thinking = nil
      }
      if let selected { modelOptions(selected) }
      Button("Save default") { Task { await model.saveDefault(value) } }
        .disabled(value == nil || model.isSaving)
    }
  }

  @ViewBuilder private func modelOptions(_ selected: CloudProvider) -> some View {
    Toggle("Custom model", isOn: $custom)
      .onChange(of: custom) { _, isCustom in modelID = isCustom ? "" : selected.models.first?.id ?? "" }
    if custom {
      TextField("Custom model ID", text: $modelID)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
    } else {
      Picker("Default model", selection: $modelID) {
        Text("Choose model").tag("")
        ForEach(selected.models) { Text($0.label).tag($0.id) }
      }
    }
    Picker("Thinking", selection: $thinking) {
      Text("Provider default").tag(nil as CloudThinking?)
      ForEach(CloudThinking.allCases) { Text($0.title).tag(Optional($0)) }
    }
  }
}
