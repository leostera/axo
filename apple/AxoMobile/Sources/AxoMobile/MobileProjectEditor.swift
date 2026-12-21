import AxoMobileModel
import AxoProtocol
import SwiftUI

enum ProjectEdit: Identifiable {
  case create([ProjectSession])
  case edit(AccountProject)
  case add(AccountProject)

  var id: String {
    switch self {
    case .create: "New project"
    case .edit: "Edit project"
    case .add: "Add sessions"
    }
  }
}

struct MobileProjectEditor: View {
  let workbench: PhoneWorkbench
  let edit: ProjectEdit
  let complete: (UUID) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var draft: AccountProject
  @State private var query = ""
  @State private var candidates: [ChatMenuEntry] = []
  @State private var requestedQuery: String?
  @State private var limit = 200
  @State private var browse = false
  @State private var review = false
  @State private var selected: Set<ProjectSession>

  init(workbench: PhoneWorkbench, edit: ProjectEdit, complete: @escaping (UUID) -> Void) {
    self.workbench = workbench
    self.edit = edit
    self.complete = complete
    switch edit {
    case .edit(let project), .add(let project):
      _draft = State(initialValue: project)
      _selected = State(initialValue: [])
      _browse = State(initialValue: true)
    case .create(let refs):
      _draft = State(initialValue: AccountProject())
      _selected = State(initialValue: Set(refs))
      _review = State(initialValue: !refs.isEmpty)
    }
  }

