import AxoClient
import AxoMobileModel
import AxoProtocol
import SwiftUI
import UIKit

/// Narrow sheets push a page. Wider sheets keep the same selection beside the directory.
struct SettingsView: View {
  let account: AccountSession
  let hosts: HostsModel
  let mcpfs: McpfsModel
  let activity: any ActivityService
  let chatList: ChatListPreferences
  let workbench: PhoneWorkbench
  let modelTokens: ModelTokensModel
  let agents: ManagedAgentsModel
  let timers: TimersModel
  let pair: () -> Void
  let startChat: (UUID) -> Void
  let openSession: (UUID, SessionID) -> Void
  var opening: Opening = .settings
  var providerEndpoint: RelayEndpoint = .production
  var openIntegrationsInWorkbench: (() -> Void)? = nil
  let signOut: () -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var typeSize
  @AppStorage("appearance") private var appearance: AppAppearance = .system
  @AppStorage("accentColor") private var accentColor: AppAccentColor = .white
  @State private var selection: Page?
  // Settings pages and integration activity share a value-based stack on phones.
  @State private var compactPath = NavigationPath()
  @State private var confirmingSignOut = false

  enum Opening: String, Identifiable {
    case settings, integrations, machines, providers
    var id: String { rawValue }
  }

  private enum Page: String, CaseIterable {
    case account, machines, integrations, providers, tokens, agents, timers, appearance, chats, notifications

    var title: String {
      switch self {
      case .account: "Profile"
      case .machines: "Machines"
      case .integrations: "Integrations"
      case .providers: "Providers"
      case .tokens: "Model tokens"
      case .agents: "Agents"
      case .timers: "Timers"
      case .appearance: "Appearance"
      case .chats: "Chats"
      case .notifications: "Notifications"
      }
    }

    var icon: String {
      switch self {
      case .account: "person.crop.circle"
      case .machines: "desktopcomputer"
      case .integrations: "powerplug"
      case .providers: "cloud"
      case .tokens: "key"
      case .agents: "sparkles"
      case .timers: "clock.arrow.circlepath"
      case .appearance: "circle.lefthalf.filled"
      case .chats: "bubble.left"
      case .notifications: "bell"
      }
    }

    var section: String? {
      switch self {
      case .machines: "Connections"
      case .agents: "Automation"
      case .appearance: "Preferences"
      default: nil
      }
    }
  }

  private var accountName: String {
    hosts.signedIn?.profile?.name ?? hosts.signedIn?.profile?.email ?? "Signed in"
  }

  private func value(for page: Page) -> String {
    switch page {
    case .account: return accountName
    case .machines:
      let online = hosts.metadata.filter { $0.status == .online }.count
      return hosts.metadata.isEmpty ? "" : "\(online) of \(hosts.metadata.count) online"
    case .integrations:
      guard let status = mcpfs.status else { return "" }
      return McpfsModel.connectionLabel(status.state)
    case .appearance: return appearance.title
    case .tokens, .agents, .timers, .chats, .notifications, .providers: return ""
    }
  }

  private var version: String {
    let info = Bundle.main.infoDictionary
    return "Axo \(info?["CFBundleShortVersionString"] as? String ?? "") (\(info?["CFBundleVersion"] as? String ?? ""))"
  }

  var body: some View {
    GeometryReader { bounds in
      if bounds.size.width >= 680 && !typeSize.isAccessibilitySize {
        HStack(spacing: 0) {
          directory(sidebar: true)
            .frame(width: 232)
            .background(ChatColors.surface)
          Divider()
          NavigationStack {
            detail(selection ?? .account)
              .navigationBarTitleDisplayMode(.inline)
              .toolbar { closeButton }
          }
          .id(selection ?? .account)
        }
      } else {
        NavigationStack(path: $compactPath) {
          directory(sidebar: false)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: Page.self) { detail($0).toolbar { closeButton } }
            .toolbar { closeButton }
        }
      }
    }
    .onAppear {
      switch opening {
      case .machines: select(.machines)
      case .integrations: select(.integrations)
      case .providers: select(.providers)
      case .settings: break
      }
    }
    .onChange(of: compactPath.count) { _, depth in
      if depth == 0 { selection = nil }
    }
    .task { await mcpfs.refresh() }
    .alert("Sign out of Axo on this device?", isPresented: $confirmingSignOut) {
      Button("Sign out", role: .destructive) { dismiss(); signOut() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Your machines and conversations stay on your account.")
    }
    .frame(idealWidth: 880, idealHeight: 720)
    .presentationSizing(.fitted)
    .presentationDetents([.large])
    .presentationBackground(ChatColors.background)
    .tint(accentColor.color)
  }

