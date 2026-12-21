import AxoClient
import AxoMobileModel
import SwiftUI

/// The same Apps-style directory and account pages as Web; routing belongs to the directory.
struct ProvidersSettingsView: View {
  @State private var model: CloudProvidersModel
  @Environment(\.scenePhase) private var scenePhase

  init(account: AccountSession, endpoint: RelayEndpoint) {
    _model = State(initialValue: CloudProvidersModel(
      service: CloudProvidersClient(endpoint: endpoint, tokens: account.tokens),
      onFailure: { account.noteFailure($0) }))
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 24) {
        Text("Your accounts for Cloud Ask Axo. Add each work or personal account separately.")
          .foregroundStyle(.secondary)
        if let snapshot = model.snapshot {
          LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: 12)], spacing: 12) {
            ForEach(CloudProviderID.allCases) { id in
              if let provider = snapshot.providers.first(where: { $0.id == id }) {
                NavigationLink(value: id) {
                  VStack(spacing: 8) {
                    Image(systemName: "powerplug").font(.title).frame(width: 56, height: 56)
                      .background(ChatColors.inset, in: RoundedRectangle(cornerRadius: 12))
                    Text(provider.label).font(.callout.weight(.semibold))
                    Text(provider.accounts.isEmpty ? "Add account" : "\(provider.accounts.count) \(provider.accounts.count == 1 ? "account" : "accounts")")
                      .font(.caption).foregroundStyle(.secondary)
                  }
                  .frame(maxWidth: .infinity, minHeight: 148)
                  .background(ChatColors.surface, in: RoundedRectangle(cornerRadius: 16))
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain).accessibilityIdentifier("provider-\(id.rawValue)")
              }
            }
          }
          ProviderCooldowns(snapshot: snapshot, model: model)
          ProviderDefaultSettings(snapshot: snapshot, model: model)
        } else if model.isLoading { ProgressView("Loading providers…") }
        if let notice = model.notice {
          Text(notice).accessibilityIdentifier("providers-notice")
          Button("Refresh providers") { Task { await model.refresh() } }
        }
      }
      .padding(20).frame(maxWidth: 900).frame(maxWidth: .infinity)
    }
    .background(ChatColors.background)
    .navigationTitle("Providers").navigationBarTitleDisplayMode(.inline)
    .navigationDestination(for: CloudProviderID.self) { id in
      if let provider = model.snapshot?.providers.first(where: { $0.id == id }) {
        ProviderSettingsCard(provider: provider, model: model)
      }
    }
    .accessibilityIdentifier("providers-settings")
    .task { await model.refresh() }
    .refreshable { await model.refresh() }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { Task { await model.refresh() } }
    }
  }
}

struct ProviderCooldowns: View {
  let snapshot: CloudProvidersSnapshot
  let model: CloudProvidersModel
  var provider: CloudProviderID? = nil

  var body: some View {
    TimelineView(.periodic(from: .now, by: 1)) { timeline in
      let active = snapshot.cooldowns.filter {
        $0.expiresAt > timeline.date.timeIntervalSince1970 * 1000 && (provider == nil || $0.target?.provider == provider)
      }
      if !active.isEmpty {
        VStack(alignment: .leading, spacing: 12) {
          Label("Cooling down · \(active.count)", systemImage: "clock").font(.headline)
          SettingsCard {
            VStack(alignment: .leading, spacing: 12) {
              ForEach(active) { cooldown in
                VStack(alignment: .leading, spacing: 4) {
                  let target = cooldown.target
                  let account = snapshot.accounts.first { $0.accountId == target?.accountId }
                  Text("\(account?.label ?? "Unavailable account") · \(target?.model ?? cooldown.targetKey)")
                    .font(.callout.weight(.semibold))
                  let seconds = ceil(cooldown.expiresAt / 1000 - timeline.date.timeIntervalSince1970)
                  Text("\(cooldown.reason)\(cooldown.statusCode.map { " · \($0)" } ?? "") · Ready in \(seconds.formatted(.number.precision(.fractionLength(0))))s")
                    .font(.caption).foregroundStyle(.secondary)
                  Text("Ready at \(Date(timeIntervalSince1970: cooldown.expiresAt / 1000).formatted(date: .omitted, time: .shortened))")
                    .font(.caption).foregroundStyle(.secondary)
                  if let target {
                    Button("Clear cooldown") { Task { await model.clearCooldowns(target: target) } }
                      .accessibilityLabel("Clear cooldown for \(account?.label ?? "account") \(target.model)")
                  }
                }
              }
              Button("Clear all cooldowns") { Task { await model.clearCooldowns() } }
            }.padding(16)
          }.disabled(model.isSaving)
        }
        .accessibilityIdentifier("provider-cooldowns")
      }
    }
  }
}
