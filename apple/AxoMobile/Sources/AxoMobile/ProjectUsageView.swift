import AxoMobileModel
import AxoProtocol
import SwiftUI

extension EnvironmentValues {
  @Entry var openProjectUsage: @MainActor (UUID) -> Void = { _ in }
}

struct ProjectUsageView: View {
  let workbench: PhoneWorkbench
  let project: AccountProject
  let open: () -> Void
  @State private var model = MobileProjectUsage()
  @State private var order = Order.tokens
  @State private var refreshID = UUID()
  @State private var query = ""

  private enum Order: String, CaseIterable {
    case tokens = "Most tokens", cost = "Highest cost", messages = "Most messages"
    case tools = "Most tool calls", name = "Session name"

    func value(_ usage: SessionUsage?) -> Double {
      guard let usage else { return -1 }
      switch self {
      case .tokens: return usage.reportsTokens ? Double(usage.totalTokens) : -1
      case .cost: return usage.reportsCost ? usage.costUSD : -1
      case .messages: return Double(usage.messages)
      case .tools: return Double(usage.toolCalls)
      case .name: return 0
      }
    }
  }

  private struct Member: Identifiable {
    let id: ProjectSession
    let entry: ChatMenuEntry?
    let row: ProjectUsageRow?
    var title: String { entry?.session.displayName ?? "Session " + id.sessionId.rawValue.prefix(8) }
  }

  private var rows: [ProjectSession: ProjectUsageRow] {
    model.rows(at: workbench.projects.revision)
  }

  private var members: [Member] {
    let snapshot = rows
    let entries = Dictionary(workbench.directoryEntries.map { ($0.projectRef, $0) }, uniquingKeysWith: { first, _ in first })
    let terms = query.split(whereSeparator: \.isWhitespace).map(String.init)
    return project.sessions.map { Member(id: $0, entry: entries[$0], row: snapshot[$0]) }
      .filter { member in
        guard !terms.isEmpty else { return true }
        let text = [member.title, member.entry?.host.label, member.entry?.session.agent?.displayName,
          member.id.sessionId.rawValue, member.id == project.coordinator ? "Coordinator" : nil]
          .compactMap { $0 }.joined(separator: " ")
        return terms.allSatisfy { text.localizedStandardContains($0) }
      }
      .sorted { a, b in
        let lhs = order.value(a.row?.usage), rhs = order.value(b.row?.usage)
        if lhs != rhs { return lhs > rhs }
        return a.title.localizedStandardCompare(b.title) == .orderedAscending
      }
  }

  var body: some View {
    let summary = UsageSummary(rows: rows.values, expected: project.sessions.count)
    let results = members
    List {
      if project.sessions.isEmpty {
        ContentUnavailableView("No sessions yet", systemImage: "chart.bar",
          description: Text("Usage will appear when this project has a session."))
      } else {
        if query.isEmpty { projectSummary(summary) }
        Section {
          if results.isEmpty {
            Text("No matching sessions").foregroundStyle(.secondary)
          }
          ForEach(results) { member in
            memberRow(member, totalTokens: summary.totalTokens)
          }
        } header: {
          HStack {
            Text("Sessions · \(results.count)")
            Spacer()
            Menu {
              Picker("Sort sessions", selection: $order) {
                ForEach(Order.allCases, id: \.self) { sort in Text(sort.rawValue).tag(sort) }
              }
            } label: { Label(order.rawValue, systemImage: "arrow.up.arrow.down") }
            .textCase(nil)
          }
        }
      }
    }
    .navigationTitle("Usage").navigationBarTitleDisplayMode(.inline)
    .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find a session")
    .textInputAutocapitalization(.never).autocorrectionDisabled()
    .toolbar {
      ToolbarItem(placement: .primaryAction) {
        Button("Refresh usage", systemImage: "arrow.clockwise") { refreshID = UUID() }
          .disabled(model.loading || workbench.link != .connected).accessibilityIdentifier("refresh-usage")
      }
    }
    .task(id: LoadKey(revision: workbench.projects.revision, refresh: refreshID, connected: workbench.link == .connected)) {
      await model.refresh(projectID: project.id, on: workbench)
    }
    .refreshable {
      if !model.loading { await model.refresh(projectID: project.id, on: workbench) }
    }
  }

  private func projectSummary(_ summary: UsageSummary) -> some View {
    Section {
      if model.loading {
        ProgressView("Reading synced logs…", value: Double(rows.count), total: Double(summary.expected))
      }
      if let error = model.error {
        Text(error).font(.callout).foregroundStyle(.secondary)
        Button("Try again") { refreshID = UUID() }
      }
      if summary.partial {
        Text(partialStatus(summary)).font(.callout).foregroundStyle(.secondary)
      }
      if summary.available > 0 {
        UsageMetrics(summary: summary)
      } else if !model.loading {
        Text("No usage data available").foregroundStyle(.secondary)
      }
    } header: {
      VStack(alignment: .leading, spacing: 4) {
        Label(project.name, systemImage: project.icon.symbol).font(.headline).foregroundStyle(.primary)
        if let update = model.updatedAt, !model.loading {
          Text("Updated \(update.formatted(date: .omitted, time: .standard))")
        }
      }.font(.subheadline).textCase(nil)
    } footer: {
      Text("\(summary.available) of \(summary.expected) sessions reporting. Messages include your prompts and assistant replies.").font(.subheadline)
    }
  }

  private struct LoadKey: Equatable {
    let revision: Int?
    let refresh: UUID
    let connected: Bool
  }