  private func select(_ page: Page) {
    selection = page
    compactPath = NavigationPath([page])
  }

  private var closeButton: some ToolbarContent {
    ToolbarItem(placement: .topBarTrailing) {
      Button { dismiss() } label: { Image(systemName: "xmark") }
        .accessibilityLabel("Close settings")
        .keyboardShortcut(.cancelAction)
    }
  }

  @ViewBuilder
  private func detail(_ page: Page) -> some View {
    switch page {
    case .account: accountPage
    case .machines:
      MachinesSettings(workbench: workbench,
        pair: pair, startChat: startChat)
    case .integrations:
      IntegrationsView(model: mcpfs, activity: activity)
    case .providers:
      ProvidersSettingsView(account: account, endpoint: providerEndpoint)
        .id(account.credentialRevision)
    case .tokens:
      ModelTokensView(model: modelTokens, gatewayOrigin: providerEndpoint.origin)
    case .agents:
      ManagedAgentsView(model: agents, openSession: openSession)
    case .timers:
      TimersView(model: timers)
    case .appearance: appearancePage
    case .chats: chatsPage
    case .notifications: NotificationPreferencesView()
    }
  }

  private func directory(sidebar: Bool) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 2) {
        if sidebar {
          Text("Settings").font(.title3.bold()).accessibilityAddTraits(.isHeader)
            .padding(.horizontal, 12).padding(.vertical, 18)
        }
        ForEach(Page.allCases, id: \.self) { page in
          if let section = page.section {
            Text(section)
              .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
              .padding(.horizontal, 14).padding(.top, 16).padding(.bottom, 6)
          }
          let selected = sidebar && (selection ?? .account) == page
          Button {
            if page == .integrations, let openIntegrationsInWorkbench {
              dismiss()
              openIntegrationsInWorkbench()
            } else {
              select(page)
            }
          } label: {
            SettingsNavigationRow(title: page.title, icon: page.icon, value: sidebar ? "" : value(for: page),
              disclosure: !sidebar)
              .background(selected ? ChatColors.inset : .clear, in: RoundedRectangle(cornerRadius: 12))
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("settings-" + page.rawValue)
          .accessibilityAddTraits(selected ? .isSelected : [])
        }
        if !sidebar {
          Divider().padding(.vertical, 8)
          signOutButton
        }
        Button { UIPasteboard.general.string = version } label: {
          Label(version, systemImage: "doc.on.doc")
            .font(.footnote).foregroundStyle(.secondary)
            .padding(.horizontal, 14).frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("About Axo")
        .accessibilityValue(version)
        .accessibilityHint("Copies the version")
      }
      .padding(sidebar ? 12 : 16)
      .frame(maxWidth: 640)
      .frame(maxWidth: .infinity)
    }
    .accessibilityIdentifier("settings-home")
  }

  private var accountPage: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 24) {
        SettingsCard {
          SettingsNavigationRow(title: accountName, icon: "person.crop.circle", subtitle: hosts.signedIn?.profile?.email,
            disclosure: false)
        }
        SettingsCard { signOutButton }
        Text("Signing out ends this device’s session. Your hosts and conversations stay on your account.")
          .font(.footnote).foregroundStyle(.secondary)
      }
      .padding(20).frame(maxWidth: 640).frame(maxWidth: .infinity)
    }
    .background(ChatColors.background)
    .navigationTitle("Profile").navigationBarTitleDisplayMode(.inline)
  }

  private var appearancePage: some View {
    ScrollView {
      SettingsCard {
        HStack {
          Label("Appearance", systemImage: "circle.lefthalf.filled")
          Spacer()
          Picker("Appearance", selection: $appearance) {
            ForEach(AppAppearance.allCases) { Text($0.title).tag($0) }
          }
          .labelsHidden().pickerStyle(.menu).accessibilityIdentifier("appearance-picker")
        }
        .padding(18)
        Divider().padding(.leading, 56)
        HStack {
          Label("Accent color", systemImage: "paintpalette")
          Spacer()
          Picker("Accent color", selection: $accentColor) {
            ForEach(AppAccentColor.allCases) { Text($0.title).tag($0) }
          }
          .labelsHidden().pickerStyle(.menu).accessibilityIdentifier("accent-picker")
        }
        .padding(18)
      }
      .padding(20).frame(maxWidth: 640).frame(maxWidth: .infinity)
    }
    .background(ChatColors.background)
    .navigationTitle("Appearance").navigationBarTitleDisplayMode(.inline)
  }

  private var chatsPage: some View {
    List { ChatListSettingsSection(preferences: chatList) }
      .pickerStyle(.menu)
      .listStyle(.insetGrouped).scrollContentBackground(.hidden)
      .background(ChatColors.background)
      .navigationTitle("Chats").navigationBarTitleDisplayMode(.inline)
  }

  private var signOutButton: some View {
    Button { confirmingSignOut = true } label: {
      SettingsNavigationRow(title: "Sign out", icon: "rectangle.portrait.and.arrow.right", disclosure: false)
        .foregroundStyle(.red)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Sign out")
  }
}

