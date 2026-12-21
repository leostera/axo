import AxoMobileModel
import AxoProtocol
import SwiftUI

struct SessionSearchView: View {
  let workbench: PhoneWorkbench
  let preferences: ChatListPreferences
  let choose: (RemoteHost, RemoteSession) -> Void
  @Environment(\.dismiss) private var dismiss
  @FocusState private var searchFocused: Bool
  @State private var query = ""
  @State private var highlighted: ChatMenuEntry.Key?
  @State private var matches: [ChatMenuEntry] = []
  @State private var limit = 200
  @State private var searching = false
  @State private var requestedQuery: String?

  private var recent: Bool { query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

  private struct SearchKey: Equatable {
    let query: String
    let revision: Int
    let projects: Int?
    let limit: Int
  }

  private func open(_ entry: ChatMenuEntry) {
    choose(entry.host, entry.session)
    dismiss()
  }

  var body: some View {
    let results = matches
    let selected = highlighted.flatMap { key in results.firstIndex { $0.key == key } } ?? 0
    let selectedKey = results.indices.contains(selected) ? results[selected].key : nil
    NavigationStack {
      ScrollViewReader { scroll in
        VStack(spacing: 0) {
          HStack(spacing: 9) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("Session, folder or project:spock", text: $query)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .focused($searchFocused)
              .accessibilityIdentifier("search-field")
              .submitLabel(.go)
              .onSubmit { if results.indices.contains(selected) { open(results[selected]) } }
              .onKeyPress(keys: [.upArrow, .downArrow]) { key in
                guard !results.isEmpty else { return .ignored }
                let next = min(results.count - 1, max(0, selected + (key.key == .upArrow ? -1 : 1)))
                highlighted = results[next].key
                scroll.scrollTo(results[next].key)
                return .handled
              }
            if !query.isEmpty {
              Button { query = ""; searchFocused = true } label: {
                Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
              }.accessibilityLabel("Clear search")
            }
          }
          .padding(.horizontal, 12).frame(minHeight: 44)
          .background(.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 14))
          .padding(.horizontal, 16).padding(.top, 8)
          if SessionQuery(query).hasProjectFilter && workbench.projects.revision == nil {
            if let error = workbench.projects.error {
              Text(error).padding()
              Button("Try again") { Task { await workbench.refreshProjects() } }
            } else { ProgressView("Loading projects…").padding() }
            Spacer()
          } else if results.isEmpty {
            if searching { ProgressView("Searching…"); Spacer() }
            else if recent {
              ContentUnavailableView("No recent chats", systemImage: "magnifyingglass")
            } else {
              ContentUnavailableView.search(text: query)
            }
          } else {
            HStack {
              if recent { Text("Recent chats") }
              else { Text(results.count == 1 ? "1 result" : "\(results.count) results") }
              Spacer()
            }.font(.footnote.weight(.medium)).foregroundStyle(.secondary).padding(.horizontal, 20).padding(.vertical, 10)
            ScrollView {
              LazyVStack(spacing: 2) {
                ForEach(results, id: \.key) { match in
                  row(match, focused: match.key == selectedKey && (highlighted != nil || !recent))
                }
                if !recent && results.count == limit {
                  Button("Load more results") { limit += 200 }
                }
              }.padding(.horizontal, 8)
            }
            .scrollDismissesKeyboard(.interactively)
          }
        }
        .onChange(of: query) {
          highlighted = nil
          limit = 200
          if let first = results.first { scroll.scrollTo(first.key, anchor: .top) }
        }
      }
      .navigationTitle("Search")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Close search", systemImage: "xmark") { dismiss() }.keyboardShortcut(.cancelAction)
        }
      }
    }
    .presentationDetents([.large])
    .task { searchFocused = true }
    .task(id: SearchKey(query: query, revision: workbench.hosts.directory.revision,
                        projects: workbench.projects.revision, limit: limit)) {
      let debounce = requestedQuery != query
      requestedQuery = query
      searching = true
      defer { if !Task.isCancelled { searching = false } }
      do {
        if recent { matches = workbench.hosts.directory.entries(limit: 8); return }
        if debounce { try await Task.sleep(for: .milliseconds(120)) }
        if SessionQuery(query).hasProjectFilter && workbench.projects.revision == nil { matches = []; return }
        let found = try await workbench.hosts.directory.searchResults(query, limit: limit)
        try Task.checkCancellation()
        matches = found
      } catch is CancellationError { return } catch { matches = [] }
    }
  }

  private func row(_ match: ChatMenuEntry, focused: Bool) -> some View {
    let activity = workbench.activity(of: match)
    let marker = preferences.settings.unseenMarker
    let unread = preferences.seen.isUnseen(match.session)
    let detail = [workbench.projects.project(of: match.projectRef)?.name, match.session.folderName, match.host.label]
      .compactMap { $0 }.joined(separator: " · ")
    return Button { open(match) } label: {
      HStack(spacing: 10) {
        Group {
          if let agent = match.session.agent {
            Image(agent.logoName).resizable().scaledToFit().accessibilityLabel(agent.displayName)
          } else {
            Image(systemName: "bubble.left").foregroundStyle(.secondary)
          }
        }.frame(width: 18, height: 18)
        VStack(alignment: .leading, spacing: 3) {
          Text(match.session.displayName).font(.callout.weight(unread && marker.showsBold ? .semibold : .regular))
          SessionDetails(session: match.session)
          Text(detail).font(.caption).foregroundStyle(.secondary)
        }.lineLimit(1)
        Spacer(minLength: 0)
        if activity.working || activity.needsAttention || activity.stopped || unread && marker.showsDot {
          SessionMarker(busy: activity.working, needs: activity.needsAttention, unread: unread && marker.showsDot, stopped: activity.stopped)
        } else {
          Text(ChatMenu.age(of: ChatMenu.activity(match.session), now: .now))
            .font(.caption.monospacedDigit()).foregroundStyle(.secondary).fixedSize()
        }
      }
      .padding(.horizontal, 12).padding(.vertical, 9)
      .background(focused ? Color.primary.opacity(0.075) : .clear, in: RoundedRectangle(cornerRadius: 10))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("search-result")
  }
}