  private func partialStatus(_ summary: UsageSummary) -> String {
    var details = ["Partial totals"]
    let pending = summary.expected - rows.count
    let missing = rows.count - summary.available
    if pending > 0 { details.append("\(pending) pending") }
    if missing > 0 { details.append("\(missing) unavailable") }
    if summary.unfinished > 0 { details.append("\(summary.unfinished) still syncing") }
    return details.joined(separator: " · ")
  }

  private func memberRow(_ member: Member, totalTokens: Int) -> some View {
    let entry = member.entry
    let row = member.row
    let usage = row?.usage
    let summary = UsageSummary(rows: [row].compactMap { $0 }, expected: 1)
    let coordinator = member.id == project.coordinator ? "Coordinator" : nil
    let info = [coordinator, entry?.host.label ?? "Unknown computer", entry?.session.agent?.displayName]
      .compactMap { $0 }.joined(separator: " · ")
    return DisclosureGroup {
      if let usage {
        UsageMetrics(summary: summary)
        if !usage.complete {
          Text("Synced \(usage.through) of \(usage.head) records").font(.subheadline).foregroundStyle(.secondary)
        }
      }
      if let entry {
        Button("Open session", systemImage: "arrow.up.right") {
          workbench.select(host: entry.host.hostId, session: entry.session.sessionId)
          open()
        }
      } else {
        Text(member.id.sessionId.rawValue).font(.subheadline.monospaced()).textSelection(.enabled)
      }
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        Text(member.title).font(.callout.weight(.medium))
        Text(info).font(.subheadline).foregroundStyle(.secondary)
        if usage == nil {
          Text(row != nil ? "Unavailable" : model.loading ? "Loading…" : "Pending")
            .font(.subheadline).foregroundStyle(.secondary)
        } else {
          Text(summary.details(projectTokens: totalTokens))
            .font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
        }
      }.fixedSize(horizontal: false, vertical: true).padding(.vertical, 3)
    }
  }
}

private extension UsageSummary {
  var price: String {
    guard cost != .unknown else { return "Unknown" }
    let money = costUSD > 0 && costUSD < 0.00001 ? "<$0.00001"
      : costUSD.formatted(.currency(code: "USD").precision(.fractionLength(2...5)))
    return cost == .partial ? money + " (partial)" : money
  }

  func details(projectTokens: Int) -> String {
    var result = [tokenLabel, cost == .unknown ? "Cost unknown" : price]
    if tokens != .unknown && projectTokens > 0 {
      let share = Double(totalTokens) / Double(projectTokens)
      let label = share > 0 && share < 0.001 ? "<0.1%" : share.formatted(.percent.precision(.fractionLength(0...1)))
      result.append(label + " of tokens")
    }
    if unfinished > 0 { result.append("Syncing") }
    return result.joined(separator: " · ")
  }

  var tokenLabel: String {
    if tokens == .unknown { return "Tokens unknown" }
    return totalTokens.formatted() + (tokens == .partial ? " tokens (partial)" : " tokens")
  }
}

private struct UsageMetrics: View {
  let summary: UsageSummary

  private struct Segment: Identifiable {
    let id: String
    let value: Int
    let color: Color
  }

  private var segments: [Segment] {
    [Segment(id: "Input", value: summary.input, color: .blue),
     Segment(id: "Output", value: summary.output, color: .orange),
     Segment(id: "Cache read", value: summary.cacheRead, color: .teal),
     Segment(id: "Cache write", value: summary.cacheWrite, color: .indigo)]
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      LabeledContent("Messages", value: summary.messages.formatted())
      LabeledContent("Tool calls", value: summary.toolCalls.formatted())
      ViewThatFits(in: .horizontal) {
        HStack {
          Text("Reported cost (USD)").fixedSize()
          Spacer()
          Text(summary.price).foregroundStyle(.secondary).fixedSize()
        }
        VStack(alignment: .leading, spacing: 2) {
          Text("Reported cost (USD)")
          Text(summary.price).foregroundStyle(.secondary)
        }
      }
      LabeledContent(summary.tokens == .partial ? "Recorded tokens" : "Tokens",
        value: summary.tokens == .unknown ? "Unknown" : summary.totalTokens.formatted())
      if summary.tokens != .unknown && summary.totalTokens > 0 {
        let parts = segments
        let count = parts.reduce(0.0) { $0 + Double($1.value) }
        if count == Double(summary.totalTokens) {
          GeometryReader { size in
            HStack(spacing: 0) {
              ForEach(parts) { part in
                part.color.frame(width: size.size.width * CGFloat(Double(part.value) / count))
              }
            }
            .clipShape(Capsule())
          }
          .frame(height: 8).accessibilityHidden(true)
        } else {
          Text(count == 0 ? "No token breakdown reported." : "Token categories may overlap or be incomplete. The total comes from provider reports.")
            .font(.subheadline).foregroundStyle(.secondary)
        }
        ForEach(count > 0 ? parts : []) { part in
          LabeledContent {
            Text(part.value.formatted())
          } label: {
            HStack {
              Circle().fill(part.color).frame(width: 8, height: 8)
              Text(part.id)
            }
          }
          .font(.subheadline)
        }
      }
      Text("Per-reply reporting · \(summary.meteredMessages) of \(summary.assistantMessages) metered · \(summary.pricedMessages) priced")
        .font(.subheadline).foregroundStyle(.secondary)
        .accessibilityIdentifier("usage-coverage")
      if summary.inherited > 0 {
        Text("Excludes \(summary.inherited) records inherited from other sessions in this project.")
          .font(.subheadline).foregroundStyle(.secondary)
      }
    }.font(.callout.monospacedDigit()).fixedSize(horizontal: false, vertical: true).padding(.vertical, 4)
  }
}
