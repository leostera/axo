import AxoMobileModel
import AxoProtocol
import SwiftUI

/// Read-only account history stays available independently of the mcpfs connection.
struct ActivityView: View {
  let service: any ActivityService

  var body: some View {
    List {
      Section { ActivityIntegrityRow(service: service) }
      Section { ActivityCallsList(service: service) } footer: {
        Text("What your Sessions used in the last 30 days.")
      }
    }
    .listStyle(.insetGrouped)
    .scrollContentBackground(.hidden)
    .background(ChatColors.background)
    .navigationTitle("Activity Log")
    .navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("activity-page")
  }
}

private struct ActivityIntegrityRow: View {
  let service: any ActivityService
  @State private var check: CallLogIntegrity?

  var body: some View {
    HStack {
      if let check {
        Label {
          Text(check.verified
            ? "Log intact · \(ActivityPresentation.count(check.events, "entry", "entries"))"
            : "Log was changed: \(check.reason ?? "unknown")")
            .font(.footnote)
        } icon: {
          Image(systemName: check.verified ? "checkmark" : "exclamationmark.triangle")
            .foregroundStyle(check.verified ? .green : .orange)
        }
        .accessibilityIdentifier("log-integrity")
      }
    }
    .task { check = try? await service.integrity() }
  }
}

private struct ActivityCallsList: View {
  let service: any ActivityService
  @State private var records: [CallRecord]?
  @State private var failed = false

  var body: some View {
    Group {
      if let records {
        if records.isEmpty { Text("Nothing yet.").foregroundStyle(.secondary) }
        ForEach(records) { ActivityCallRow(record: $0) }
      } else if failed {
        Text("Activity is unavailable.").foregroundStyle(.secondary)
        Button("Retry") { Task { await load() } }
      } else {
        ProgressView("Loading activity…")
      }
    }
    .task { await load() }
  }

  private func load() async {
    failed = false
    do {
      records = try await service.log(service: nil, limit: 50, before: nil)
    } catch is CancellationError {
      // Leaving the page cancels its read, rather than showing a failure.
      return
    } catch {
      failed = true
    }
  }
}

private struct ActivityCallRow: View {
  let record: CallRecord

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Image(systemName: icon).foregroundStyle(color).font(.footnote.weight(.semibold))
      VStack(alignment: .leading, spacing: 2) {
        Text(ActivityPresentation.title(record)).font(.callout).lineLimit(1)
        let summary = ActivityPresentation.summary(record)
        if !summary.isEmpty {
          Text(summary).font(.caption).foregroundStyle(.secondary).lineLimit(2)
        }
      }
      Spacer(minLength: 4)
      if let date = record.date {
        Text(date, format: .relative(presentation: .named)).font(.caption2).foregroundStyle(.tertiary)
      }
    }
    .accessibilityElement(children: .combine)
  }

  private var icon: String {
    switch record.outcome {
    case .ok: "checkmark"
    case .error: "xmark"
    case .unknown: "questionmark"
    }
  }

  private var color: Color {
    switch record.outcome {
    case .ok: .green
    case .error: .red
    case .unknown: .secondary
    }
  }
}
