import AxoMobileModel
import AxoProtocol
import SwiftUI

struct SessionSearchView: View {
  let workbench: PhoneWorkbench
  let choose: (RemoteHost, RemoteSession) -> Void
  @Environment(\.dismiss) private var dismiss
  @FocusState private var searchFocused: Bool
  @State private var query = ""

  private var matches: [ChatMenuEntry] {
    ChatSearch.matches(query, hosts: workbench.hosts.hosts, sessionsOf: workbench.sessions(of:),
                       projectsLoaded: workbench.projects.revision != nil, project: workbench.projects.project(of:))
  }

  var body: some View {
    let results = matches
    NavigationStack {
      List {
        Section {
          HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("Session, folder or project:spock", text: $query)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .focused($searchFocused)
              .accessibilityIdentifier("search-field")
            if !query.isEmpty {
              Button { query = "" } label: {
                Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
              }
              .accessibilityLabel("Clear search")
            }
          }
        }
        if SessionQuery(query).hasProjectFilter && workbench.projects.revision == nil {
          if let error = workbench.projects.error {
            Text(error)
            Button("Try again") { Task { await workbench.refreshProjects() } }
          } else {
            ProgressView("Loading projects…")
          }
        } else if results.isEmpty && query.isEmpty {
          ContentUnavailableView(
            "Search chats", systemImage: "magnifyingglass",
            description: Text("Search across all your computers."))
        } else if results.isEmpty {
          ContentUnavailableView.search(text: query)
        } else {
          ForEach(results, id: \.key) { match in
            Button {
              choose(match.host, match.session)
              dismiss()
            } label: {
              VStack(alignment: .leading, spacing: 3) {
                Text(match.session.displayName).font(.body)
                Text([workbench.projects.project(of: match.projectRef)?.name, match.session.folderName, match.host.label].compactMap { $0 }.joined(separator: " · "))
                  .font(.caption).foregroundStyle(.secondary)
              }
              // The whole row, not only its words, takes the tap.
              .frame(maxWidth: .infinity, alignment: .leading)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("search-result")
          }
        }
        Text("Try project:spock, project:\"Spock DST\" or project:none. Search uses session names, folders, machines and harnesses.")
          .font(.footnote).foregroundStyle(.secondary)
      }
      .navigationTitle("Search")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button { dismiss() } label: {
            Image(systemName: "xmark")
              .font(.system(size: 14, weight: .semibold))
              .frame(width: 36, height: 36)
              .background(.secondary.opacity(0.12), in: Circle())
          }
          .accessibilityLabel("Close search")
        }
      }
    }
    .presentationDetents([.large])
    .task { searchFocused = true }
  }
}
