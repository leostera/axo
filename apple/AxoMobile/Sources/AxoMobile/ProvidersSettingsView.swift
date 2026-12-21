import AxoClient
import AxoMobileModel
import SwiftUI

/// Account settings, not the models running on a person's computers.
struct ProvidersSettingsView: View {
  @State private var model: CloudProvidersModel
  @Environment(\.scenePhase) private var scenePhase

  init(account: AccountSession, endpoint: RelayEndpoint) {
    _model = State(initialValue: CloudProvidersModel(
      service: CloudProvidersClient(endpoint: endpoint, tokens: account.tokens),
      onFailure: { account.noteFailure($0) }))
  }

  private func orderedProviders(in snapshot: CloudProvidersSnapshot) -> [CloudProvider] {
    CloudProviderID.allCases.compactMap { id in snapshot.providers.first { $0.id == id } }
  }

  private func noticeSection(_ notice: String) -> some View {
    Section {
      Text(notice).accessibilityIdentifier("providers-notice")
      Button("Try again") { Task { await model.refresh() } }
    }
  }

  var body: some View {
    Form {
      Section {
        Text("Connect your accounts for Cloud Ask Axo. Models on your computers are managed separately.")
          .foregroundStyle(.secondary)
      }
      if let snapshot = model.snapshot {
        ForEach(orderedProviders(in: snapshot)) { provider in
          ProviderSettingsCard(provider: provider, model: model)
        }
        ProviderDefaultSettings(snapshot: snapshot, model: model)
          .id(snapshot.defaultModel)
      } else if model.isLoading {
        ProgressView("Loading providers…")
      }
      if let notice = model.notice { noticeSection(notice) }
    }
    .navigationTitle("Providers")
    .accessibilityIdentifier("providers-settings")
    .task { await model.refresh() }
    .refreshable { await model.refresh() }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { Task { await model.refresh() } }
    }
  }
}