private struct MachinesSettings: View {
  let workbench: PhoneWorkbench
  let pair: () -> Void
  let startChat: (UUID) -> Void
  @State private var renaming: RemoteHost?
  @State private var newName = ""
  @State private var renameFailure: String?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        if workbench.hosts.metadata.isEmpty {
          switch workbench.hosts.phase {
          case .idle, .loading: ProgressView("Loading machines…")
          case .failed(let reason): Text(reason).foregroundStyle(.secondary)
          case .loaded: Text("Pair a machine to start a session.").foregroundStyle(.secondary)
          }
        }
        ForEach(workbench.hosts.metadata, id: \.hostId) { host in
          machineRow(host)
        }
        Divider()
        Button(action: pair) {
          Label(HostPresentation.collectionName(workbench.hosts.metadata) == "Macs" ? "Pair a Mac" : "Pair a host",
            systemImage: "plus")
            .font(.body.weight(.medium))
            .frame(minHeight: 44)
        }
        .accessibilityIdentifier("pair-machine")
      }
      .padding(20).frame(maxWidth: 640, alignment: .leading).frame(maxWidth: .infinity)
    }
    .navigationTitle("Machines").navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("settings-machines-list")
    .refreshable { await workbench.refresh() }
    .alert(
      renaming.map { HostPresentation.isKnownMac($0) ? "Rename Mac" : "Rename host" } ?? "Rename host",
      isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming
    ) { host in
      TextField("Name", text: $newName).accessibilityIdentifier("mac-name")
      Button("Save") {
        let name = String(newName.prefix(64))
        Task { renameFailure = await workbench.renameHost(host.hostId, to: name) }
      }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("This name appears on all your devices. Leave it empty to use the machine’s own name.")
    }
    .alert("Could not rename", isPresented: Binding(
      get: { renameFailure != nil }, set: { if !$0 { renameFailure = nil } }
    )) {
      Button("OK", role: .cancel) {}
    } message: { Text(renameFailure ?? "") }
  }

  private func machineRow(_ host: RemoteHost) -> some View {
    let online = host.status == .online
    let current = workbench.selection?.host == host.hostId
    let count = workbench.hosts.directory.sessionCount(on: host.hostId)
    let sessions = count == 1 ? "1 session" : "\(count) sessions"
    let seen = (try? Date(host.lastSeenAt, strategy: .iso8601)).map {
      "Last seen " + $0.formatted(.relative(presentation: .named))
    }
    let status = online ? "Online" : seen ?? "Offline"
    return HStack(spacing: 0) {
      Button { startChat(host.hostId) } label: {
        HStack(spacing: 12) {
          HostIcon(host: host).frame(width: 22, height: 22)
          VStack(alignment: .leading, spacing: 4) {
            Text(host.label).font(.body.weight(current ? .semibold : .regular)).lineLimit(2)
            Text("\(sessions) · \(status)").font(.caption).foregroundStyle(.secondary)
          }
          Spacer(minLength: 4)
          Circle().fill(online ? Color.green : Color.secondary.opacity(0.5)).frame(width: 8, height: 8)
        }
        .frame(minHeight: 48).contentShape(Rectangle())
      }
      .disabled(!online)
      .accessibilityLabel(host.label)
      .accessibilityValue("\(status), \(sessions)")
      .accessibilityHint(online ? "Starts a new chat on this machine" : "")
      if !host.isCloud {
        Button {
          newName = host.label
          renaming = host
        } label: {
          Image(systemName: "pencil").foregroundStyle(.secondary)
            .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .accessibilityLabel("Rename \(host.label)")
      }
    }
    .buttonStyle(.plain)
  }
}

