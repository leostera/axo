import AxoMobileModel
import AxoProtocol
import SwiftUI

/// Settings › Agents: managed agents across the account, their supervisions, and stop/archive.
struct ManagedAgentsView: View {
  @Bindable var model: ManagedAgentsModel
  let openSession: (UUID, SessionID) -> Void
  @State private var confirmingArchive: ManagedAgent?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 6) {
          Text("Agents").font(.title2.bold()).accessibilityAddTraits(.isHeader)
          Text("Managed agents on your machines and Axo Cloud. Stop a running turn, open its chat, or archive it.")
            .font(.subheadline).foregroundStyle(.secondary)
        }
        if let notice = model.notice {
          Text(notice).font(.footnote).foregroundStyle(.secondary)
            .accessibilityIdentifier("managed-agents-notice")
        }
        if let error = model.error {
          VStack(alignment: .leading, spacing: 8) {
            Text(error).font(.footnote).foregroundStyle(.red)
              .accessibilityIdentifier("managed-agents-error")
            Button("Try again") { Task { await model.refresh() } }
          }
        }
        agentsSection
        supervisionsSection
      }
      .padding(16)
      .frame(maxWidth: 640)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(ChatColors.background)
    .navigationTitle("Agents")
    .navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("managed-agents-page")
    .task { if !model.loaded { await model.refresh() } }
    .refreshable { await model.refresh() }
    .toolbar {
      ToolbarItem(placement: .primaryAction) {
        Button("Refresh agents", systemImage: "arrow.clockwise") { Task { await model.refresh() } }
          .disabled(model.loading || model.busy)
          .accessibilityIdentifier("managed-agents-refresh")
      }
    }
    .confirmationDialog(
      confirmingArchive.map { "Archive “\($0.name)”?" } ?? "Archive agent?",
      isPresented: Binding(get: { confirmingArchive != nil }, set: { if !$0 { confirmingArchive = nil } }),
      titleVisibility: .visible
    ) {
      if let agent = confirmingArchive {
        Button("Archive", role: .destructive) {
          confirmingArchive = nil
          Task { await model.archive(agent) }
        }
      }
      Button("Cancel", role: .cancel) { confirmingArchive = nil }
    } message: {
      Text("The agent stops and leaves the active list. Its conversation history is kept.")
    }
  }

  private var agentsSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("Managed agents · \(model.agents.count)").font(.headline)
        Spacer()
        if model.loading && model.agents.isEmpty { ProgressView() }
      }
      if model.agents.isEmpty {
        Text(model.loading ? "Loading agents…" : "No active managed agents.")
          .font(.footnote).foregroundStyle(.secondary)
          .padding(.vertical, 8)
          .accessibilityIdentifier("managed-agents-empty")
      } else {
        VStack(spacing: 10) {
          ForEach(model.agents) { agent in agentCard(agent) }
        }
      }
    }
  }

  private func agentCard(_ agent: ManagedAgent) -> some View {
    SettingsCard {
      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(agent.displayName).font(.body.weight(.semibold))
            .accessibilityIdentifier("managed-agent-name-\(agent.name)")
          Spacer(minLength: 8)
          Text(agent.statusTitle)
            .font(.caption.weight(.semibold))
            .foregroundStyle(statusColor(agent.status))
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(statusColor(agent.status).opacity(0.12), in: Capsule())
            .accessibilityIdentifier("managed-agent-status-\(agent.name)")
        }
        if let statusText = agent.statusText, !statusText.isEmpty {
          Text(statusText).font(.callout)
        }
        if let purpose = agent.purpose, !purpose.isEmpty {
          Text(purpose).font(.footnote).foregroundStyle(.secondary)
        }
        Text(metadata(agent)).font(.caption).foregroundStyle(.secondary)
          .accessibilityIdentifier("managed-agent-meta-\(agent.name)")
        HStack(spacing: 12) {
          if let target = model.openTarget(for: agent) {
            Button("Open chat") { openSession(target.host, target.session) }
              .buttonStyle(.borderedProminent)
              .disabled(model.busy)
              .accessibilityIdentifier("managed-agent-open-\(agent.name)")
          }
          if agent.isActive {
            Button(model.busyID == agent.id ? "Stopping…" : "Stop") {
              Task { await model.cancel(agent) }
            }
            .buttonStyle(.bordered)
            .disabled(model.busy)
            .accessibilityLabel("Stop \(agent.name)")
            .accessibilityIdentifier("managed-agent-stop-\(agent.name)")
          }
          if agent.status != .archived {
            Button("Archive", role: .destructive) { confirmingArchive = agent }
              .buttonStyle(.bordered)
              .disabled(model.busy)
              .accessibilityLabel("Archive \(agent.name)")
              .accessibilityIdentifier("managed-agent-archive-\(agent.name)")
          }
        }
        .font(.footnote)
      }
      .padding(14)
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("managed-agent-row")
  }

  private func metadata(_ agent: ManagedAgent) -> String {
    var parts = [agent.harness]
    if let model = agent.model, !model.isEmpty { parts.append(model) }
    if let workspace = agent.workspace, !workspace.isEmpty { parts.append(workspace) }
    if let date = agent.activityDate {
      parts.append(date.formatted(.relative(presentation: .named)))
    }
    return parts.joined(separator: " · ")
  }

  private func statusColor(_ status: ManagedAgent.Status) -> Color {
    switch status {
    case .working, .starting: .blue
    case .inputRequired: .orange
    case .idle: .green
    case .unavailable, .archived, .unknown: .secondary
    }
  }

  private var supervisionsSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Supervisions · \(model.supervisions.count)").font(.headline)
      if model.supervisions.isEmpty {
        Text(model.loading ? "Loading supervisions…" : "No active supervisions.")
          .font(.footnote).foregroundStyle(.secondary)
          .padding(.vertical, 8)
          .accessibilityIdentifier("supervisions-empty")
      } else {
        VStack(spacing: 10) {
          ForEach(model.supervisions) { supervision in supervisionCard(supervision) }
        }
      }
    }
  }

  private func supervisionCard(_ supervision: ManagedSupervision) -> some View {
    SettingsCard {
      VStack(alignment: .leading, spacing: 8) {
        Text("\(short(supervision.worker)) → \(short(supervision.supervisor))")
          .font(.callout.weight(.medium))
          .lineLimit(2)
        Text("Signals: \(supervision.eventsTitle) · \(supervision.delivery)\(supervision.once ? " · once" : "")")
          .font(.caption).foregroundStyle(.secondary)
        Button(model.busyID == supervision.id ? "Removing…" : "Remove supervision", role: .destructive) {
          Task { await model.unsupervise(supervision) }
        }
        .font(.footnote)
        .disabled(model.busy)
        .accessibilityLabel("Remove supervision")
        .accessibilityIdentifier("supervision-remove")
      }
      .padding(14)
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("supervision-row")
  }

  private func short(_ ref: String) -> String {
    guard let parts = ManagedAgent.fleetParts(ref) else { return ref }
    return "\(parts.host) · \(parts.rawId.prefix(8))"
  }
}