  private var name: String { draft.name.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var instructions: String { draft.instructions.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var validation: String? {
    if selected.count > 4_096 { return "Select at most 4,096 sessions at once." }
    if !selected.isEmpty && workbench.projects.movable(selected, directory: workbench.hosts.directory).count != selected.count {
      return "Some selected sessions are no longer available. Clear the selection and try again."
    }
    switch edit {
    case .edit(let original):
      guard let live = workbench.projects.project(original.id), live.name == original.name,
        live.icon == original.icon, live.symbol == original.symbol, live.pinned == original.pinned,
        live.coordinatorModel == original.coordinatorModel, live.sessionModel == original.sessionModel,
        live.instructions == original.instructions,
        !live.archived else { return "Project settings changed. Reopen the editor to review them." }
    case .add:
      return workbench.projects.project(draft.id)?.archived == false ? nil : "Restore this project before adding sessions."
    case .create: break
    }
    if let symbol = draft.symbol, !ProjectPresentation.symbols.contains(symbol), !ProjectPresentation.isEmoji(symbol) {
      return "Use a single emoji or a named project icon."
    }
    if name.utf16.count > 80 { return "Keep the project name under 81 characters." }
    if workbench.projects.nameIsTaken(name, except: draft.id) {
      return "A project already has this name."
    }
    if instructions.utf16.count > 32_768 { return "Keep project instructions within 32,768 characters." }
    return nil
  }

  private var canSave: Bool {
    guard !workbench.projects.saving, workbench.projects.revision != nil, validation == nil else { return false }
    if case .add = edit { return !selected.isEmpty }
    return !name.isEmpty
  }

  private func save() {
    guard let revision = workbench.projects.revision, canSave else { return }
    var project = draft
    project.name = name
    project.instructions = instructions
    let request: ProjectRequest
    switch edit {
    case .add: request = .move(Array(selected), to: project.id, revision: revision)
    case .create:
      project.sessions = Array(selected)
      request = .create(project, revision: revision)
    case .edit: request = .update(project, revision: revision)
    }
    Task {
      if await workbench.updateProjects(request) { complete(project.id) }
    }
  }

  var body: some View {
    NavigationStack {
      Form {
        DirectoryStatus(workbench: workbench)
        if case .add = edit { Text(draft.name).font(.headline) }
        else { projectFields }
        if let validation { Text(validation).font(.callout).foregroundStyle(.red) }
        if case .edit = edit {} else { sessionPicker }
      }
      .scrollDismissesKeyboard(.interactively)
      .navigationTitle(edit.id)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }.disabled(workbench.projects.saving)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Save", action: save).disabled(!canSave).accessibilityIdentifier("save-project")
        }
      }
    }
    .interactiveDismissDisabled(workbench.projects.saving)
    .task(id: SearchKey(query: browse ? query : name, revision: workbench.hosts.directory.revision,
                        projectRevision: workbench.projects.revision, limit: limit)) {
      guard workbench.projects.revision != nil else { candidates = []; return }
      do {
        let text = browse ? query : name
        let debounce = requestedQuery != text
        requestedQuery = text
        if debounce && !text.isEmpty { try await Task.sleep(for: .milliseconds(120)) }
        var options = DirectorySearch.Options()
        options.excludingProject = draft.id
        options.excludeCoordinators = true
        let found = try await workbench.hosts.directory.searchResults(text, limit: limit, options: options)
        try Task.checkCancellation()
        candidates = found
      } catch is CancellationError { return } catch { candidates = [] }
    }
  }

  private struct SearchKey: Equatable {
    let query: String
    let revision: Int
    let projectRevision: Int?
    let limit: Int
  }

  @ViewBuilder private var projectFields: some View {
    Section("Project") {
      TextField("Project name", text: $draft.name)
        .autocorrectionDisabled().accessibilityIdentifier("project-name")
      Picker("Project icon", selection: $draft.icon) {
        ForEach(AccountProject.Icon.allCases, id: \.self) { icon in
          Image(systemName: icon.symbol).accessibilityLabel(icon.rawValue.capitalized).tag(icon)
        }
      }.pickerStyle(.segmented)
      .onChange(of: draft.icon) { draft.symbol = nil }
      Picker("More icons", selection: $draft.symbol) {
        Text("Default icon").tag(nil as String?)
        ForEach(ProjectPresentation.symbols, id: \.self) { symbol in
          Label(symbol.capitalized, systemImage: ProjectPresentation.systemSymbol(symbol) ?? "folder")
            .tag(Optional(symbol))
        }
        if let symbol = draft.symbol, !ProjectPresentation.symbols.contains(symbol) {
          Text(symbol).tag(Optional(symbol))
        }
      }
      .accessibilityIdentifier("project-symbol-picker")
      TextField("Custom emoji", text: Binding(
        get: { draft.symbol.flatMap { ProjectPresentation.symbols.contains($0) ? nil : $0 } ?? "" },
        set: { draft.symbol = $0.isEmpty ? nil : $0 }))
        .accessibilityIdentifier("project-emoji")
      Toggle("Pin to sidebar", isOn: $draft.pinned)
    }
    Section("Model defaults") {
      ProjectModelDefaults(workbench: workbench, coordinator: $draft.coordinatorModel, session: $draft.sessionModel)
    }
    Section {
      TextField("How should agents work on this project?", text: $draft.instructions, axis: .vertical)
        .lineLimit(3...12).accessibilityIdentifier("project-instructions")
    } header: {
      Text("Project instructions")
    } footer: {
      Text("Included in the first message of new sessions here. Existing sessions stay unchanged.")
      if instructions.utf16.count > 28_000 {
        Text("\(instructions.utf16.count) of 32,768 characters.")
      }
    }
  }

  @ViewBuilder private var sessionPicker: some View {
    let entries = review ? selected.compactMap(workbench.hosts.directory.entry) : candidates
    let moved = selected.count { workbench.projects.project(of: $0) != nil }
    Section {
      HStack {
        Button(review ? "Back to results" : "Review selection") { review.toggle() }
        Spacer()
        if case .create = edit, !review {
          Button(browse ? "Suggestions" : "Browse all") { browse.toggle() }
        }
      }.buttonStyle(.borderless).font(.subheadline)
      if review && !selected.isEmpty {
        Button("Clear selection") { selected.removeAll(); review = false }
      }
      if !review && browse {
        TextField("Search sessions or project:spock", text: $query)
          .textInputAutocapitalization(.never).autocorrectionDisabled()
      }
      if moved > 0 {
        Text("\(moved) \(moved == 1 ? "session will move from its current project." : "sessions will move from their current projects.")")
          .font(.footnote).foregroundStyle(.secondary)
      }
      if !review && !browse && name.isEmpty {
        Text("Enter a project name to find related sessions.").foregroundStyle(.secondary)
      } else if entries.isEmpty {
        Text(review ? "No sessions selected." : "No matching sessions.").foregroundStyle(.secondary)
      } else {
        ForEach(entries, id: \.key) { entry in
          let ref = entry.projectRef
          Button {
            if !selected.insert(ref).inserted { selected.remove(ref) }
          } label: {
            HStack {
              Image(systemName: selected.contains(ref) ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(selected.contains(ref) ? Color.blue : .secondary)
              DirectorySessionTitle(entry: entry, project: workbench.projects.project(of: ref)).equatable()
            }.contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(selected.contains(ref) ? .isSelected : [])
        }
        if !review && entries.count == limit { Button("Load more sessions") { limit += 200 } }
      }
    } header: {
      Text("Existing sessions · \(selected.count) selected")
    }
  }
}

private struct ProjectModelDefaults: View {
  let workbench: PhoneWorkbench
  @Binding var coordinator: AccountProject.ModelDefault?
  @Binding var session: AccountProject.ModelDefault?
  @State private var source: UUID?

  private var online: [RemoteHost] { workbench.hosts.metadata.filter { $0.status == .online } }
  private var host: RemoteHost? {
    online.first { $0.hostId == (source ?? workbench.selection?.host) } ?? online.first
  }

  var body: some View {
    if !online.isEmpty {
      Picker("Models from", selection: Binding(get: { host?.hostId }, set: { source = $0 })) {
        ForEach(online, id: \.hostId) { host in Text(host.label).tag(Optional(host.hostId)) }
      }
    } else {
      Text("Connect a machine to browse its models.").foregroundStyle(.secondary)
    }
    ProjectRoleModel(workbench: workbench, title: "Coordinator", host: host, value: $coordinator)
    ProjectRoleModel(workbench: workbench, title: "Project sessions", host: host, value: $session)
    Text("Applies when starting a new session. Existing sessions keep their settings.")
      .font(.footnote).foregroundStyle(.secondary)
  }
}

private struct ProjectRoleModel: View {
  let workbench: PhoneWorkbench
  let title: String
  let host: RemoteHost?
  @Binding var value: AccountProject.ModelDefault?
  @State private var models: [PiModel]?
  @State private var failure: String?
  @State private var retry = 0
  private struct CatalogKey: Equatable {
    let host: RemoteHostRef?
    let agent: CodingAgent?
    let retry: Int
  }
  private var selected: PiModel? {
    models?.first { $0.provider == value?.model?.provider && $0.id == value?.model?.id }
  }

  var body: some View {
    Picker(title + " harness", selection: Binding(
      get: { value?.agent }, set: { value = $0.map { AccountProject.ModelDefault(agent: $0) } })) {
      Text("Inherit").tag(nil as CodingAgent?)
      ForEach(CodingAgent.allCases) { agent in Text(agent.displayName).tag(Optional(agent)) }
    }
      .accessibilityIdentifier(title == "Coordinator" ? "project-coordinator-harness" : "project-sessions-harness")
      .task(id: CatalogKey(host: host?.reference, agent: value?.agent, retry: retry)) {
        models = nil; failure = nil
        guard let host, let agent = value?.agent, agent != .claudeCode else { return }
        do {
          let found = try await workbench.projectModels(on: host.reference, agent: agent)
          try Task.checkCancellation()
          models = found
        } catch is CancellationError { return }
        catch { failure = "Couldn’t read models from this host." }
      }
    if let choice = value {
      if choice.agent != .claudeCode {
        Picker(title + " model", selection: Binding(
          get: { value?.model }, set: { model in
            guard var choice = value else { return }
            choice.model = model
            choice.thinkingLevel = nil
            value = choice
          })) {
          Text("Host default").tag(nil as AccountProject.ModelIdentity?)
          ForEach(models ?? [], id: \.self) { model in
            Text(model.name + " · " + model.provider)
              .tag(Optional(AccountProject.ModelIdentity(provider: model.provider, id: model.id)))
          }
          if let model = choice.model, selected == nil {
            Text(model.provider + "/" + model.id).tag(Optional(model))
          }
        }.disabled(host == nil || models == nil)
        if let model = selected, !model.thinkingLevels.isEmpty {
          Picker(title + " thinking", selection: Binding(
            get: { value?.thinkingLevel }, set: { value?.thinkingLevel = $0 })) {
            Text("Host default").tag(nil as ThinkingLevel?)
            ForEach(model.thinkingLevels, id: \.self) { level in Text(level.title).tag(Optional(level)) }
          }
        }
        if let failure {
          Text(failure).font(.caption).foregroundStyle(.secondary)
          Button("Retry \(title.lowercased()) models") { retry += 1 }
        } else if host != nil && models == nil {
          ProgressView("Loading \(title.lowercased()) models…")
        }
      } else {
        Text("Host default").font(.caption).foregroundStyle(.secondary)
      }
    }

  }
}

struct ProjectDestination: View {
  let workbench: PhoneWorkbench
  let sessions: [ProjectSession]
  let complete: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""
  @State private var editor: ProjectEdit?
  @State private var results = DirectorySearch.ProjectResults()
  @State private var limit = 200
  private struct SearchKey: Equatable { let query: String; let revision: Int?; let limit: Int }

  private func move(to destination: UUID?) {
    guard let revision = workbench.projects.revision else { return }
    Task {
      if await workbench.updateProjects(.move(sessions, to: destination, revision: revision)) { complete() }
    }
  }

  var body: some View {
    let items = results.projects
    let valid = workbench.projects.movable(Set(sessions), directory: workbench.hosts.directory).count == sessions.count
    let assigned = Set(sessions.map { workbench.projects.project(of: $0)?.id })
    NavigationStack {
      List {
        DirectoryStatus(workbench: workbench)
        if !valid && workbench.projects.revision != nil {
          Text("Some selected sessions are no longer available. Cancel and select again.").foregroundStyle(.secondary)
        }
        Section {
          Button("New project", systemImage: "folder.badge.plus") { editor = .create(sessions) }
          if assigned.contains(where: { $0 != nil }) {
            Button("Remove from project", systemImage: "folder.badge.minus") { move(to: nil) }
          }
        } header: {
          Text("\(sessions.count) \(sessions.count == 1 ? "session" : "sessions") selected")
        }
        Section("Projects") {
          ForEach(items) { project in
            let current = assigned == [project.id]
            Button { move(to: project.id) } label: {
              HStack {
                ProjectIcon(project: project)
                Text(project.name)
                Spacer()
                if current { Image(systemName: "checkmark") }
              }.contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(current)
          }
          if results.total > items.count { Button("Load more projects") { limit += 200 } }
          if items.isEmpty && workbench.projects.revision != nil { Text("No matching projects.").foregroundStyle(.secondary) }
        }
      }
      .disabled(workbench.projects.saving || !valid)
      .navigationTitle("Move to project").navigationBarTitleDisplayMode(.inline)
      .searchable(text: $query, prompt: "Find a project")
      .onChange(of: query) { limit = 200 }
      .task(id: SearchKey(query: query, revision: workbench.projects.revision, limit: limit)) {
        do {
          if !query.isEmpty { try await Task.sleep(for: .milliseconds(120)) }
          let found = try await workbench.hosts.directory.projectSearchResults(query, byName: true, limit: limit)
          try Task.checkCancellation()
          results = found
        } catch is CancellationError { return } catch { results = .init() }
      }
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(workbench.projects.saving) }
      }
      .sheet(item: $editor) { edit in
        MobileProjectEditor(workbench: workbench, edit: edit) { _ in
          editor = nil
          complete()
        }
      }
    }.interactiveDismissDisabled(workbench.projects.saving)
  }
}