struct SettingsCard<Content: View>: View {
  let content: Content
  init(@ViewBuilder content: () -> Content) { self.content = content() }
  var body: some View {
    VStack(spacing: 0) { content }
      .background(ChatColors.background, in: RoundedRectangle(cornerRadius: 16))
      .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color.primary.opacity(0.1), lineWidth: 1) }
  }
}

struct SettingsNavigationRow: View {
  let title: String
  let icon: String
  var value = ""
  var subtitle: String? = nil
  var disclosure = true

  var body: some View {
    HStack(spacing: 14) {
      Image(systemName: icon).font(.system(size: 20)).frame(width: 24)
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(.body)
        if let subtitle { Text(subtitle).font(.footnote).foregroundStyle(.secondary) }
      }
      Spacer(minLength: 8)
      if !value.isEmpty { Text(value).font(.callout).foregroundStyle(.secondary).lineLimit(1) }
      if disclosure { Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary) }
    }
    .padding(.horizontal, 12).padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    .contentShape(Rectangle())
  }
}

private struct ChatListSettingsSection: View {
  @Bindable var preferences: ChatListPreferences

  /// Keep a saved value selectable when a previous release offered different presets.
  private func choices(_ values: [Int], including current: Int) -> [Int] {
    values.contains(current) ? values : (values + [current]).sorted()
  }

  var body: some View {
    Section {
      Picker(selection: $preferences.settings.activeWindowMinutes) {
        ForEach(choices(ChatGroupingSettings.activeWindowChoices, including: preferences.settings.activeWindowMinutes), id: \.self) { minutes in
          Text(minutes == 60 ? "1 hour" : "\(minutes) \(minutes == 1 ? "minute" : "minutes")").tag(minutes)
        }
      } label: {
        Label("Active for", systemImage: "clock")
      }
      Picker(selection: $preferences.settings.regroupIntervalSeconds) {
        ForEach(choices(ChatGroupingSettings.regroupIntervalChoices, including: preferences.settings.regroupIntervalSeconds), id: \.self) { seconds in
          let label = seconds == 60 ? "1 minute" : seconds % 60 == 0 ? "\(seconds / 60) minutes" : "\(seconds) seconds"
          Text(label).tag(seconds)
        }
      } label: {
        Label("Regroup every", systemImage: "timer")
      }
      .accessibilityIdentifier("chat-regroup-interval")
    } header: {
      Text("Activity")
    } footer: {
      Text("Working, waiting and recently active sessions stay at the top of Sessions.")
    }

    Section("Order and visibility") {
      Picker(selection: $preferences.settings.pinnedOrder) {
        ForEach(ChatRowOrder.forPinned) { Text($0.title).tag($0) }
      } label: {
        Label("Pinned", systemImage: "pin")
      }
      Picker(selection: $preferences.settings.earlierOrder) {
        ForEach(ChatRowOrder.forGroups) { Text($0.title).tag($0) }
      } label: {
        Label("Sessions", systemImage: "list.bullet.rectangle")
      }
      Picker(selection: $preferences.settings.earlierCap) {
        let limits = ChatGroupingSettings.earlierLimitChoices.compactMap { $0 }
        ForEach(choices(limits, including: preferences.settings.earlierCap), id: \.self) { limit in
          Text("Up to \(limit)").tag(limit)
        }
      } label: {
        Label("Sessions shown", systemImage: "list.number")
      }
      .accessibilityIdentifier("chat-sessions-limit")
      Toggle(isOn: $preferences.settings.sessionsCollapsed) {
        Label("Fold Sessions away", systemImage: "chevron.down")
      }
      .disabled(!preferences.settings.showsGroupTitles)
      .accessibilityIdentifier("chat-fold-sessions")
    }

    Section {
      Picker(selection: $preferences.settings.unseenMarker) {
        ForEach(ChatUnseenMarker.allCases) { Text($0.title).tag($0) }
      } label: {
        Label("Unseen", systemImage: "textformat")
      }
      Toggle(isOn: $preferences.settings.showsGroupTitles) {
        Label("Group titles", systemImage: "textformat.size")
      }
      .accessibilityIdentifier("chat-group-titles")
    } header: {
      Text("Display")
    } footer: {
      Text("Pins and these settings stay on this device.")
    }
  }
}
