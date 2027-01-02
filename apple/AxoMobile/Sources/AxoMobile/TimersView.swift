import AxoMobileModel
import SwiftUI

/// Settings › Timers: runtime timers across online machines, with cancellation.
struct TimersView: View {
  @Bindable var model: TimersModel
  @State private var confirming: ManagedTimer?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 6) {
          Text("Timers").font(.title2.bold()).accessibilityAddTraits(.isHeader)
          Text("Scheduled messages agents set on your sessions. Cancel future firings here; a message already being sent cannot be retracted.")
            .font(.subheadline).foregroundStyle(.secondary)
        }
        if let notice = model.notice {
          Text(notice).font(.footnote).foregroundStyle(.secondary)
            .accessibilityIdentifier("timers-notice")
        }
        if let error = model.error {
          VStack(alignment: .leading, spacing: 8) {
            Text(error).font(.footnote).foregroundStyle(.red)
              .accessibilityIdentifier("timers-error")
            Button("Try again") { Task { await model.refresh() } }
          }
        }
        HStack {
          Text("Active timers · \(model.timers.count)").font(.headline)
          Spacer()
          if model.loading && model.timers.isEmpty { ProgressView() }
        }
        if model.timers.isEmpty {
          Text(model.loading ? "Loading timers…" : "No active timers.")
            .font(.footnote).foregroundStyle(.secondary)
            .padding(.vertical, 8)
            .accessibilityIdentifier("timers-empty")
        } else {
          VStack(spacing: 10) {
            ForEach(model.timers) { timer in timerCard(timer) }
          }
        }
      }
      .padding(16)
      .frame(maxWidth: 640)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(ChatColors.background)
    .navigationTitle("Timers")
    .navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("timers-page")
    .task { if !model.loaded { await model.refresh() } }
    .refreshable { await model.refresh() }
    .toolbar {
      ToolbarItem(placement: .primaryAction) {
        Button("Refresh timers", systemImage: "arrow.clockwise") { Task { await model.refresh() } }
          .disabled(model.loading || model.busy)
          .accessibilityIdentifier("timers-refresh")
      }
    }
    .confirmationDialog(
      "Cancel timer?",
      isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
      titleVisibility: .visible
    ) {
      if let timer = confirming {
        Button("Cancel timer", role: .destructive) {
          confirming = nil
          Task { await model.cancel(timer) }
        }
      }
      Button("Keep timer", role: .cancel) { confirming = nil }
    } message: {
      Text("Future firings stop. A message already being sent cannot be retracted.")
    }
  }

  private func timerCard(_ timer: ManagedTimer) -> some View {
    SettingsCard {
      VStack(alignment: .leading, spacing: 8) {
        HStack(alignment: .firstTextBaseline) {
          Text(timer.kindTitle).font(.body.weight(.semibold))
          Spacer(minLength: 8)
          Text(timer.status).font(.caption.weight(.semibold))
            .foregroundStyle(timer.isCancellable ? Color.blue : Color.secondary)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background((timer.isCancellable ? Color.blue : Color.secondary).opacity(0.12), in: Capsule())
        }
        Text("Target \(timer.targetLabel) · \(timer.delivery)").font(.footnote).foregroundStyle(.secondary)
        Text(detail(timer)).font(.caption).foregroundStyle(.secondary)
        if timer.isCancellable {
          Button(model.cancelling == timer.id ? "Cancelling…" : "Cancel timer", role: .destructive) {
            confirming = timer
          }
          .font(.footnote)
          .disabled(model.busy)
          .accessibilityLabel("Cancel timer for \(timer.targetLabel)")
          .accessibilityIdentifier("timer-cancel")
        }
      }
      .padding(14)
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("timer-row")
  }

  private func detail(_ timer: ManagedTimer) -> String {
    var parts: [String] = []
    if let fired = timer.firedCount { parts.append("fired \(fired)\(timer.maxFirings.map { " of \($0)" } ?? "")") }
    if let next = timer.nextFireDate { parts.append("next " + next.formatted(.relative(presentation: .named))) }
    if timer.durable == true { parts.append("durable") }
    return parts.isEmpty ? "Runtime timer" : parts.joined(separator: " · ")
  }
}
